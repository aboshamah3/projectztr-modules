// `apify` (alternative): Apify's Google Search Scraper Actor, one run for one query. Capability
// web.search@1 answers in one call, so the run is started, polled until it ends and read here.
// Polling (not Apify's run-sync address) because the run says what it cost, and because no single
// wait may pass 60 seconds: the database then ends the call, and the paid result would be lost.
import { ZtrError, jsonApi, type ProviderCtx, type ProviderImpl, type WebSearch, type WebSearchInput } from '@ztr/sdk';
import { apifyCapability } from '@ztr/sdk/providers/apify';
import { clampLimit, plainRefusal, reportSearch, shapeResults } from './common.js';

export const APIFY_ID = 'apify';
export const APIFY_API_BASE = 'https://api.apify.com/v2';
export const APIFY_ACTOR = 'apify/google-search-scraper';
/**
 * The charge limit sent with the run: the smallest the Actor takes. What a search costs is less:
 * $0.0045 per page of Google results, at most two pages, and $0.00005 for the start (read 2026-12-25).
 */
export const APIFY_MAX_CHARGE_USD = 0.5;
/** Google shows about ten results on a page; the Actor counts pages, not results. */
const RESULTS_PER_PAGE = 10;
const RUN_SECONDS = 60;
const POLL_MS = 2_000;
/** The run's own time, and time to wait in Apify's queue and for the final cost. */
const DEADLINE_MS = (RUN_SECONDS + 25) * 1000;

type Organic = Record<string, unknown>;
const google = apifyCapability<WebSearchInput, Organic[]>(
  APIFY_ACTOR,
  (i) => ({ queries: i.query, maxPagesPerQuery: Math.ceil(i.limit / RESULTS_PER_PAGE) }),
  (page) => (Array.isArray(page.organicResults) ? (page.organicResults as Organic[]) : null),
  { limits: { timeoutSecs: RUN_SECONDS, maxTotalChargeUsd: APIFY_MAX_CHARGE_USD } },
);

export interface ApifySearchOptions {
  /** Pause between polls, and how long a run may take in all. Tests shorten both. */
  pollMs?: number;
  deadlineMs?: number;
}

export async function runApifySearch(ctx: ProviderCtx, i: WebSearchInput, o: ApifySearchOptions = {}): ReturnType<WebSearch> {
  if (!(await ctx.secret())) throw new ZtrError('needs_key', 'the Apify API token is not set');
  const limit = clampLimit(i.limit);
  const { externalId } = await google.start(ctx, { query: i.query, limit }, { idempotencyKey: i.query });
  const until = Date.now() + (o.deadlineMs ?? DEADLINE_MS);
  let costMicros = 0;
  try {
    for (;;) {
      const s = await google.status(ctx, externalId, { offset: 0, limit: 10 });
      costMicros = Math.max(costMicros, s.costMicros);
      if (s.state === 'succeeded') return { results: shapeResults(s.items.flat(), (x) => ({ url: x.url, title: x.title, snippet: x.description }), limit) };
      if (s.state !== 'queued' && s.state !== 'running') throw new ZtrError('unavailable', 'Apify could not finish the search: try again later');
      if (Date.now() >= until) {
        await google.cancel(ctx, externalId).catch(() => undefined);
        throw new ZtrError('unavailable', 'Apify took too long to search, so the run was stopped');
      }
      await new Promise<void>((r) => setTimeout(r, o.pollMs ?? POLL_MS));
    }
  } finally {
    // A cost of 0 is not reported: core then keeps the declared price.
    if (costMicros > 0) await reportSearch(ctx, costMicros);
  }
}

export const apifySearch: WebSearch = (ctx, i) => runApifySearch(ctx, i);

export function createApifyProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the Apify API token is not set' };
      try {
        await jsonApi(ctx, { base: APIFY_API_BASE, auth: { type: 'bearer' }, label: 'Apify' }).get('/users/me').catch((err: unknown) => plainRefusal(err, 'Apify'));
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'web.search@1': apifySearch },
  };
}
