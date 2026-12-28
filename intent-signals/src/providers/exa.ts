// Exa (alternative, never recommended): web search over recent pages. One request answers one
// keyword, so `start` only encodes the watch and the first `status` searches every keyword once;
// later pages come from the provider store so no further credit is spent on the same run.
// Request, answer, prices and errors as Exa's reference documents them (read 2026-12-25; the key check 2026-12-26).
import { ZtrError, httpError, jsonApi, type JsonApi, type ProviderCtx, type ProviderImpl, type SignalWatch, type SignalWatchItem } from '@ztr/sdk';
import { DAY_MS, MAX_ITEMS, MAX_KEYWORDS, SIGNAL_WINDOW_DAYS, checkSearchLimit, decodeRun, encodeRun, httpStatusOf, noCredit, oneSource, requireKey, searchWatch, signalItem, startLimitMicros, str, rec, type Source } from '../common.js';

export const EXA_ID = 'exa';
export const EXA_BASE = 'https://api.exa.ai';
const SUPPORTED: readonly Source[] = ['hiring', 'technology', 'news'];

/**
 * Results asked for per keyword. Exa takes no cost limit, so this is the limit: the keywords of a watch
 * share its items, never under the 10 results a search costs anyway and never over 25.
 */
export const resultsPerSearch = (keywords: number): number => Math.min(25, Math.max(10, Math.ceil(MAX_ITEMS / Math.max(1, keywords))));
/** List price of one search with page text: $0.007 with 10 results, $0.001 for each result above 10, $0.001 for each text. */
export const searchPriceMicros = (results: number): number => 7_000 + Math.max(0, results - 10) * 1_000 + results * 1_000;

const client = (ctx: ProviderCtx): JsonApi => jsonApi(ctx, { base: EXA_BASE, auth: { type: 'header', name: 'x-api-key' }, label: 'Exa' });

/** The search phrase for a keyword and source. */
export function queryFor(source: Source, keyword: string): string {
  if (source === 'hiring') return `${keyword} is hiring`;
  if (source === 'technology') return `${keyword} adopts new technology`;
  return keyword;
}

export function mapResult(raw: Record<string, unknown>): SignalWatchItem | null {
  const title = str(raw.title);
  const text = str(raw.text) ?? str(raw.summary);
  return signalItem({
    url: raw.url,
    author: raw.author,
    text: title && text ? `${title}\n\n${text}` : (title ?? text),
    at: raw.publishedDate ?? raw.published_date,
  });
}

const refusal = (err: unknown): unknown =>
  httpStatusOf(err) === 402 ? noCredit('the Exa account has no credit left, or a budget set at Exa is used up (HTTP 402): add credit or raise that budget at Exa', 402) : err;

async function search(ctx: ProviderCtx, source: Source, keyword: string, numResults: number): Promise<{ items: SignalWatchItem[]; costMicros: number }> {
  let body: { results?: unknown; costDollars?: unknown } | null;
  try {
    body = await client(ctx).post('/search', {
      query: queryFor(source, keyword),
      type: 'auto',
      numResults,
      startPublishedDate: new Date(Date.now() - SIGNAL_WINDOW_DAYS * DAY_MS).toISOString(),
      ...(source === 'news' ? { category: 'news' } : {}),
      contents: { text: { maxCharacters: 600 } },
    });
  } catch (err) {
    throw refusal(err);
  }
  if (!Array.isArray(body?.results)) throw new ZtrError('unavailable', 'Exa returned an unexpected response');
  // The answer names its own cost; without one the search counts at the list price.
  const total = Number(rec(body.costDollars).total);
  const costMicros = Number.isFinite(total) && total > 0 ? Math.round(total * 1_000_000) : searchPriceMicros(numResults);
  await ctx.usage({ costMicros, units: 1, unit: 'search' });
  return { items: body.results.map((r) => mapResult(rec(r))).filter((m): m is SignalWatchItem => m !== null), costMicros };
}

export const exaSignalWatch: SignalWatch = {
  async start(ctx, i, o) {
    await requireKey(ctx, 'Exa');
    oneSource(i.sources, SUPPORTED, 'Exa');
    if (i.keywords.length > MAX_KEYWORDS) throw new ZtrError('invalid_input', `a watch covers at most ${MAX_KEYWORDS} keywords`);
    const maxMicros = startLimitMicros(o);
    checkSearchLimit('Exa', searchPriceMicros(resultsPerSearch(i.keywords.length)), maxMicros);
    return { externalId: encodeRun({ ...i, limit: MAX_ITEMS, ...(maxMicros !== undefined ? { maxMicros } : {}) }, o.idempotencyKey) };
  },
  async status(ctx, externalId, page) {
    await requireKey(ctx, 'Exa');
    const run = decodeRun(externalId);
    const results = resultsPerSearch(run.keywords.length);
    return searchWatch(ctx, externalId, run, page, { priceMicros: searchPriceMicros(results), search: (keyword) => search(ctx, run.sources[0] as Source, keyword, results) });
  },
  async cancel() {
    /* nothing runs at the provider between calls */
  },
};

/**
 * Asks for the list of agent runs, which only reads: the check runs every 15 minutes, so it must never search.
 * Exa's price list has no price for it, and it does not count as a request against the plan.
 */
async function readRuns(ctx: ProviderCtx, key: string): Promise<void> {
  const res = await ctx.fetch(`${EXA_BASE}/agent/runs?limit=1`, { headers: { accept: 'application/json', 'x-api-key': key }, signal: AbortSignal.timeout(30_000) });
  if (res.ok) return void (await res.body?.cancel());
  // The key was accepted, only agent runs are not in this plan. A search does not need them.
  if (res.status === 403 && (await res.text()).includes('FEATURE_DISABLED')) return;
  throw refusal(httpError('Exa', 'GET', res.status, res.headers.get('retry-after')));
}

export function createExaProvider(): ProviderImpl {
  return {
    async check(ctx) {
      const key = await ctx.secret();
      if (!key) return { ok: false, message: 'the Exa API key is not set' };
      try {
        await readRuns(ctx, key);
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'signal.watch@1': exaSignalWatch },
  };
}
