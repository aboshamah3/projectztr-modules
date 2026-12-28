// The `scrapecreators` provider (alternative): ScrapeCreators' Reddit search. One request answers
// one keyword, so `start` only encodes the watch and the first `status` fetches every keyword once;
// later pages are served from the provider store so no further credit is spent on the same run.
import { ZtrError, jsonApi, type AsyncCapability, type ProviderCtx, type ProviderImpl, type SignalWatchInput, type SignalWatchItem } from '@ztr/sdk';
import { SCRAPECREATORS_REQUEST_MICROS, checkSources, decodeRun, encodeRun, httpStatusOf, matchItem, noCredit, searchWatch, startLimitMicros, str } from './common.js';

export const PROVIDER_ID = 'scrapecreators';
export const API_BASE = 'https://api.scrapecreators.com';
export const MAX_ITEMS = 500;

const client = (ctx: ProviderCtx) => jsonApi(ctx, { base: API_BASE, auth: { type: 'header', name: 'x-api-key' }, label: 'ScrapeCreators', timeoutMs: 60_000 });

export function mapPost(raw: Record<string, unknown>): SignalWatchItem | null {
  const title = str(raw.title);
  const body = str(raw.selftext) ?? str(raw.body);
  // `url` is what a link post points at (a shop, a video); the post itself is the permalink.
  const permalink = str(raw.permalink);
  return matchItem({
    url: permalink ? new URL(permalink, 'https://www.reddit.com').href : raw.url,
    author: raw.author,
    text: title && body ? `${title}\n\n${body}` : (title ?? body),
    at: raw.created_at_iso ?? raw.created_utc ?? raw.created,
  });
}

export function postsOf(body: unknown): Record<string, unknown>[] {
  const posts = (body as { posts?: unknown } | null)?.posts;
  if (!Array.isArray(posts)) throw new ZtrError('unavailable', 'ScrapeCreators returned an unexpected response');
  return posts.filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null);
}

async function search(ctx: ProviderCtx, keyword: string): Promise<{ items: SignalWatchItem[]; costMicros: number }> {
  let body: { credits_charged?: unknown } | null;
  try {
    body = await client(ctx).get('/v1/reddit/search', { query: { query: keyword, filter: 'posts', sort: 'new' } });
  } catch (err) {
    if (httpStatusOf(err) !== 402) throw err;
    throw noCredit('the ScrapeCreators account has no credits left, or the key has reached its own limit (HTTP 402): buy credits or raise that limit at ScrapeCreators', 402);
  }
  const posts = postsOf(body);
  // The answer names the credits it took; without that a request is one credit.
  const credits = typeof body?.credits_charged === 'number' && body.credits_charged >= 0 ? body.credits_charged : 1;
  const costMicros = Math.round(credits * SCRAPECREATORS_REQUEST_MICROS);
  await ctx.usage({ costMicros, units: 1, unit: 'request' });
  return { items: posts.map(mapPost).filter((m): m is SignalWatchItem => m !== null), costMicros };
}

export const scrapecreatorsSignalWatch: AsyncCapability<SignalWatchInput, SignalWatchItem> = {
  async start(ctx, i, o) {
    if (!(await ctx.secret())) throw new ZtrError('needs_key', 'the ScrapeCreators API key is not set');
    checkSources(i.sources);
    const maxMicros = startLimitMicros(o);
    return { externalId: encodeRun({ ...i, limit: MAX_ITEMS, ...(maxMicros !== undefined ? { maxMicros } : {}) }, o.idempotencyKey) };
  },
  async status(ctx, externalId, page) {
    return searchWatch(ctx, externalId, decodeRun(externalId), page, { priceMicros: SCRAPECREATORS_REQUEST_MICROS, search: (keyword) => search(ctx, keyword) });
  },
  async cancel() {
    /* nothing runs at the provider between calls */
  },
};

export function createScrapecreatorsProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the ScrapeCreators API key is not set' };
      try {
        await client(ctx).get('/v1/account/credit-balance');
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'signal.watch@1': scrapecreatorsSignalWatch },
  };
}
