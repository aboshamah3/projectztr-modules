// Firecrawl (mode `api`, key, egress api.firecrawl.dev). Firecrawl fetches and renders the page on
// its own infrastructure: POST /v2/scrape { url, formats: ['markdown', 'links'] } →
// { success, data: { markdown, links, metadata: { title, statusCode, sourceURL, url } } }.
// The v1 endpoints are gone: they answer 410 ENDPOINT_REMOVED (seen 2026-12-10).
// Credits (docs.firecrawl.dev, read 2026-12-25): 1 per page, 1 more per page of a PDF, none for a
// page that could not be read. The answer names them in `metadata.creditsUsed`.
import { z } from 'zod';
import { ZtrError, jsonApi, type PageFetchInput, type PageFetchResult, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { MAX_LINKS, MAX_TEXT_CHARS } from './extract.js';
import { assertPublicUrl } from './ssrf.js';

export const FIRECRAWL_ID = 'firecrawl';
export const FIRECRAWL_BASE = 'https://api.firecrawl.dev/v2';
/** Most pages of a PDF that are read (and paid for). */
export const MAX_PDF_PAGES = 10;
/** Milliseconds Firecrawl may take. Below 60 seconds: the database ends a call that waits longer. */
const PAGE_TIMEOUT_MS = 45_000;
export const FIRECRAWL_SIGNUP = 'https://www.firecrawl.dev/signin/signup';

const ScrapeResponse = z.object({
  success: z.boolean(),
  error: z.string().optional(),
  data: z
    .object({
      markdown: z.string().nullish(),
      links: z.array(z.string()).nullish(),
      metadata: z
        .object({
          title: z.union([z.string(), z.array(z.string())]).nullish(),
          statusCode: z.number().int().nullish(),
          sourceURL: z.string().nullish(),
          url: z.string().nullish(),
          creditsUsed: z.number().nonnegative().nullish(),
        })
        .passthrough()
        .nullish(),
    })
    .passthrough()
    .nullish(),
});

const api = (ctx: ProviderCtx) => jsonApi(ctx, { base: FIRECRAWL_BASE, auth: { type: 'bearer' }, label: 'Firecrawl', timeoutMs: PAGE_TIMEOUT_MS + 10_000 });

const NO_CREDITS = 'the Firecrawl account has no credits left: add credits or choose a larger plan at Firecrawl';

/** Firecrawl's refusals in words for the card: what is wrong and what to do next, never the key. */
function plain(err: unknown): never {
  const details = err instanceof ZtrError ? ((err.details ?? {}) as { status?: unknown }) : {};
  switch (details.status) {
    case 401:
    case 403:
      throw new ZtrError('invalid_credentials', `Firecrawl did not accept the API key (HTTP ${details.status}): enter a working key for Firecrawl`, details);
    case 402:
      throw new ZtrError('quota_exhausted', NO_CREDITS, { ...details, reason: 'provider_credit' });
    case 408:
      throw new ZtrError('unavailable', 'the page took too long to load in Firecrawl: try again later', details);
    case 429:
      throw new ZtrError('throttled', 'Firecrawl is getting too many requests (HTTP 429): wait a minute and try again', details);
    default:
      throw err;
  }
}

function httpLinks(links: readonly string[] | null | undefined): string[] {
  const out = new Set<string>();
  for (const l of links ?? []) {
    if (out.size >= MAX_LINKS) break;
    try {
      const u = new URL(l);
      if (u.protocol === 'http:' || u.protocol === 'https:') out.add(u.href);
    } catch {
      /* drop */
    }
  }
  return [...out];
}

export async function fetchFirecrawl(ctx: ProviderCtx, input: PageFetchInput): Promise<PageFetchResult> {
  const target = assertPublicUrl(input.url);
  const raw = await api(ctx).post('/scrape', {
    url: target.href,
    formats: ['markdown', 'links'],
    onlyMainContent: true,
    parsers: [{ type: 'pdf', maxPages: MAX_PDF_PAGES }],
    timeout: PAGE_TIMEOUT_MS,
  }).catch(plain);
  const parsed = ScrapeResponse.safeParse(raw);
  if (!parsed.success) throw new ZtrError('unavailable', 'Firecrawl returned an unexpected answer');
  if (!parsed.data.success || !parsed.data.data) throw new ZtrError('unavailable', 'Firecrawl could not scrape the page');
  const d = parsed.data.data;
  const title = Array.isArray(d.metadata?.title) ? (d.metadata?.title[0] ?? '') : (d.metadata?.title ?? '');
  // Credits of the plan, no money: core settles at the declared worth.
  await ctx.usage({ costMicros: 0, units: d.metadata?.creditsUsed ?? 1, unit: 'credit' });
  return {
    url: d.metadata?.url ?? d.metadata?.sourceURL ?? target.href,
    status: d.metadata?.statusCode ?? 200,
    title: title.trim(),
    text: (d.markdown ?? '').trim().slice(0, MAX_TEXT_CHARS),
    links: httpLinks(d.links),
  };
}

export function firecrawlProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'Firecrawl API key is not configured' };
      const usage = await api(ctx).get<{ data?: { remainingCredits?: unknown } } | null>('/team/credit-usage').catch(plain);
      const left = usage?.data?.remainingCredits;
      return typeof left === 'number' && left <= 0 ? { ok: false, message: NO_CREDITS } : { ok: true };
    },
    capabilities: {
      'page.fetch@1': (ctx, i) => fetchFirecrawl(ctx, i),
    },
  };
}
