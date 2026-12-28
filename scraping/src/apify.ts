// Apify (mode `api`, key, egress api.apify.com) running the Actor `apify/website-content-crawler`
// for exactly one page. `page.fetch@1` answers in one call, so the run is started, polled until it
// ends and its one row is read here. Polling (not Apify's run-sync address) for two reasons: the run
// says what it cost, and no single wait passes 60 seconds, after which the database ends the call
// and a page that was paid for would be lost.
import { z } from 'zod';
import { ZtrError, jsonApi, type PageFetchInput, type PageFetchResult, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { apifyCapability } from '@ztr/sdk/providers/apify';
import { MAX_LINKS, MAX_TEXT_CHARS } from './extract.js';
import { assertPublicUrl } from './ssrf.js';

export const APIFY_ID = 'apify';
export const APIFY_BASE = 'https://api.apify.com/v2';
export const APIFY_SIGNUP = 'https://console.apify.com/sign-up';
export const APIFY_ACTOR = 'apify/website-content-crawler';
/**
 * The Actor has no price per page: Apify bills memory x time. Its own memory (8 GB) and this time
 * limit are therefore the cap: 8 GB x 90 s at $0.20 per GB-hour is $0.04 (read 2026-12-25).
 */
export const APIFY_MEMORY_GB = 8;
export const APIFY_RUN_SECONDS = 90;
const POLL_MS = 3_000;
/** The run's own time, and time to wait in Apify's queue and for the final cost. */
const DEADLINE_MS = (APIFY_RUN_SECONDS + 25) * 1000;

const Item = z
  .object({
    url: z.string().nullish(),
    text: z.string().nullish(),
    markdown: z.string().nullish(),
    metadata: z.object({ title: z.string().nullish(), canonicalUrl: z.string().nullish() }).passthrough().nullish(),
    crawl: z.object({ loadedUrl: z.string().nullish(), httpStatusCode: z.number().int().nullish() }).passthrough().nullish(),
    links: z.array(z.union([z.string(), z.object({ url: z.string() }).passthrough()])).nullish(),
  })
  .passthrough();
type Item = z.infer<typeof Item>;

const crawl = apifyCapability<PageFetchInput, Item>(
  APIFY_ACTOR,
  (i) => ({
    startUrls: [{ url: i.url }],
    maxCrawlPages: 1,
    maxCrawlDepth: 0,
    maxResults: 1,
    crawlerType: i.render === true ? 'playwright:adaptive' : 'cheerio',
    respectRobotsTxtFile: true,
    saveMarkdown: false,
    proxyConfiguration: { useApifyProxy: true },
  }),
  (row) => Item.safeParse(row).data ?? null,
  { limits: { timeoutSecs: APIFY_RUN_SECONDS } },
);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Runs the crawl to its end and returns its row; what the run cost is reported however it ended. */
async function runOnce(ctx: ProviderCtx, input: PageFetchInput, o: ApifyFetchOptions): Promise<Item | undefined> {
  const { externalId } = await crawl.start(ctx, input, { idempotencyKey: input.url });
  const until = Date.now() + (o.deadlineMs ?? DEADLINE_MS);
  let costMicros = 0;
  try {
    for (;;) {
      const s = await crawl.status(ctx, externalId, { offset: 0, limit: 1 });
      costMicros = Math.max(costMicros, s.costMicros);
      if (s.state === 'succeeded') return s.items[0];
      if (s.state !== 'queued' && s.state !== 'running') throw new ZtrError('unavailable', 'Apify could not read the page: the run failed or took too long');
      if (Date.now() >= until) {
        await crawl.cancel(ctx, externalId).catch(() => undefined);
        throw new ZtrError('unavailable', 'Apify took too long to read the page, so the run was stopped');
      }
      await sleep(o.pollMs ?? POLL_MS);
    }
  } finally {
    // A cost of 0 is not reported: core then keeps the declared price.
    if (costMicros > 0) await ctx.usage({ costMicros, units: 1, unit: 'page' });
  }
}

export interface ApifyFetchOptions {
  /** Pause between polls, and how long a run may take in all. Tests shorten both. */
  pollMs?: number;
  deadlineMs?: number;
}

export async function fetchApify(ctx: ProviderCtx, input: PageFetchInput, o: ApifyFetchOptions = {}): Promise<PageFetchResult> {
  const target = assertPublicUrl(input.url);
  if (!(await ctx.secret())) throw new ZtrError('needs_key', 'the Apify API token is not set');
  const item = await runOnce(ctx, { ...input, url: target.href }, o);
  if (!item) throw new ZtrError('unavailable', 'Apify returned no page (blocked, robots.txt or timed out)');
  const links = new Set<string>();
  for (const l of item.links ?? []) {
    if (links.size >= MAX_LINKS) break;
    const href = typeof l === 'string' ? l : l.url;
    try {
      const u = new URL(href);
      if (u.protocol === 'http:' || u.protocol === 'https:') links.add(u.href);
    } catch {
      /* drop */
    }
  }
  return {
    url: item.crawl?.loadedUrl ?? item.url ?? target.href,
    status: item.crawl?.httpStatusCode ?? 200,
    title: (item.metadata?.title ?? '').trim(),
    text: (item.text ?? item.markdown ?? '').trim().slice(0, MAX_TEXT_CHARS),
    links: [...links],
  };
}

export function apifyProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'Apify API token is not configured' };
      await jsonApi(ctx, { base: APIFY_BASE, auth: { type: 'bearer' }, label: 'Apify' })
        .get('/users/me')
        .catch((err: unknown) => {
          // Said on the card: what is wrong and what to do next, never the key.
          const status = err instanceof ZtrError ? (err.details as { status?: unknown } | undefined)?.status : undefined;
          if (status === 401 || status === 403) throw new ZtrError('invalid_credentials', `Apify did not accept the API key (HTTP ${status}): enter a working key for Apify`, { status });
          throw err;
        });
      return { ok: true };
    },
    capabilities: {
      'page.fetch@1': (ctx, i) => fetchApify(ctx, i),
    },
  };
}
