// Apify (recommended): a hiring Actor and a technology Actor bound to signal.watch@1 through
// `apifyCapability`; every call goes through `ctx.fetch`. Actor ids are settings because Actors
// change. A watch covers one source, so `start` picks the Actor for it; `status` and `cancel` only
// need the run id. The hiring Actor gets the input its page documents (read 2026-12-25); another Actor
// from the settings gets a general one. The mapping accepts the common field spellings and drops what
// it cannot read.
import { ZtrError, jsonApi, type ProviderImpl, type SignalWatch, type SignalWatchInput, type SignalWatchItem } from '@ztr/sdk';
import { apifyCapability } from '@ztr/sdk/providers/apify';
import { DAY_MS, DEFAULT_HIRING_ACTOR, DEFAULT_TECHNOLOGY_ACTOR, MAX_ITEMS, START_PRICE_USD, isoAt, oneSource, parseSettings, requireKey, signalItem, startLimitMicros, str, rec, type Source } from '../common.js';

export const APIFY_ID = 'apify';
export const APIFY_BASE = 'https://api.apify.com/v2';
const SUPPORTED: readonly Source[] = ['hiring', 'technology'];

/** An Indeed search page, newest jobs first. */
const indeedSearch = (keyword: string): string => `https://www.indeed.com/jobs?${new URLSearchParams({ q: keyword, sort: 'date' }).toString()}`;

/** Actor input for one source. */
export function mapInput(i: SignalWatchInput, actorId: string = DEFAULT_HIRING_ACTOR): Record<string, unknown> {
  const source = oneSource(i.sources, SUPPORTED, 'Apify');
  const [first, ...others] = i.keywords;
  if (source === 'technology') return { keywords: i.keywords, technologies: i.keywords, technology: first, maxItems: MAX_ITEMS, maxResults: MAX_ITEMS };
  if (actorId !== DEFAULT_HIRING_ACTOR) return { queries: i.keywords, position: first, maxItems: MAX_ITEMS, sort: 'date' };
  // `position` is one search; every other keyword goes in as the address of its own search page. The
  // limit counts per search, so the searches share the items of a watch.
  return {
    position: first,
    ...(others.length > 0 ? { startUrls: others.map((k) => ({ url: indeedSearch(k) })) } : {}),
    maxItemsPerSearch: Math.max(1, Math.floor(MAX_ITEMS / Math.max(1, i.keywords.length))),
    saveOnlyUniqueItems: true,
  };
}

/**
 * The standard technology Actor looks up websites it is given; it cannot find sites by technology. A
 * watch would pay for a run that finds nothing, so it is refused before a ticket or a run is made.
 */
export function checkTechnologyActor(source: string, technologyActorId: string): void {
  if (source !== 'technology' || technologyActorId.replace('~', '/') !== DEFAULT_TECHNOLOGY_ACTOR) return;
  throw new ZtrError(
    'invalid_input',
    `the Apify Actor "${DEFAULT_TECHNOLOGY_ACTOR}" looks up websites you name; it cannot find companies by the technology they use. Choose Exa or BuiltWith for a technology watch, or enter another Actor in the settings (technologyActorId)`,
    { fields: ['source'] },
  );
}

/** "3 days ago", "30+ days ago", "Just posted": a day counted back from when the page was read. */
function relativeAt(text: unknown, readAt: unknown): string | undefined {
  const base = Date.parse(isoAt(readAt) ?? '');
  if (typeof text !== 'string' || Number.isNaN(base)) return undefined;
  const m = /(\d+)\+?\s*(hour|day|week|month)s?\s+ago/i.exec(text);
  if (m) {
    const unit = { hour: DAY_MS / 24, day: DAY_MS, week: 7 * DAY_MS, month: 30 * DAY_MS }[m[2]!.toLowerCase() as 'hour' | 'day' | 'week' | 'month'];
    return new Date(base - Number(m[1]) * unit).toISOString();
  }
  return /just posted|today/i.test(text) ? new Date(base).toISOString() : undefined;
}

/** One dataset row to a signal; null when it has no url, text or time. */
export function mapItem(raw: Record<string, unknown>): SignalWatchItem | null {
  const company = str(raw.companyName) ?? str(raw.company) ?? str(rec(raw.company).name);
  const used = str(raw.matchedTechnology);
  // A row that names the technology it matched is a website: its title is a page title, not a job.
  const title = used ? undefined : (str(raw.positionName) ?? str(raw.title) ?? str(raw.jobTitle));
  const tech = used ?? str(raw.technology) ?? str(raw.tech) ?? str(raw.name);
  const detail = str(raw.description) ?? str(raw.snippet);
  const headline = title ? (company ? `${company} is hiring: ${title}` : `Hiring: ${title}`) : tech ? `${company ?? str(raw.domain) ?? 'A company'} uses ${tech}` : undefined;
  // The first of them that is a date: a text such as "3 days ago" alone would drop a row that was paid for.
  const times = [raw.postingDateParsed, raw.postedAt, raw.datePosted, raw.publishedAt, raw.firstDetected, raw.lastVisited];
  return signalItem({
    url: raw.url ?? raw.jobUrl ?? raw.link ?? raw.externalApplyLink ?? (str(raw.domain) ? `https://${str(raw.domain)}` : undefined),
    author: company,
    text: headline && detail ? `${headline}\n\n${detail}` : (headline ?? detail),
    at: relativeAt(raw.postingDateParsed === undefined ? raw.postedAt : undefined, raw.scrapedAt) ?? times.map(isoAt).find((t) => t !== undefined) ?? raw.scrapedAt,
  });
}

const capability: SignalWatch = (() => {
  const bound = (actor: string, maxUsd: number) =>
    apifyCapability<SignalWatchInput, SignalWatchItem>(actor, (i) => mapInput(i, actor), mapItem, { limits: { timeoutSecs: 900, maxTotalChargeUsd: maxUsd, startPriceUsd: START_PRICE_USD } });
  return {
    async start(ctx, i, o) {
      await requireKey(ctx, 'Apify');
      const s = parseSettings(ctx.settings);
      const source = oneSource(i.sources, SUPPORTED, 'Apify');
      checkTechnologyActor(source, s.technologyActorId);
      // A start that carries a cost limit (`maxCostUsd`, set by intent_signals.watches.create:
      // the watch's cap, never above what a person approved) is charged no more than that by Apify.
      const max = startLimitMicros(o);
      const maxUsd = max === undefined ? s.maxCostUsdPerRun : Math.min(s.maxCostUsdPerRun, max / 1_000_000);
      return bound(source === 'hiring' ? s.hiringActorId : s.technologyActorId, maxUsd).start(ctx, i, o);
    },
    async status(ctx, id, o) {
      await requireKey(ctx, 'Apify');
      const r = await bound('x/y', parseSettings(ctx.settings).maxCostUsdPerRun).status(ctx, id, o);
      if (r.items.length > 0) await ctx.usage({ costMicros: 0, units: r.items.length, unit: 'records' });
      return r;
    },
    async cancel(ctx, id) {
      await requireKey(ctx, 'Apify');
      return bound('x/y', 1).cancel(ctx, id);
    },
  };
})();

export function createApifyProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the Apify API token is not set' };
      try {
        await jsonApi(ctx, { base: APIFY_BASE, auth: { type: 'bearer' }, label: 'Apify' }).get('/users/me');
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'signal.watch@1': capability },
  };
}
