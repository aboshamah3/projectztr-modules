// The `serpapi` provider (alternative): SerpApi's Google Maps engine. A page holds up to 20 places;
// `start` only encodes the search and `status` fetches the page at `start=<offset>`.
import { ZtrError, jsonApi, type AsyncCapability, type LeadSourceInput, type LeadSourceItem, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { SERPAPI_SEARCH_MICROS, callCost, decodeRun, encodeRun, httpStatusOf, item, noCredit, searchText, str } from './common.js';

export const PROVIDER_ID = 'serpapi';
export const API_BASE = 'https://serpapi.com';
export const PAGE_SIZE = 20;
/** SerpApi: a `start` above 100 repeats places or gives irrelevant ones, so a search ends after six pages. */
export const MAX_PLACES = 120;

const client = (ctx: ProviderCtx) => jsonApi(ctx, { base: API_BASE, auth: { type: 'query', name: 'api_key' }, label: 'SerpApi' });

export function mapPlace(raw: Record<string, unknown>): LeadSourceItem | null {
  return item({
    externalId: str(raw.place_id) ?? str(raw.data_id),
    name: raw.title,
    website: raw.website,
    phone: raw.phone,
    address: raw.address,
  });
}

export function placesOf(body: unknown): Record<string, unknown>[] {
  const b = body as { local_results?: unknown; error?: unknown } | null;
  if (b === null || typeof b !== 'object') throw new ZtrError('unavailable', 'SerpApi returned an unexpected response');
  // "Google hasn't returned any results for this query." is the empty answer, not a failure.
  if (b.local_results === undefined) {
    if (typeof b.error === 'string' && /hasn't returned any results/i.test(b.error)) return [];
    throw new ZtrError('unavailable', 'SerpApi returned an unexpected response');
  }
  if (!Array.isArray(b.local_results)) throw new ZtrError('unavailable', 'SerpApi returned an unexpected response');
  return b.local_results.filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null);
}

/** SerpApi answers 429 both for too many requests in an hour and for a plan that is used up: its free account page tells which. */
async function searchPage(ctx: ProviderCtx, q: string, start: number): Promise<unknown> {
  try {
    return await client(ctx).get('/search.json', { query: { engine: 'google_maps', type: 'search', q, start } });
  } catch (err) {
    if (httpStatusOf(err) !== 429) throw err;
    const account = await client(ctx).get<{ total_searches_left?: unknown }>('/account.json').catch(() => null);
    if (account?.total_searches_left !== 0) throw err;
    throw noCredit('the SerpApi account has no searches left (HTTP 429): wait for the next month or choose a larger plan at SerpApi', 429);
  }
}

export const serpapiLeadSource: AsyncCapability<LeadSourceInput, LeadSourceItem> = {
  async start(ctx, i) {
    if (!(await ctx.secret())) throw new ZtrError('needs_key', 'the SerpApi API key is not set');
    return { externalId: encodeRun(i) };
  },
  async status(ctx, externalId, { offset, limit }) {
    const run = decodeRun(externalId);
    const last = Math.min(run.limit, MAX_PLACES);
    if (limit <= 0 || offset >= last) return { state: 'succeeded', items: [], nextOffset: offset, ...callCost(0) };
    const items: LeadSourceItem[] = [];
    // One search call returns one page of up to 20 places; whole pages are consumed. The number of
    // searches is what the declared price of a poll covers, whatever the rows look like.
    const most = Math.ceil(limit / PAGE_SIZE);
    let searches = 0;
    let next = offset;
    let exhausted = false;
    while (next < last && searches < most) {
      let raws: Record<string, unknown>[];
      try {
        raws = placesOf(await searchPage(ctx, searchText(run), next));
      } catch (err) {
        if (searches === 0) throw err;
        break; // keep the pages that were paid for; the next poll goes on from here
      }
      searches += 1;
      await ctx.usage({ costMicros: SERPAPI_SEARCH_MICROS, units: 1, unit: 'search' });
      const room = last - next;
      for (const raw of raws.slice(0, room)) {
        const m = mapPlace(raw);
        if (m) items.push(m);
      }
      next += Math.min(raws.length, room);
      if (raws.length < PAGE_SIZE) {
        exhausted = true;
        break;
      }
    }
    const done = exhausted || next >= last;
    return { state: done ? 'succeeded' : 'running', items, nextOffset: next, ...callCost(searches * SERPAPI_SEARCH_MICROS) };
  },
  async cancel() {
    /* nothing runs at the provider between calls */
  },
};

export function createSerpapiProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the SerpApi API key is not set' };
      try {
        await client(ctx).get('/account.json');
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'lead.source@1': serpapiLeadSource },
  };
}
