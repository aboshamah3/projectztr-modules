// Shared types and the provider factory of the enrichment tool. Every provider is an `api`
// provider built on `jsonApi` (so every call goes through `ctx.fetch`, egress-checked), says a
// vendor's refusal in plain words and reports what each lookup really cost with `ctx.usage`.
import { createHash, randomUUID } from 'node:crypto';
import {
  ZtrError,
  jsonApi,
  type JsonApi,
  type JsonApiAuth,
  type PersonEnrichInput,
  type PersonEnrichResult,
  type ProviderCtx,
  type ProviderImpl,
  type RequestOptions,
} from '@ztr/sdk';
import { creditsMicros } from './prices.js';

/** Email status as recorded in provenance and the cache. A catch-all domain is `unknown`, never `valid`. */
export type EmailStatus = 'valid' | 'invalid' | 'risky' | 'unknown';

/** What a provider found for one person; `null` from `find` means no match. */
export interface Found {
  email?: string;
  title?: string;
  phone?: string;
  /** 0..1. */
  confidence: number;
  emailStatus: EmailStatus;
  /** The provider says the domain accepts every address: the email is `unknown`, never `valid`. */
  catchAll?: boolean;
  /** The credits this answer took. */
  credits: number;
}

/**
 * `person.enrich@1` result plus the tool's own status fields. The extra fields pass through
 * the core capability router unchanged; the waterfall reads them back with `EnrichResultShape`.
 */
export interface EnrichResult extends PersonEnrichResult {
  emailStatus?: EmailStatus;
  catchAll?: boolean;
  provider?: string;
  /** Set with `providerRunId` when the lookup cost nothing (see `costOf`). */
  cumulative?: boolean;
  providerRunId?: string;
}

/** The JSON calls of one vendor; `header` reads a header of its last answer (null when it had none). */
export interface Api extends Pick<JsonApi, 'get' | 'post'> {
  header(name: string): string | null;
}

/** What a vendor's refusals mean, where the usual HTTP status does not say it. */
export interface Refusals {
  /** What to do when the account has no credit left. */
  noCredit?: string;
  /** Statuses this vendor uses in its own way, by the status that usually says it (Hunter: 429 is 402). */
  statuses?: Readonly<Record<number, number>>;
  /** Reads a refusal with its body: throws the error it stands for, answers in its place, or null for the usual reading. */
  read?(status: number, body: Record<string, unknown>): Response | null;
}

export interface ProviderSpec {
  id: string;
  label: string;
  base: string;
  auth: JsonApiAuth;
  refusals?: Refusals;
  /** A free authenticated call that proves the key works. */
  check(api: Api): Promise<unknown>;
  /** One lookup; `null` = no match (also for inputs this vendor cannot search with). */
  find(api: Api, i: PersonEnrichInput, ctx: ProviderCtx): Promise<Found | null>;
}

export const unexpected = (label: string): ZtrError => new ZtrError('unavailable', `${label} returned an unexpected response`, { ended: true });

export const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export const fullName = (i: PersonEnrichInput): string | undefined =>
  i.firstName && i.lastName ? `${i.firstName} ${i.lastName}` : undefined;

/** Name and company: what most vendors search with. */
export const byName = (i: PersonEnrichInput): i is PersonEnrichInput & { firstName: string; lastName: string; domain: string } =>
  Boolean(i.firstName && i.lastName && i.domain);

// --- Refusals --------------------------------------------------------------------------------

/** `details.reason` of an empty vendor account: a matter of that account, not of a spend limit here. */
export const PROVIDER_CREDIT = 'provider_credit';

/** The account cannot pay for the call: what is wrong and what to do next. */
export const accountError = (message: string, status?: number): ZtrError =>
  new ZtrError('quota_exhausted', message, { ...(status !== undefined ? { status } : {}), reason: PROVIDER_CREDIT });

export const noCreditError = (label: string, status?: number, todo = `add credits or choose a larger plan at ${label}`): ZtrError =>
  accountError(`the ${label} account has no credit left${status !== undefined ? ` (HTTP ${status})` : ''}: ${todo}`, status);

