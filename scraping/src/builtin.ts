// The `builtin` provider (mode `code`, no key, egress `public:*`): fetches one page over plain HTTP
// (no browser), honours robots.txt, and extracts title, main text and links with Readability.
//
// Every request goes through `ctx.fetch` (core's public egress: DNS-checked, connection pinned).
// Redirects are followed here, by hand (`redirect: 'manual'`), so each hop's target is re-checked
// against the SSRF guard and against robots.txt of its origin before it is requested.
import * as robotsParserTool from 'robots-parser';
import { ZtrError, parseRetryAfter, type PageFetchInput, type PageFetchResult, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { extractHtml, extractPlain } from './extract.js';
import { assertPublicUrl } from './ssrf.js';

export const BUILTIN_ID = 'builtin';
/** Product token matched against robots.txt `User-agent` groups. */
export const ROBOTS_AGENT = 'ProjectZTR-Scraper';
export const USER_AGENT = `${ROBOTS_AGENT}/0.1`;
export const MAX_REDIRECTS = 5;
/** Most bytes of a page (or robots.txt) read; the rest is dropped. */
export const MAX_BODY_BYTES = 2_000_000;
const ROBOTS_MAX_BYTES = 500_000;
const TIMEOUT_MS = 20_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

interface Robot {
  isAllowed(url: string, ua?: string): boolean | undefined;
}
// robots-parser is CommonJS (`module.exports = fn`); its typings do not describe that default
// export in a way NodeNext resolution accepts, so take the function off the namespace.
const robotsParser = ((robotsParserTool as unknown as { default?: unknown }).default ?? robotsParserTool) as (
  url: string,
  contents: string,
) => Robot;
/** Per-origin robots verdict for one fetch: a parsed file, allow-all, or disallow-all. */
type RobotsRule = Robot | 'allow' | 'deny';

/**
 * Core's error for a request that never left (`ctx.fetch`): the address is not allowed, or its name was not found.
 * The installed module bundles its own `@ztr/sdk`, so core's error is another class and `instanceof ZtrError` never
 * matches it; it is read by its shape and given back as an error of this bundle, in core's own words. Null for
 * everything else: a lost answer has a string `code` too (`ECONNRESET`) and proves nothing.
 */
export function coreRefusal(err: unknown): ZtrError | null {
  const e = err as { code?: unknown; message?: unknown; details?: { reason?: unknown } | null } | null | undefined;
  if (typeof e?.message !== 'string') return null;
  if (e.code === 'forbidden' && e.details?.reason === 'egress_denied') return new ZtrError('forbidden', e.message, e.details);
  if (e.code === 'unavailable' && e.message.startsWith('could not resolve ')) return new ZtrError('unavailable', e.message, e.details ?? undefined);
  return null;
}

async function send(ctx: ProviderCtx, url: URL, accept: string): Promise<Response> {
  try {
    return await ctx.fetch(url, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'user-agent': USER_AGENT, accept },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const refusal = coreRefusal(err);
    if (refusal) throw new ZtrError(refusal.code, refusal.message, { ...(refusal.details as object | undefined), host: url.hostname });
    const name = (err as { name?: string } | null)?.name;
    const why = name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : 'network error';
    throw new ZtrError('unavailable', `fetching ${url.hostname} failed (${why})`, { host: url.hostname });
  }
}

/**
 * GET with manual redirects: every target, the first one included, passes `assertPublicUrl` and
 * then `beforeHop` (the robots check) before it is requested. At most `MAX_REDIRECTS` hops.
 */
export async function guardedGet(
  ctx: ProviderCtx,
  start: URL,
  accept: string,
  beforeHop?: (url: URL) => Promise<void>,
): Promise<{ res: Response; url: URL }> {
  let url = assertPublicUrl(start);
  for (let hop = 0; ; hop++) {
    await beforeHop?.(url);
    const res = await send(ctx, url, accept);
    const location = res.headers.get('location');
    if (!REDIRECTS.has(res.status) || !location) return { res, url };
    await res.body?.cancel().catch(() => {});
    if (hop >= MAX_REDIRECTS) {
      throw new ZtrError('unavailable', `too many redirects (more than ${MAX_REDIRECTS})`, { host: url.hostname });
    }
    url = assertPublicUrl(location, url);
  }
}

/** Reads at most `max` bytes of the body as text (charset from `content-type`, else utf-8). */
export async function readCapped(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = value.byteLength > max - size ? value.subarray(0, max - size) : value;
      chunks.push(take);
      size += take.byteLength;
    }
  } catch {
    throw new ZtrError('unavailable', 'the page body could not be read');
  } finally {
    await reader.cancel().catch(() => {});
  }
  const buf = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    buf.set(c, at);
    at += c.byteLength;
  }
  const charset = /charset=["']?([\w-]+)/i.exec(res.headers.get('content-type') ?? '')?.[1];
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

/**
 * robots.txt of `origin` (RFC 9309): 2xx parsed; 4xx means no rules (allow all); 5xx, network
 * failure, or a redirect to a refused host means "unreachable", which is treated as disallow all.
 * When core refuses the site itself, its page would be refused too: that is said, not a rule of robots.txt.
 */
export async function loadRobots(ctx: ProviderCtx, origin: string): Promise<RobotsRule> {
  const robotsUrl = new URL('/robots.txt', origin);
  let res: Response;
  try {
    ({ res } = await guardedGet(ctx, robotsUrl, 'text/plain, */*;q=0.1'));
  } catch (err) {
    if (err instanceof ZtrError && err.code === 'needs_key') throw err;
    const refusal = coreRefusal(err);
    if (refusal && (refusal.details as { host?: unknown } | undefined)?.host === robotsUrl.hostname) throw refusal;
    return 'deny';
  }
  if (res.status >= 500) {
    await res.body?.cancel().catch(() => {});
    return 'deny';
  }
  if (res.status >= 300) {
    await res.body?.cancel().catch(() => {});
    return 'allow';
  }
  const body = await readCapped(res, ROBOTS_MAX_BYTES).catch(() => null);
  if (body === null) return 'deny';
  return robotsParser(robotsUrl.href, body);
}

export function robotsAllows(rule: RobotsRule, url: URL): boolean {
  if (rule === 'allow') return true;
  if (rule === 'deny') return false;
  return rule.isAllowed(url.href, ROBOTS_AGENT) !== false;
}

const HTML_TYPES = /^(text\/html|application\/xhtml\+xml)\b/i;
const TEXT_TYPES = /^text\/plain\b/i;

/** `page.fetch@1` for the built-in provider. */
export async function fetchBuiltin(ctx: ProviderCtx, input: PageFetchInput): Promise<PageFetchResult> {
  if (input.render === true) {
    throw new ZtrError('invalid_input', 'the built-in scraper fetches over plain HTTP and cannot render JavaScript; choose Firecrawl or Apify to render pages', {
      provider: BUILTIN_ID,
    });
  }
  const start = assertPublicUrl(input.url);
  const robots = new Map<string, RobotsRule>();
  const checkRobots = async (url: URL) => {
    let rule = robots.get(url.origin);
    if (rule === undefined) {
      rule = await loadRobots(ctx, url.origin);
      robots.set(url.origin, rule);
    }
    if (!robotsAllows(rule, url)) {
      throw new ZtrError('forbidden', `robots.txt of ${url.hostname} disallows fetching this page`, { reason: 'robots_txt', host: url.hostname });
    }
  };

  const { res, url } = await guardedGet(ctx, start, 'text/html, application/xhtml+xml, text/plain;q=0.8, */*;q=0.1', checkRobots);
  const type = res.headers.get('content-type') ?? 'text/html';
  if (res.status === 429) {
    await res.body?.cancel().catch(() => {});
    const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
    throw new ZtrError('throttled', `${url.hostname} is rate limiting requests (HTTP 429)`, {
      status: 429,
      host: url.hostname,
      ...(retryAfterMs !== null ? { retryAfterMs } : {}),
    });
  }
  if (REDIRECTS.has(res.status)) {
    await res.body?.cancel().catch(() => {});
    await ctx.usage({ costMicros: 0, units: 1, unit: 'page' });
    return { url: url.href, status: res.status, title: '', text: '', links: [] };
  }
  if (!HTML_TYPES.test(type) && !TEXT_TYPES.test(type)) {
    await res.body?.cancel().catch(() => {});
    throw new ZtrError('invalid_input', `the page is ${type.split(';')[0]}, not HTML or plain text`, { status: res.status });
  }
  const body = await readCapped(res, MAX_BODY_BYTES);
  const extracted = TEXT_TYPES.test(type) ? extractPlain(body) : extractHtml(body, url);
  await ctx.usage({ costMicros: 0, units: 1, unit: 'page' });
  return { url: url.href, status: res.status, ...extracted };
}

export function builtinProvider(): ProviderImpl {
  return {
    // No key and no account: nothing to check without fetching someone's page.
    async check() {
      return { ok: true };
    },
    capabilities: {
      'page.fetch@1': (ctx, i) => fetchBuiltin(ctx, i),
    },
  };
}
