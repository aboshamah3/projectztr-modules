// Scraping engine tool (`scraping`, provides `page.fetch@1`). Providers: `builtin` (code, no key,
// plain HTTP, robots.txt honoured, SSRF-guarded on every hop; recommended), `firecrawl` and `apify`
// (api, with the user's key; both render JavaScript). Its actions fetch a page through whichever
// provider the workspace chose, keep the last copy per URL in `tool_scraping.page_cache`, and show
// a person's company website on the person's "Website" tab.
import { z } from 'zod';
import { ZtrError, defineAction, defineTool, servedProvider, type ActionCtx, type CostEstimate, type ToolDef, type PageFetch } from '@ztr/sdk';
import { BUILTIN_ID, builtinProvider } from './builtin.js';
import { FIRECRAWL_ID, MAX_PDF_PAGES, firecrawlProvider } from './firecrawl.js';
import { APIFY_ID, apifyProvider } from './apify.js';
import { sqlRepo, type CachedPage, type ScrapingRepo } from './repo.js';
import { assertPublicUrl } from './ssrf.js';

export { BUILTIN_ID, builtinProvider, fetchBuiltin, guardedGet, loadRobots, robotsAllows, ROBOTS_AGENT, MAX_REDIRECTS } from './builtin.js';
export { FIRECRAWL_ID, FIRECRAWL_BASE, MAX_PDF_PAGES, firecrawlProvider, fetchFirecrawl } from './firecrawl.js';
export { APIFY_ID, APIFY_BASE, APIFY_ACTOR, APIFY_MEMORY_GB, APIFY_RUN_SECONDS, apifyProvider, fetchApify } from './apify.js';
export { assertPublicUrl, isBlockedHost, isBlockedIPv4, isBlockedIPv6 } from './ssrf.js';
export { extractHtml } from './extract.js';
export { sqlRepo, urlKey, type ScrapingRepo, type CachedPage } from './repo.js';

export const TOOL_ID = 'scraping';
/** The most one page can cost (`pricing.default` in `tool.json`), in micro-USD; Firecrawl's are credits at their dearest price. */
export const PRICE_MICROS: Record<string, number> = { [BUILTIN_ID]: 0, [FIRECRAWL_ID]: 22_000, [APIFY_ID]: 50_000 };
/** What each connection is paid with (`pricing.billing` in `tool.json`). */
export const BILLING: Record<string, 'money' | 'credits' | 'none'> = { [BUILTIN_ID]: 'none', [FIRECRAWL_ID]: 'credits', [APIFY_ID]: 'money' };
/** Default age (hours) after which a cached copy is fetched again. */
export const DEFAULT_MAX_AGE_HOURS = 24;
/** Characters of page text shown on the person's Website tab. */
export const EXCERPT_CHARS = 600;

const MaxAge = z.number().int().min(0).max(720).default(DEFAULT_MAX_AGE_HOURS);

export const FetchInput = z
  .object({
    url: z.string().min(1).max(2048),
    /** Render JavaScript first (Firecrawl, Apify). The built-in provider refuses it. */
    render: z.boolean().optional(),
    /** Use a cached copy younger than this many hours (0: always fetch). */
    maxAgeHours: MaxAge,
    /** Read the page with this connection only; default: the tool's connections in order. */
    providerId: z.enum([BUILTIN_ID, FIRECRAWL_ID, APIFY_ID]).optional(),
  })
  .strict();
export const PageOutput = z.object({
  url: z.string(),
  status: z.number().int(),
  title: z.string(),
  text: z.string(),
  links: z.array(z.string()),
  provider: z.string(),
  cached: z.boolean(),
  fetchedAt: z.date(),
});
export const PersonWebsiteInput = z.object({ personId: z.uuid(), maxAgeHours: MaxAge }).strict();
export const WebsiteInput = z.object({ personId: z.uuid() }).strict();
export const WebsiteOutput = z.object({
  state: z.enum(['fetched', 'not_fetched', 'no_domain']),
  domain: z.string().nullable(),
  url: z.string().nullable(),
  status: z.number().int().nullable(),
  title: z.string().nullable(),
  excerpt: z.string().nullable(),
  linkCount: z.number().int().nullable(),
  provider: z.string().nullable(),
  fetchedAt: z.date().nullable(),
});

export interface ScrapingOptions {
  repo?: ScrapingRepo;
}

/** `acme.com`, `www.acme.com/`, `https://acme.com/about` → the host, lower case; null if unusable. */
export function domainHost(domain: string): string | null {
  const d = domain.trim();
  if (!d) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(d) ? d : `https://${d}`);
    return u.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