export const wrongKeyError = (label: string, status: number): ZtrError =>
  new ZtrError('invalid_credentials', `${label} did not accept the API key (HTTP ${status}): enter a working key for ${label}`, { status });

/** An error of the shared client in words for the card, never the key or the vendor's own text. `sent` is the status the vendor answered. */
function plainRefusal(err: unknown, spec: Pick<ProviderSpec, 'label' | 'refusals'>, sent: number | undefined): unknown {
  const details = err instanceof ZtrError ? rec(err.details) : {};
  if (typeof details.status !== 'number') return err;
  const status = sent ?? details.status;
  switch (details.status) {
    case 401:
    case 403:
      return wrongKeyError(spec.label, status);
    case 402:
      return noCreditError(spec.label, status, spec.refusals?.noCredit);
    case 429:
      return new ZtrError('throttled', `${spec.label} is getting too many requests (HTTP ${status}): wait a few minutes and try again`, { ...details, status });
    default:
      return err;
  }
}

/** The vendor's API for one call of the provider. */
export function vendorApi(ctx: ProviderCtx, spec: Pick<ProviderSpec, 'base' | 'auth' | 'label' | 'refusals'>): Api {
  let last: { headers: Headers; status: number } | undefined;
  const seen = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const res = await ctx.fetch(input, init);
    last = { headers: res.headers, status: res.status };
    if (res.status < 400) return res;
    if (spec.refusals?.read) {
      const text = await res.text().catch(() => '');
      let body: Record<string, unknown> = {};
      try {
        body = rec(JSON.parse(text));
      } catch {
        /* not JSON: the usual reading below */
      }
      const own = spec.refusals.read(res.status, body);
      if (own) return own;
    }
    return new Response(null, { status: spec.refusals?.statuses?.[res.status] ?? res.status, headers: res.headers });
  }) as typeof fetch;
  const json = jsonApi({ ...ctx, fetch: seen }, { base: spec.base, auth: spec.auth, label: spec.label });
  const say = (err: unknown): never => {
    throw plainRefusal(err, spec, last?.status);
  };
  return {
    get: <T = unknown>(path: string, r?: RequestOptions) => json.get<T>(path, r).catch(say),
    post: <T = unknown>(path: string, body?: unknown, r?: RequestOptions) => json.post<T>(path, body, r).catch(say),
    header: (name) => last?.headers.get(name) ?? null,
  };
}

/** The credits the last answer took, from the vendor's header; undefined when it has none. */
export function headerCredits(api: Api, name: string): number | undefined {
  const v = api.header(name);
  const n = v === null || v.trim() === '' ? NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

// --- Searches that run at the vendor -----------------------------------------------------------

/**
 * How long a call waits for a search that runs at the vendor. The caller's database transaction is open
 * meanwhile and is ended after 60 idle seconds, so the wait and its last request stay well below that.
 */
export interface Polling {
  intervalMs: number;
  totalMs: number;
}
/** The longest one request of such a search may take. */
export const POLL_REQUEST: RequestOptions = { timeoutMs: 10_000 };
/** How long an unfinished search is kept for the next try. */
const KEEP_MS = 24 * 60 * 60 * 1000;

const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());

/** A fingerprint of the lookup input: no name is stored in clear. */
export function lookupKey(i: PersonEnrichInput): string {
  const norm = (s?: string) => (s ?? '').trim().toLowerCase();
  return createHash('sha256')
    .update(JSON.stringify([norm(i.firstName), norm(i.lastName), norm(i.domain), norm(i.linkedinUrl)]))
    .digest('hex');
}

/** A failure that ends the search, unlike a moment in which it cannot be read. */
const stopped = (err: unknown): boolean => {
  const e = err as { code?: unknown; details?: { ended?: unknown } | null } | null;
  return e?.details?.ended === true || (e?.code !== 'throttled' && e?.code !== 'unavailable');
};

/** The vendor ended a search without a result; the next try starts a new one. */
export const endedError = (label: string): ZtrError => new ZtrError('unavailable', `${label} stopped this search: try again`, { ended: true });

