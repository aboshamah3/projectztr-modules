// Shared helpers: prices, sources and signal kinds, settings, item normalisation, the encoded run id of
// the synchronous providers with the walk through their keywords, and the intent score input (a signal
// older than 90 days no longer counts).
import { createHash, randomUUID } from 'node:crypto';
import { ZtrError, type ProviderCtx, type SignalWatch, type SignalWatchInput, type SignalWatchItem } from '@ztr/sdk';

// ---- prices: the same figures as `pricing` in tool.json (keep them equal) ----

/** What each connection is paid with (`pricing.billing`). */
export const BILLING: Record<string, 'money' | 'credits'> = { apify: 'money', exa: 'money', builtwith: 'credits' };
/** Apify: what core reserves when a run starts, and the limit of a run that names none. */
export const START_PRICE_USD = 5;
/** BuiltWith: one API credit for a request; 2,000 credits are $99. */
export const BUILTWITH_REQUEST_MICROS = 49_500;
/**
 * The most one status call costs. Exa: a search for each keyword, at worst 9 keywords with 23 results
 * each, $0.387. BuiltWith: a request for each of 20 keywords, $0.99. Apify polls are free.
 */
export const PAGE_PRICE_MICROS: Record<string, number> = { exa: 400_000, builtwith: 1_000_000 };
/** Most keywords of one watch: the declared price of a poll covers this many searches. */
export const MAX_KEYWORDS = 20;

/**
 * What this one call cost. A cost of 0 gets a run id of its own, because core books the full declared
 * price for a priced call that names no cost.
 */
export const callCost = (micros: number): { costMicros: number; cumulative?: boolean; providerRunId?: string } =>
  micros > 0 ? { costMicros: micros } : { costMicros: 0, cumulative: true, providerRunId: `free:${randomUUID()}` };

/** The vendor's account cannot pay for this: said in plain words, and never mixed up with a spend limit here. */
export const noCredit = (message: string, status?: number): ZtrError => new ZtrError('quota_exhausted', message, { ...(status !== undefined ? { status } : {}), reason: 'provider_credit' });
export const httpStatusOf = (err: unknown): unknown => (err instanceof ZtrError ? (err.details as { status?: unknown } | undefined)?.status : undefined);

export const SOURCES = ['hiring', 'technology', 'news'] as const;
export type Source = (typeof SOURCES)[number];

/** What each source means to the intent score: the signal kind and its starting weight (1-100). */
export const SOURCE_KIND: Record<Source, { kind: string; weight: number }> = {
  hiring: { kind: 'hiring', weight: 30 },
  technology: { kind: 'technology_change', weight: 20 },
  news: { kind: 'news', weight: 15 },
};

/** A signal older than this many days stops counting toward the intent score. */
export const SIGNAL_WINDOW_DAYS = 90;
export const DAY_MS = 86_400_000;

export const DEFAULT_MAX_COST_USD = 5;
export const DEFAULT_HIRING_ACTOR = 'misceres/indeed-scraper';
export const DEFAULT_TECHNOLOGY_ACTOR = 'canadesk/builtwith';
export const MAX_ITEMS = 200;

export interface ToolSettings {
  maxCostUsdPerRun: number;
  hiringActorId: string;
  technologyActorId: string;
}

const ACTOR = /^[\w.~-]+[/~][\w.~-]+$/;

export function parseSettings(values: unknown): ToolSettings {
  const v = (values && typeof values === 'object' ? values : {}) as Record<string, unknown>;
  const cost = v.maxCostUsdPerRun;
  const hiring = v.hiringActorId;
  const tech = v.technologyActorId;
  return {
    maxCostUsdPerRun: typeof cost === 'number' && Number.isFinite(cost) && cost > 0 ? Math.min(cost, 100) : DEFAULT_MAX_COST_USD,
    hiringActorId: typeof hiring === 'string' && ACTOR.test(hiring) ? hiring : DEFAULT_HIRING_ACTOR,
    technologyActorId: typeof tech === 'string' && ACTOR.test(tech) ? tech : DEFAULT_TECHNOLOGY_ACTOR,
  };
}

export const str = (v: unknown): string | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
};
export const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Throws `needs_key` (naming the provider) when no key is stored; callers never fall back to another provider. */
export async function requireKey(ctx: ProviderCtx, provider: string): Promise<string> {
  const key = await ctx.secret();
  if (!key) throw new ZtrError('needs_key', `the ${provider} API key is not set`, { provider });
  return key;
}

