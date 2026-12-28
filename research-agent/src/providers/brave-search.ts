// `brave-search` (alternative): Brave Search API. Capability web.search@1.
import { ZtrError, jsonApi, type JsonApi, type ProviderCtx, type ProviderImpl, type WebSearch } from '@ztr/sdk';
import { PRICE_MICROS, clampLimit, plainRefusal, reportSearch, shapeResults, unexpected } from './common.js';

export const BRAVE_ID = 'brave-search';
export const BRAVE_API_BASE = 'https://api.search.brave.com/res/v1';

const client = (ctx: ProviderCtx): JsonApi =>
  jsonApi(ctx, { base: BRAVE_API_BASE, auth: { type: 'header', name: 'x-subscription-token' }, label: 'Brave Search' });

async function search(ctx: ProviderCtx, query: string, limit: number, costMicros = 0) {
  const body = await client(ctx)
    .get<{ web?: { results?: unknown } }>('/web/search', { query: { q: query, count: limit } })
    .catch((err: unknown) => {
      // Brave answers a key it does not know with HTTP 422 (SUBSCRIPTION_TOKEN_INVALID; docs read 2026-12-25).
      if (err instanceof ZtrError && (err.details as { status?: unknown } | undefined)?.status === 422) {
        throw new ZtrError('invalid_credentials', 'Brave Search did not accept the API key (HTTP 422): enter a working key for Brave Search', { status: 422 });
      }
      return plainRefusal(err, 'Brave Search');
    });
  if (typeof body !== 'object' || body === null) throw unexpected('Brave Search');
  const results = shapeResults(body.web?.results ?? [], (x) => ({ url: x.url, title: x.title, snippet: x.description }), limit);
  // Brave bills $5 per 1,000 requests and names no cost in its answer: for a search, core keeps the declared price.
  await reportSearch(ctx, costMicros);
  return { results };
}

export const braveSearch: WebSearch = (ctx, i) => search(ctx, i.query, clampLimit(i.limit));

export function createBraveProvider(): ProviderImpl {
  const priceMicros = PRICE_MICROS[BRAVE_ID]!;
  return {
    // Brave has no address that proves a key for free (docs read 2026-12-26), so a check is one paid search.
    // `checkCost` keeps it out of the check that runs every 15 minutes, and core records what it cost.
    checkCost: { maxMicros: priceMicros, basis: 'one search' },
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the Brave Search API key is not set' };
      try {
        await search(ctx, 'ProjectZTR key check', 1, priceMicros);
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'web.search@1': braveSearch },
  };
}
