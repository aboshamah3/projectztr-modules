// `exa` (recommended): Exa neural web search. Capability web.search@1.
import { ZtrError, httpError, jsonApi, type JsonApi, type ProviderCtx, type ProviderImpl, type WebSearch } from '@ztr/sdk';
import { clampLimit, plainRefusal, reportSearch, shapeResults, unexpected } from './common.js';

export const EXA_ID = 'exa';
export const EXA_API_BASE = 'https://api.exa.ai';

const client = (ctx: ProviderCtx): JsonApi =>
  jsonApi(ctx, { base: EXA_API_BASE, auth: { type: 'header', name: 'x-api-key' }, label: 'Exa' });

interface ExaBody {
  results?: unknown;
  costDollars?: { total?: unknown };
}

async function search(ctx: ProviderCtx, query: string, limit: number) {
  // `auto` is the type the declared price is for; `numResults` caps what the call can cost.
  const body = await client(ctx)
    .post<ExaBody>('/search', { query, type: 'auto', numResults: limit, contents: { highlights: { maxCharacters: 500 } } })
    .catch((err: unknown) => plainRefusal(err, 'Exa'));
  if (typeof body !== 'object' || body === null || !Array.isArray(body.results)) throw unexpected('Exa');
  const results = shapeResults(
    body.results,
    (x) => ({
      url: x.url,
      title: x.title,
      snippet: Array.isArray(x.highlights) ? x.highlights.filter((h) => typeof h === 'string').join(' ') : typeof x.text === 'string' ? x.text : x.summary,
    }),
    limit,
  );
  // Exa reports what the call cost; that is the real figure we hand to the budget.
  const dollars = body.costDollars?.total;
  await reportSearch(ctx, typeof dollars === 'number' ? dollars * 1_000_000 : 0);
  return { results };
}

export const exaSearch: WebSearch = (ctx, i) => search(ctx, i.query, clampLimit(i.limit));

/**
 * Asks for the list of agent runs, which only reads: the check runs every 15 minutes, so it must never search.
 * Exa's price list has no price for it, and it does not count as a request against the plan (docs read 2026-12-26).
 */
async function readRuns(ctx: ProviderCtx, key: string): Promise<void> {
  const res = await ctx.fetch(`${EXA_API_BASE}/agent/runs?limit=1`, { headers: { accept: 'application/json', 'x-api-key': key }, signal: AbortSignal.timeout(30_000) });
  if (res.ok) return void (await res.body?.cancel());
  // The key was accepted, only agent runs are not in this plan. A search does not need them.
  if (res.status === 403 && (await res.text()).includes('FEATURE_DISABLED')) return;
  throw httpError('Exa', 'GET', res.status, res.headers.get('retry-after'));
}

export function createExaProvider(): ProviderImpl {
  return {
    async check(ctx) {
      const key = await ctx.secret();
      if (!key) return { ok: false, message: 'the Exa API key is not set' };
      try {
        await readRuns(ctx, key).catch((err: unknown) => plainRefusal(err, 'Exa'));
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'web.search@1': exaSearch },
  };
}
