// The `apify` provider (recommended): the Apify Actor `compass/crawler-google-places`, bound to
// `lead.source@1` through `apifyCapability` (every call goes through `ctx.fetch`).
import { ZtrError, jsonApi, type AsyncCapability, type LeadSourceInput, type LeadSourceItem, type ProviderImpl } from '@ztr/sdk';
import { apifyCapability } from '@ztr/sdk/providers/apify';
import { START_PRICE_USD, item, str } from './common.js';

export const PROVIDER_ID = 'apify';
export const ACTOR_ID = 'compass/crawler-google-places';
export const API_BASE = 'https://api.apify.com/v2';

export function mapInput(i: LeadSourceInput): Record<string, unknown> {
  return {
    searchStringsArray: [i.query],
    ...(i.location ? { locationQuery: i.location } : {}),
    maxCrawledPlacesPerSearch: i.limit,
    language: 'en',
  };
}

export function mapItem(raw: Record<string, unknown>): LeadSourceItem | null {
  return item({
    externalId: str(raw.placeId) ?? str(raw.cid) ?? str(raw.url),
    name: raw.title,
    website: raw.website,
    phone: raw.phone ?? raw.phoneUnformatted,
    address: raw.address,
    country: raw.countryCode,
  });
}

/**
 * A start that carries a cost limit (`maxCostUsd`, set by source_google_maps.search: the run's
 * cap, never above what a person approved) sends it as the run's `maxTotalChargeUsd`, so Apify stops
 * charging there itself. A start without one carries the price core reserves: no run is without a limit.
 */
const capability: AsyncCapability<LeadSourceInput, LeadSourceItem> = (() => {
  const bound = (maxUsd: number) =>
    apifyCapability<LeadSourceInput, LeadSourceItem>(ACTOR_ID, mapInput, mapItem, { limits: { timeoutSecs: 900, maxTotalChargeUsd: maxUsd, startPriceUsd: START_PRICE_USD } });
  const plain = bound(START_PRICE_USD);
  return {
    start(ctx, i, o) {
      const max = (o as { maxCostUsd?: unknown }).maxCostUsd;
      return (typeof max === 'number' && Number.isFinite(max) && max > 0 ? bound(max) : plain).start(ctx, i, o);
    },
    status: (ctx, id, o) => plain.status(ctx, id, o),
    cancel: (ctx, id) => plain.cancel(ctx, id),
  };
})();

export function createApifyProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the Apify API token is not set' };
      try {
        await jsonApi(ctx, { base: API_BASE, auth: { type: 'bearer' }, label: 'Apify' }).get('/users/me');
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'lead.source@1': capability },
  };
}
