// The `apify` provider (recommended): the Apify Actor `trudax/reddit-scraper-lite`, bound to
// `signal.watch@1` through `apifyCapability` (every call goes through `ctx.fetch`).
import { ZtrError, jsonApi, type AsyncCapability, type ProviderImpl, type SignalWatchInput, type SignalWatchItem } from '@ztr/sdk';
import { apifyCapability } from '@ztr/sdk/providers/apify';
import { START_PRICE_USD, checkSources, matchItem, str } from './common.js';

export const PROVIDER_ID = 'apify';
export const ACTOR_ID = 'trudax/reddit-scraper-lite';
export const API_BASE = 'https://api.apify.com/v2';
/** Most posts one run may return, whatever the caller asks for. */
export const MAX_ITEMS = 500;
/** Most posts of one search: the Actor stops at 10 when it is not told. */
const MAX_PER_SEARCH = 100;

export function mapInput(i: SignalWatchInput): Record<string, unknown> {
  checkSources(i.sources);
  return {
    searches: i.keywords,
    searchPosts: true,
    searchComments: false,
    searchCommunities: false,
    searchUsers: false,
    sort: 'new',
    skipComments: true,
    maxPostCount: Math.min(MAX_PER_SEARCH, Math.floor(MAX_ITEMS / Math.max(1, i.keywords.length))),
    maxItems: MAX_ITEMS,
  };
}

export function mapItem(raw: Record<string, unknown>): SignalWatchItem | null {
  const kind = str(raw.dataType);
  if (kind !== undefined && kind !== 'post') return null;
  const title = str(raw.title);
  const body = str(raw.body);
  return matchItem({
    url: raw.url,
    author: raw.username,
    text: title && body ? `${title}\n\n${body}` : (title ?? body),
    at: raw.createdAt,
  });
}

/**
 * A start that carries a cost limit (`maxCostUsd`, set by social_sourcing.watches.create: the
 * watch's cap, never above what a person approved) sends it as the run's `maxTotalChargeUsd`, so
 * Apify stops charging there itself. A start without one carries the price core reserves: no run is
 * without a limit.
 */
const capability: AsyncCapability<SignalWatchInput, SignalWatchItem> = (() => {
  const bound = (maxUsd: number) =>
    apifyCapability<SignalWatchInput, SignalWatchItem>(ACTOR_ID, mapInput, mapItem, {
      limits: { maxItems: MAX_ITEMS, timeoutSecs: 900, maxTotalChargeUsd: maxUsd, startPriceUsd: START_PRICE_USD },
    });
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
    capabilities: { 'signal.watch@1': capability },
  };
}