export function createTool(opts: ScrapingOptions = {}): ToolDef {
  const repo = opts.repo ?? sqlRepo;

  type Ask = { url: string; render?: boolean | undefined; maxAgeHours: number; providerId?: string | undefined };

  /** The kept copy that answers this request without fetching, or null. */
  async function keptCopy(tx: ActionCtx['tx'], url: URL, i: Ask, now: number): Promise<CachedPage | null> {
    if (i.render === true || i.maxAgeHours <= 0) return null;
    const hit = await repo.get(tx, url.href);
    if (!hit || (i.providerId !== undefined && hit.provider !== i.providerId)) return null;
    return now - hit.fetchedAt.getTime() < i.maxAgeHours * 3_600_000 ? hit : null;
  }

  /** What a request can cost: nothing from the kept copy or the built-in reader, else one page of the connection. */
  async function estimate(tx: ActionCtx['tx'], i: Ask): Promise<CostEstimate> {
    const free = (basis: string): CostEstimate => ({ maxMicros: 0, currency: 'USD', basis });
    if (await keptCopy(tx, assertPublicUrl(i.url), i, Date.now())) return free('Free: the copy of this page fetched earlier is used');
    const provider = i.providerId ?? (await repo.activeProvider(tx)) ?? BUILTIN_ID;
    const maxMicros = PRICE_MICROS[provider];
    if (maxMicros === undefined) throw new ZtrError('unavailable', `no price is known for "${provider}"`);
    if (maxMicros === 0) return free('Free: one page with the built-in reader');
    if (BILLING[provider] === 'credits') return { maxMicros, moneyMicros: 0, currency: 'USD', basis: `One page with Firecrawl: 1 credit of your plan, at most ${1 + MAX_PDF_PAGES} credits for a PDF` };
    return { maxMicros, currency: 'USD', basis: `One page with Apify: at most $${(maxMicros / 1_000_000).toFixed(2)}` };
  }

  async function fetchPage(ctx: ActionCtx, i: Ask) {
    const { render, providerId } = i;
    const url = assertPublicUrl(i.url);
    const hit = await keptCopy(ctx.tx, url, i, ctx.now().getTime());
    if (hit) {
      return { url: hit.finalUrl, status: hit.status, title: hit.title, text: hit.text, links: hit.links, provider: hit.provider, cached: true, fetchedAt: hit.fetchedAt };
    }
    const fetchCap = (await ctx.capability('page.fetch@1', providerId ? { providerId: `${TOOL_ID}/${providerId}` } : undefined)) as PageFetch;
    const r = await fetchCap(undefined as never, { url: url.href, ...(render !== undefined ? { render } : {}) });
    const provider = servedProvider(fetchCap)?.providerId ?? providerId ?? (await repo.activeProvider(ctx.tx)) ?? 'unknown';
    const fetchedAt = ctx.now();
    const page: CachedPage = {
      url: url.href,
      host: url.hostname.toLowerCase(),
      finalUrl: r.url,
      provider,
      status: r.status,
      title: r.title,
      text: r.text,
      links: r.links,
      fetchedAt,
    };
    await repo.put(ctx.tx, page);
    return { url: r.url, status: r.status, title: r.title, text: r.text, links: r.links, provider, cached: false, fetchedAt };
  }

  /** The home page of the website of the person's company. */
  async function homePage(tx: ActionCtx['tx'], personId: string): Promise<string> {
    const domain = await repo.personDomain(tx, personId);
    const host = domain ? domainHost(domain) : null;
    if (!host) throw new ZtrError('not_found', "the person's company has no website domain");
    return `https://${host}/`;
  }

  const fetchAction = defineAction({
    id: 'scraping.fetch',
    version: 1,
    title: 'Fetch a web page',
    description:
      'Fetches one public web page and returns its title, main text and links. Private, loopback and link-local addresses are refused, and the built-in provider honours robots.txt. A cached copy younger than maxAgeHours is returned without fetching. providerId (builtin, firecrawl, apify) reads it with that connection, for example when the built-in reader found an empty page.',
    input: FetchInput,
    output: PageOutput,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: true,
    estimateCost: (ctx, input) => estimate(ctx.tx, input),
    async handler(ctx, input) {
      return fetchPage(ctx, input);
    },
  });

  const fetchPersonWebsite = defineAction({
    id: 'scraping.fetch_person_website',
    version: 1,
    title: "Fetch a person's company website",
    description: "Fetches the home page of the website of the person's company (its domain) and caches it: scraping.website shows the copy.",
    input: PersonWebsiteInput,
    output: PageOutput,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: true,
    estimateCost: async (ctx, input) => estimate(ctx.tx, { url: await homePage(ctx.tx, input.personId), maxAgeHours: input.maxAgeHours }),
    async handler(ctx, input) {
      return fetchPage(ctx, { url: await homePage(ctx.tx, input.personId), maxAgeHours: input.maxAgeHours });
    },
  });

  const website = defineAction({
    id: 'scraping.website',
    version: 1,
    title: 'Company website',
    description: "The last fetched copy of the person's company website: title, a text excerpt, status and when it was fetched. Never fetches.",
    input: WebsiteInput,
    output: WebsiteOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const empty = { url: null, status: null, title: null, excerpt: null, linkCount: null, provider: null, fetchedAt: null };
      const domain = await repo.personDomain(ctx.tx, input.personId);
      const host = domain ? domainHost(domain) : null;
      if (!host) return { state: 'no_domain' as const, domain: null, ...empty };
      const page = (await repo.get(ctx.tx, `https://${host}/`)) ?? (await repo.latestForHost(ctx.tx, host));
      if (!page) return { state: 'not_fetched' as const, domain: host, ...empty };
      const excerpt = page.text.length > EXCERPT_CHARS ? `${page.text.slice(0, EXCERPT_CHARS).trimEnd()}…` : page.text;
      return {
        state: 'fetched' as const,
        domain: host,
        url: page.finalUrl,
        status: page.status,
        title: page.title,
        excerpt,
        linkCount: page.links.length,
        provider: page.provider,
        fetchedAt: page.fetchedAt,
      };
    },
  });

  return defineTool({
    actions: [fetchAction, fetchPersonWebsite, website],
    providers: {
      [BUILTIN_ID]: builtinProvider(),
      [FIRECRAWL_ID]: firecrawlProvider(),
      [APIFY_ID]: apifyProvider(),
    },
  });
}

export default createTool();