/**
 * Starts a search at the vendor and reads it until it is done. One that takes too long is kept (its id,
 * under the fingerprint of the person), so that the next try reads it instead of starting and paying for
 * another: `resumed` says so, and its cost was counted in full by the try that started it.
 */
export async function startAndRead<T>(o: {
  id: string;
  label: string;
  ctx: ProviderCtx;
  input: PersonEnrichInput;
  polling: Polling;
  start(): Promise<string>;
  /** `null`: still running. */
  read(searchId: string): Promise<{ done: T } | null>;
}): Promise<{ value: T; resumed: boolean }> {
  const key = `pending:${o.id}:${lookupKey(o.input)}`;
  const kept = rec(await o.ctx.store.get(key));
  const resumed = typeof kept.id === 'string' && typeof kept.at === 'number' && Date.now() - kept.at < KEEP_MS;
  const until = Date.now() + o.polling.totalMs;
  const later = async (): Promise<never> => {
    if (!resumed) await o.ctx.store.set(key, { id: searchId, at: Date.now() });
    throw new ZtrError('unavailable', `${o.label} is still looking for this person: try again in a few minutes`, { pending: true, resumed });
  };
  const searchId = resumed ? (kept.id as string) : await o.start();
  if (!resumed) await sleep(o.polling.intervalMs);
  for (;;) {
    let r: { done: T } | null;
    try {
      r = await o.read(searchId);
    } catch (err) {
      // The vendor no longer knows the kept search: start again.
      if (resumed && (err as { code?: unknown } | null)?.code === 'not_found') {
        await o.ctx.store.delete(key);
        return startAndRead(o);
      }
      // Refused or unreachable for a moment: the search runs on at the vendor.
      if (!stopped(err)) return later();
      if (resumed) await o.ctx.store.delete(key);
      throw err;
    }
    if (r) {
      if (resumed) await o.ctx.store.delete(key);
      return { value: r.done, resumed };
    }
    if (Date.now() + o.polling.intervalMs > until) return later();
    await sleep(o.polling.intervalMs);
  }
}

// --- The provider ------------------------------------------------------------------------------

/** Builds the `ProviderImpl` (check + `person.enrich@1`) for one vendor. */
export function makeProvider(spec: ProviderSpec): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: `the ${spec.label} API key is not set` };
      try {
        await spec.check(vendorApi(ctx, spec));
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: {
      'person.enrich@1': (ctx, i) => enrichWith(spec, ctx, i),
    },
  };
}

/**
 * The cost fields of an answer. Core books a priced call that reports no cost at its full price, so a
 * lookup that really cost nothing says so as a run whose total is 0.
 */
export const costOf = (costMicros: number): { costMicros: number; cumulative?: boolean; providerRunId?: string } =>
  costMicros > 0 ? { costMicros } : { costMicros: 0, cumulative: true, providerRunId: `free:${randomUUID()}` };

/** Runs one lookup and maps it to `person.enrich@1`; usage is reported only for a parsed answer. */
export async function enrichWith(spec: ProviderSpec, ctx: ProviderCtx, i: PersonEnrichInput): Promise<EnrichResult> {
  let found: Found | null;
  try {
    found = await spec.find(vendorApi(ctx, spec), i, ctx);
  } catch (err) {
    // 404 is how several vendors say "no match".
    if ((err as { code?: unknown }).code === 'not_found') found = null;
    else throw err;
  }
  const costMicros = found ? creditsMicros(spec.id, found.credits) : 0;
  await ctx.usage({ costMicros, units: 1, unit: 'lookup' });
  if (!found) return { confidence: 0, ...costOf(0), verified: false, provider: spec.id };
  const emailStatus: EmailStatus = found.catchAll ? 'unknown' : found.emailStatus;
  return {
    ...(found.email ? { email: found.email.toLowerCase() } : {}),
    ...(found.title ? { title: found.title } : {}),
    ...(found.phone ? { phone: found.phone } : {}),
    confidence: Math.max(0, Math.min(1, found.confidence)),
    ...costOf(costMicros),
    verified: Boolean(found.email) && emailStatus === 'valid',
    emailStatus,
    ...(found.catchAll ? { catchAll: true } : {}),
    provider: spec.id,
  };
}
