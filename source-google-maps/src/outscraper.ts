// The `outscraper` provider (alternative): Outscraper's Google Maps search. One request answers a
// page of the search, so `start` only encodes the search and `status` fetches `skipPlaces`/`limit`.
import { ZtrError, jsonApi, type AsyncCapability, type LeadSourceInput, type LeadSourceItem, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { OUTSCRAPER_PLACE_MICROS, callCost, decodeRun, encodeRun, httpStatusOf, item, noCredit, searchText, str } from './common.js';

export const PROVIDER_ID = 'outscraper';
export const API_BASE = 'https://api.outscraper.com';

const client = (ctx: ProviderCtx) => jsonApi(ctx, { base: API_BASE, auth: { type: 'header', name: 'X-API-KEY' }, label: 'Outscraper', timeoutMs: 120_000 });

export function mapPlace(raw: Record<string, unknown>): LeadSourceItem | null {
  return item({
    externalId: str(raw.place_id) ?? str(raw.google_id) ?? str(raw.cid),
    name: raw.name,
    website: raw.site,
    phone: raw.phone,
    address: raw.full_address ?? raw.address,
    country: raw.country_code,
  });
}

/**
 * The response is `{ data: [[place, ...]] }`, one list per query, or `{ data: [place, ...]}`, one flat
 * list (Outscraper sends that when it merges the queries). Anything else is malformed.
 */
export function placesOf(body: unknown): Record<string, unknown>[] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new ZtrError('unavailable', 'Outscraper returned an unexpected response');
  const list: unknown[] = Array.isArray(data[0]) ? data[0] : data;
  if (list.some((x) => typeof x !== 'object' || x === null)) throw new ZtrError('unavailable', 'Outscraper returned an unexpected response');
  return list as Record<string, unknown>[];
}

export const outscraperLeadSource: AsyncCapability<LeadSourceInput, LeadSourceItem> = {
  async start(ctx, i) {
    if (!(await ctx.secret())) throw new ZtrError('needs_key', 'the Outscraper API key is not set');
    return { externalId: encodeRun(i) };
  },
  async status(ctx, externalId, { offset, limit }) {
    const run = decodeRun(externalId);
    const want = Math.max(0, Math.min(limit, run.limit - offset));
    if (want === 0) return { state: 'succeeded', items: [], nextOffset: offset, ...callCost(0) };
    let body: unknown;
    try {
      body = await client(ctx).get('/google-maps-search', { query: { query: searchText(run), limit: want, skipPlaces: offset, async: 'false' } });
    } catch (err) {
      if (httpStatusOf(err) === 402) throw noCredit('Outscraper asks for a payment first (HTTP 402): an unpaid invoice, or no way to pay on the account', 402);
      throw err;
    }
    const raws = placesOf(body);
    const items = raws.map(mapPlace).filter((x): x is LeadSourceItem => x !== null);
    // The answer names no cost: each place counts at the list price, the first 500 free ones too.
    const costMicros = raws.length * OUTSCRAPER_PLACE_MICROS;
    await ctx.usage({ costMicros, units: raws.length, unit: 'place' });
    const nextOffset = offset + raws.length;
    const done = raws.length < want || nextOffset >= run.limit;
    return { state: done ? 'succeeded' : 'running', items, nextOffset, ...callCost(costMicros) };
  },
  async cancel() {
    /* nothing runs at the provider between calls */
  },
};

export function createOutscraperProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the Outscraper API key is not set' };
      try {
        await client(ctx).get('/profile/balance');
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'lead.source@1': outscraperLeadSource },
  };
}
