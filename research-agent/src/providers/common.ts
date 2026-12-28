// Shared by the three search providers: result shaping and the usage report.
import { ZtrError, type ProviderCtx, type WebSearchResult } from '@ztr/sdk';

/** The most one search can cost (`pricing.default` in `tool.json`), in micro-USD; prices read 2026-12-25. */
export const PRICE_MICROS: Record<string, number> = { exa: 37_000, 'brave-search': 5_000, apify: 10_000 };
/** What each connection is paid with (`pricing.billing` in `tool.json`). */
export const BILLING: Record<string, 'money' | 'credits' | 'none'> = { exa: 'money', 'brave-search': 'money', apify: 'money' };

export const MAX_RESULTS = 20;
export const clampLimit = (n: number): number => Math.max(1, Math.min(MAX_RESULTS, Math.trunc(Number.isFinite(n) ? n : 5)));

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Keeps only results with an http(s) URL; a result with no usable URL could never carry a source. */
export function shapeResults(items: unknown, pick: (x: Record<string, unknown>) => { url: unknown; title: unknown; snippet: unknown }, limit: number): WebSearchResult['results'] {
  if (!Array.isArray(items)) return [];
  const out: WebSearchResult['results'] = [];
  for (const raw of items) {
    if (typeof raw !== 'object' || raw === null) continue;
    const p = pick(raw as Record<string, unknown>);
    const url = str(p.url, 2000);
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({ url, title: str(p.title, 300), snippet: str(p.snippet, 600) });
    if (out.length >= limit) break;
  }
  return out;
}

/** One billable search: the vendor's own cost when it reports one, the units always. */
export async function reportSearch(ctx: ProviderCtx, costMicros = 0): Promise<void> {
  await ctx.usage({ costMicros: Number.isFinite(costMicros) && costMicros > 0 ? Math.round(costMicros) : 0, units: 1, unit: 'search' });
}

/**
 * A vendor's refusal in words for the card: what is wrong and what to do next, never the key.
 * `details.reason` tells an empty vendor account from a spend limit of this workspace.
 */
export function plainRefusal(err: unknown, vendor: string): never {
  const details = err instanceof ZtrError ? ((err.details ?? {}) as { status?: unknown }) : {};
  const { status } = details;
  if (status === 401 || status === 403) throw new ZtrError('invalid_credentials', `${vendor} did not accept the API key (HTTP ${status}): enter a working key for ${vendor}`, details);
  if (status === 402) throw new ZtrError('quota_exhausted', `the ${vendor} account has no credit left (HTTP 402): add credit or raise its limit at ${vendor}`, { ...details, reason: 'provider_credit' });
  if (status === 429) throw new ZtrError('throttled', `${vendor} is getting too many requests (HTTP 429): wait a minute and try again, or check what your ${vendor} plan allows`, details);
  throw err;
}

export function unexpected(label: string): ZtrError {
  return new ZtrError('unavailable', `${label} returned an unexpected response`);
}
