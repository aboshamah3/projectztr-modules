// Shared helpers of the providers: prices, the sources the tool understands, item normalisation, the
// encoded run id of the synchronous provider and the walk through its keywords.
import { createHash, randomUUID } from 'node:crypto';
import { ZtrError, type ErrorCode, type JobState, type ProviderCtx, type SignalWatchInput, type SignalWatchItem } from '@ztr/sdk';

// ---- prices: the same figures as `pricing` in tool.json (keep them equal) ----

/** What each connection is paid with (`pricing.billing`). */
export const BILLING: Record<string, 'money' | 'credits'> = { apify: 'money', scrapecreators: 'credits' };
/** Apify: what core reserves when a run starts, and the limit of a run that names none. */
export const START_PRICE_USD = 5;
/** ScrapeCreators: one credit for a request; 25,000 credits are $47. */
export const SCRAPECREATORS_REQUEST_MICROS = 1_880;
/** The most one status call costs: a request for each of 20 keywords ($0.0376), rounded up. Apify polls are free. */
export const PAGE_PRICE_MICROS: Record<string, number> = { scrapecreators: 40_000 };

/**
 * What this one call cost. A cost of 0 gets a run id of its own, because core books the full declared
 * price for a priced call that names no cost.
 */
export const callCost = (micros: number): { costMicros: number; cumulative?: boolean; providerRunId?: string } =>
  micros > 0 ? { costMicros: micros } : { costMicros: 0, cumulative: true, providerRunId: `free:${randomUUID()}` };

/** The vendor's account cannot pay for this: said in plain words, and never mixed up with a spend limit here. */
export const noCredit = (message: string, status: number): ZtrError => new ZtrError('quota_exhausted', message, { status, reason: 'provider_credit' });
export const httpStatusOf = (err: unknown): unknown => (err instanceof ZtrError ? (err.details as { status?: unknown } | undefined)?.status : undefined);

/** Sources both providers can watch. Anything else is refused before a request is made. */
export const SOURCES = ['reddit'] as const;
export type Source = (typeof SOURCES)[number];

export const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

/** Throws `invalid_input` for a source the tool cannot watch; returns the list otherwise. */
export function checkSources(sources: string[]): Source[] {
  const bad = sources.filter((s) => !(SOURCES as readonly string[]).includes(s));
  if (bad.length > 0) {
    throw new ZtrError('invalid_input', `unsupported source: ${bad.join(', ')} (supported: ${SOURCES.join(', ')})`);
  }
  return sources as Source[];
}