/** The one source a run watches, checked against what the provider supports. */
export function oneSource(sources: string[], supported: readonly Source[], provider: string): Source {
  const [first, ...rest] = sources;
  if (first === undefined || rest.length > 0) throw new ZtrError('invalid_input', 'a watch covers exactly one source');
  if (!(supported as readonly string[]).includes(first)) {
    throw new ZtrError('invalid_input', `${provider} cannot watch "${first}" (supported: ${supported.join(', ')})`);
  }
  return first as Source;
}

/** ISO 8601 from an ISO string, epoch seconds or epoch milliseconds; undefined when it is none of them. */
export function isoAt(v: unknown): string | undefined {
  let d: Date;
  if (typeof v === 'number' && Number.isFinite(v)) d = new Date(v < 1e12 ? v * 1000 : v);
  else if (typeof v === 'string' && v.trim() !== '') d = new Date(v.trim());
  else return undefined;
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** A signal item, or null when it has no url, no text or no usable time. The author is left out when unknown. */
export function signalItem(o: { url: unknown; author?: unknown; text: unknown; at: unknown }): SignalWatchItem | null {
  const url = str(o.url);
  const text = str(o.text);
  const at = isoAt(o.at);
  if (!url || !text || !at) return null;
  const out: SignalWatchItem = { url, text: text.slice(0, 2000), at };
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
    /* falls through */
  }
  throw new ZtrError('not_found', 'unknown run id');
}

/** The cost limit a start carries (`maxCostUsd`), in micro-USD; undefined without one. */
export function startLimitMicros(o: unknown): number | undefined {
  const max = (o as { maxCostUsd?: unknown } | undefined)?.maxCostUsd;
  return typeof max === 'number' && Number.isFinite(max) && max > 0 ? Math.round(max * 1_000_000) : undefined;
}

const dollars = (micros: number): string => `$${(micros / 1_000_000).toFixed(2)}`;

/** Refuses a watch whose cost limit is below the price of a single search: it could never search. */
export function checkSearchLimit(provider: string, priceMicros: number, maxMicros: number | undefined): void {
  if (maxMicros === undefined || priceMicros <= maxMicros) return;
  throw new ZtrError(
    'invalid_input',
    `one ${provider} search of this watch can cost ${dollars(priceMicros)}, more than the cost limit of ${dollars(maxMicros)}: set maxCostUsd to ${Math.ceil(priceMicros / 10_000) / 100} or more`,
    { fields: ['maxCostUsd'] },
  );
}

/** What the provider store keeps of a watch between two polls. */
interface Progress {
  /** How many keywords were searched, and what that cost. */
  next: number;
  spentMicros: number;
  items: SignalWatchItem[];
}

export type SearchPage = Awaited<ReturnType<SignalWatch['status']>>;

/**
 * One poll of a watch at a provider that answers one keyword per request. Every keyword is searched
 * (and paid) once: the results wait in the provider store, and later pages come from there for free.
 * A search that fails after others of the same poll succeeded ends the poll instead of throwing, so
 * what was paid for is kept. No search is made that could pass the cost limit of the watch. After the
 * last page only a mark stays in the store: the results and their authors do not outlive the watch there.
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
    out.error = { code: 'quota_exhausted', message: `searched ${p.next} of ${run.keywords.length} keywords: another search could pass the cost limit of ${dollars(run.maxMicros!)}` };
  }
  return out;
}

export interface SignalLite {
  kind: string;
  weight: number;
  observedAt: Date;
}

/** Whether a signal observed at `observedAt` still counts at `now` (inside the 90-day window, not in the future). */
export function isFresh(observedAt: Date, now: Date): boolean {
  const age = now.getTime() - observedAt.getTime();
  return age <= SIGNAL_WINDOW_DAYS * DAY_MS;
}

/**
 * The intent score input of one person: each fresh signal's weight halves every `halfLifeDays`
 * (default 30, the scoring tool's default), summed and capped at 100. A signal older than
 * SIGNAL_WINDOW_DAYS counts for nothing, however heavy it was.
 */
export function intentFromSignals(signals: SignalLite[], now: Date, halfLifeDays = 30): { score: number; counted: number; expired: number } {
  let total = 0;
  let counted = 0;
  for (const s of signals) {
    if (!isFresh(s.observedAt, now)) continue;
    const ageDays = Math.max(0, (now.getTime() - s.observedAt.getTime()) / DAY_MS);
    total += s.weight * Math.pow(0.5, ageDays / Math.max(1, halfLifeDays));
    counted++;
  }
  return { score: Math.min(100, Math.round(total)), counted, expired: signals.length - counted };
}