/** ISO 8601 from an ISO string, epoch seconds or epoch milliseconds; undefined when it is none of them. */
export function isoAt(v: unknown): string | undefined {
  let d: Date;
  if (typeof v === 'number' && Number.isFinite(v)) d = new Date(v < 1e12 ? v * 1000 : v);
  else if (typeof v === 'string' && v.trim() !== '') d = new Date(v.trim());
  else return undefined;
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** A match, or null when it has no url, no text or no usable time. The author is left out when unknown. */
export function matchItem(o: { url: unknown; author?: unknown; text: unknown; at: unknown }): SignalWatchItem | null {
  const url = str(o.url);
  const text = str(o.text);
  const at = isoAt(o.at);
  if (!url || !text || !at) return null;
  const out: SignalWatchItem = { url, text, at };
  const author = str(o.author);
  if (author) out.author = author;
  return out;
}

export interface RunSpec extends SignalWatchInput {
  limit: number;
  /** The cost limit of the watch, for a provider that takes none itself. */
  maxMicros?: number;
}

/**
 * The run id of a provider that keeps no runs: the watch itself. `idempotencyKey` (as a hash) makes
 * every watch its own run, so a second watch for the same words searches again instead of reading what
 * the first one stored.
 */
export function encodeRun(i: RunSpec, idempotencyKey: string): string {
  const x = createHash('sha256').update(idempotencyKey).digest('base64url').slice(0, 12);
  return Buffer.from(JSON.stringify({ k: i.keywords, s: i.sources, n: i.limit, ...(i.maxMicros !== undefined ? { m: i.maxMicros } : {}), x }), 'utf8').toString('base64url');
}

export function decodeRun(id: string): RunSpec {
  try {
    const o = JSON.parse(Buffer.from(id, 'base64url').toString('utf8')) as { k?: unknown; s?: unknown; n?: unknown; m?: unknown };
    const strs = (a: unknown): a is string[] => Array.isArray(a) && a.every((x) => typeof x === 'string');
    if (strs(o.k) && strs(o.s) && typeof o.n === 'number') return { keywords: o.k, sources: o.s, limit: o.n, ...(typeof o.m === 'number' ? { maxMicros: o.m } : {}) };
  } catch {
    /* fall through */
  }
  throw new ZtrError('not_found', 'unknown watch run id');
}

/** The cost limit a start carries (`maxCostUsd`), in micro-USD; undefined without one. */
export function startLimitMicros(o: unknown): number | undefined {
  const max = (o as { maxCostUsd?: unknown } | undefined)?.maxCostUsd;
  return typeof max === 'number' && Number.isFinite(max) && max > 0 ? Math.round(max * 1_000_000) : undefined;
}

/** What the provider store keeps of a watch between two polls. */
interface Progress {
  /** How many keywords were searched, and what that cost. */
  next: number;
  spentMicros: number;
  items: SignalWatchItem[];
}

export interface SearchPage {
  state: JobState;
  items: SignalWatchItem[];
  nextOffset: number;
  costMicros: number;
  cumulative?: boolean;
  providerRunId?: string;
  error?: { code: ErrorCode; message: string };
}

/**
 * One poll of a watch at a provider that answers one keyword per request. Every keyword is searched
 * (and paid) once: the results wait in the provider store, and later pages come from there for free.
 * A search that fails after others of the same poll succeeded ends the poll instead of throwing, so
 * what was paid for is kept. No search is made that could pass the cost limit of the watch. After the
 * last page only a mark stays in the store: the posts and their authors do not outlive the watch there.
 */
export async function searchWatch(
  ctx: ProviderCtx,
  externalId: string,
  run: RunSpec,
  { offset, limit }: { offset: number; limit: number },
  o: { priceMicros: number; search(keyword: string): Promise<{ items: SignalWatchItem[]; costMicros: number }> },
): Promise<SearchPage> {
  const key = `watch:${externalId}`;
  const raw = await ctx.store.get(key);
  const kept = (Array.isArray(raw) ? { items: raw } : (raw ?? {})) as Partial<Progress> & { ended?: boolean };
  if (kept.ended === true) return { state: 'succeeded', items: [], nextOffset: offset, ...callCost(0) };
  // A store written by an earlier version holds the items only: all its keywords were searched.
  const p: Progress = Array.isArray(kept.items)
    ? { next: kept.next ?? run.keywords.length, spentMicros: kept.spentMicros ?? 0, items: kept.items }
    : { next: 0, spentMicros: 0, items: [] };
  const seen = new Set(p.items.map((i) => i.url));
  let costMicros = 0;
  let searches = 0;
  let overLimit = false;
  let failed = false;
  while (p.next < run.keywords.length && p.items.length < run.limit) {
    if (run.maxMicros !== undefined && p.spentMicros + o.priceMicros > run.maxMicros) {
      overLimit = true;
      break;
    }
    let r: Awaited<ReturnType<typeof o.search>>;
    try {
      r = await o.search(run.keywords[p.next]!);
    } catch (err) {
      if (searches === 0 && offset >= p.items.length) throw err;
      failed = true;
      break;
    }
    p.next += 1;
    p.spentMicros += r.costMicros;
    searches += 1;
    costMicros += r.costMicros;
    for (const m of r.items) {
      if (seen.has(m.url) || p.items.length >= run.limit) continue;
      seen.add(m.url);
      p.items.push(m);
    }
  }
  const items = limit > 0 ? p.items.slice(offset, offset + limit) : [];
  const nextOffset = offset + items.length;
  const ended = !failed && nextOffset >= p.items.length;
  if (searches > 0 || ended) await ctx.store.set(key, ended ? { ended: true } : p);
  const out: SearchPage = { state: ended ? 'succeeded' : 'running', items, nextOffset, ...callCost(costMicros) };
  if (ended && overLimit) {
    const most = `$${(run.maxMicros! / 1_000_000).toFixed(2)}`;
    out.error = { code: 'quota_exhausted', message: `searched ${p.next} of ${run.keywords.length} keywords: another search could pass the cost limit of ${most}` };
  }
  return out;
}
