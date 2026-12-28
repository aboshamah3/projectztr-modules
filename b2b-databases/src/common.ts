// Shared helpers of the b2b-databases providers: settings, run ids, item mapping and the one
// provider factory every "page of people" backend uses.
import { randomUUID } from 'node:crypto';
import {
  COUNTRIES,
  DEPARTMENTS,
  ZtrError,
  jsonApi,
  normalizeCountry,
  type AsyncCapability,
  type JsonApi,
  type JsonApiAuth,
  type PeopleSearch,
  type PeopleSearchFilters,
  type PeopleSearchItem,
  type ProviderCtx,
  type ProviderImpl,
  type ProviderProbe,
  type RequestOptions,
} from '@ztr/sdk';
import { DEFAULT_COST_PER_RECORD_USD, fetchPrice, usedMicros } from './prices.js';

export const DEFAULT_MAX_RECORDS = 500;
/** The Apify preset used when none is chosen (`apify-presets.ts`, `DEFAULT_APIFY_PRESET`). */
export const DEFAULT_APIFY_PRESET_ID = 'leads-scraper';

export interface ToolSettings {
  maxRecordsPerRun: number;
  /**
   * What one record costs on the person's own plan; null (nothing set) counts with the vendor's price
   * (`prices.ts`). The earlier default, $0.05, was stored without anybody choosing it, and was wrong for
   * every vendor: it reads as nothing set.
   */
  estimatedCostPerRecordUsd: number | null;
  /**
   * The Apify preset id the Apify option runs (a slug; `apify.ts` refuses ids that are not presets).
   * Never a free Actor id. An install saved before presets keeps its `apifyActorId` in the stored
   * values, and `presetFor` in `apify.ts` still honours it when it names a preset's Actor.
   */
  apifyPreset: string;
}

export function parseSettings(values: unknown): ToolSettings {
  const v = (values && typeof values === 'object' ? values : {}) as Record<string, unknown>;
  const max = v.maxRecordsPerRun;
  const cost = v.estimatedCostPerRecordUsd;
  const preset = typeof v.apifyPreset === 'string' ? v.apifyPreset.trim() : undefined;
  return {
    maxRecordsPerRun: typeof max === 'number' && Number.isInteger(max) && max >= 1 ? Math.min(max, 5000) : DEFAULT_MAX_RECORDS,
    estimatedCostPerRecordUsd: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 && cost !== DEFAULT_COST_PER_RECORD_USD ? Math.min(cost, 10) : null,
    apifyPreset: preset && /^[a-z0-9][a-z0-9-]{0,63}$/.test(preset) ? preset : DEFAULT_APIFY_PRESET_ID,
  };
}

/** A paid probe that fetches at most `people` people, at the vendor's price; the basis is shown on the approval. */
export const paidProbe = (providerId: string, people: number, basis: string): ProviderProbe['cost'] => ({
  maxMicros: fetchPrice(providerId, people, parseSettings(undefined)).maxMicros,
  basis,
});

export const str = (v: unknown): string | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
};

export const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
};

export const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** `acme.com` for `https://www.acme.com/about`; undefined when it is not a usable host. */
export function domainOf(website: unknown): string | undefined {
  const s = str(website);
  if (!s) return undefined;
  try {
    const host = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`).hostname.toLowerCase().replace(/^www\./, '');
    return host.includes('.') ? host : undefined;
  } catch {
    return undefined;
  }
}

export const clean = (xs: string[] | undefined): string[] => (xs ?? []).map((x) => x.trim()).filter((x) => x !== '');

/**
 * Departments of the form in a vendor's own words (one may be several). One the vendor has no word for is
 * refused before any request: dropping it would widen a paid search. The vendor's own words, as an MCP
 * caller may send them, pass in the vendor's spelling.
 */
export function departmentWords(label: string, values: string[] | undefined, table: Record<string, string | readonly string[]>, also: readonly string[] = []): string[] {
  const own = new Map([...Object.values(table).flat(), ...also].map((w) => [w.toLowerCase(), w]));
  const out = clean(values).flatMap((v) => {
    const hit = table[v.toLowerCase().replace(/[\s-]+/g, '_')] ?? own.get(v.toLowerCase());
    if (!hit) throw new ZtrError('invalid_input', `${label} has no "${DEPARTMENTS.find((d) => d.value === v)?.label ?? v}" department: remove it, or put it in the job titles instead`);
    return hit;
  });
  return [...new Set(out)];
}

/** An industry name compared loosely: case, `&` versus `and`, punctuation and repeated spaces ignored. */
export const industryKey = (v: string): string =>
  v
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/ +/g, ' ');

// --- Countries -------------------------------------------------------------------------------

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
/** The everyday name where the standard English one is a form no vendor lists ("Macao SAR China"). */
const PLAIN_NAMES: Record<string, string> = {
  CD: 'Democratic Republic of the Congo',
  CG: 'Republic of the Congo',
  HK: 'Hong Kong',
  MM: 'Myanmar',
  MO: 'Macau',
  PS: 'Palestine',
  TR: 'Turkey',
  VC: 'Saint Vincent and the Grenadines',
};
/** `BA` → `Bosnia and Herzegovina`: for a vendor that takes country names. Undefined for no two-letter country code. */
export function plainCountryName(code: string): string | undefined {
  const c = code.trim().toUpperCase();
  if (!COUNTRIES.some((x) => x.value === c)) return undefined;
  return PLAIN_NAMES[c] ?? regionNames.of(c)?.replace(/ & /g, ' and ').replace(/^St\. /, 'Saint ').replace(/\u2019/g, "'");
}
const CODE_BY_PLAIN_NAME = new Map(COUNTRIES.map((c) => [plainCountryName(String(c.value))!.toLowerCase(), String(c.value)]));
/** The two-letter code of a country as vendors write it: a code, "UK" or a name. Undefined for anything else. */
export function countryCodeOf(v: string): string | undefined {
  const name = v.trim().toLowerCase().replace(/^the /, '');
  return normalizeCountry(v) ?? normalizeCountry(name) ?? CODE_BY_PLAIN_NAME.get(name) ?? CODE_BY_PLAIN_NAME.get(`the ${name}`);
}
/** A country as its two-letter code; an unknown one stays as the vendor sent it. */
const countryCode = (v: string): string => countryCodeOf(v) ?? (v.length === 2 ? v.toUpperCase() : v);

/** Builds an item, or null when it has no name. Optional fields are left out when empty. */
export function person(o: { name: unknown; title?: unknown; company?: unknown; domain?: unknown; website?: unknown; linkedinUrl?: unknown; country?: unknown }): PeopleSearchItem | null {
  const name = str(o.name);
  if (!name) return null;
  const out: PeopleSearchItem = { name };
  const title = str(o.title);
  const company = str(o.company);
  const domain = domainOf(o.domain ?? o.website);
  const linkedin = str(o.linkedinUrl);
  const country = str(o.country);
  if (title) out.title = title;
  if (company) out.company = company;
  if (domain) out.domain = domain;
  if (linkedin) out.linkedinUrl = /^https?:\/\//i.test(linkedin) ? linkedin : `https://${linkedin}`;
  if (country) out.country = countryCode(country);
  return out;
}

/**
 * Search parameters travel inside the run id (it carries no secret), so `status` is stateless. The
 * random `run` keeps two searches with the same filters apart: each has its own place in the store.
 */
export function encodeRun(f: PeopleSearchFilters): string {
  return Buffer.from(JSON.stringify({ ...f, run: randomUUID() }), 'utf8').toString('base64url');
}

/** Where a run keeps the vendor's mark of its next page: under the end of its id, which is its own. */
export const placeKey = (kind: string, runId: string, offset: number): string => `${kind}:${runId.slice(-60)}:${offset}`;

export function decodeRun(id: string): PeopleSearchFilters & { limit: number } {
  try {
    const { run: _run, ...o } = JSON.parse(Buffer.from(id, 'base64url').toString('utf8')) as PeopleSearchFilters & { run?: string };
    if (typeof o.limit === 'number') return { ...o, limit: o.limit };
  } catch {
    /* fall through */
  }
  throw new ZtrError('not_found', 'unknown search run id');
}

export interface Page {
  items: PeopleSearchItem[];
  /** Raw records the vendor returned, before items without a name are dropped. */
  returned: number;
  /** The credits the vendor says this page took (its real cost); left out when it does not say. */
  credits?: number;
  /** Vendor's own signal that nothing follows. */
  last?: boolean;
}

/** One vendor: how to check the key, count an audience and fetch one page. */
export interface Backend {
  id: string;
  label: string;
  base: string;
  auth: JsonApiAuth;
  /** Whether `count` is the vendor's real total (false: an upper bound). */
  exactCount: boolean;
  timeoutMs?: number;
  /** What this vendor's refusals mean, where it differs from the usual HTTP status. */
  refusals?: Refusals;
  check(api: Api): Promise<unknown>;
  /** `records`: people the count is charged for; `credits`: what the vendor says it took. */
  count(api: Api, f: PeopleSearchFilters): Promise<{ count: number; records: number; credits?: number }>;
  /**
   * The smallest real search (not just the key check). `cost` is its class: 'free' or the most it
   * can bill. `run` answers how many records the vendor billed (0 when none) and throws on a
   * response that is not a search answer.
   */
  probe?: { cost: ProviderProbe['cost']; run(api: Api, ctx: ProviderCtx): Promise<number> };
  page(api: Api, f: PeopleSearchFilters & { limit: number }, o: { offset: number; limit: number; ctx: ProviderCtx; runId: string }): Promise<Page>;
}

export const unexpected = (label: string): ZtrError => new ZtrError('unavailable', `${label} returned an unexpected response`);

/** The JSON calls of one vendor; `header` reads a header of its last answer (null when it had none). */
export interface Api extends Pick<JsonApi, 'get' | 'post'> {
  header(name: string): string | null;
}

export interface Refusals {
  /** What to do when the account has no credit left. */
  noCredit?: string;
  /** What the account has none of ("credit" unless the vendor calls it otherwise). */
  unit?: string;
  /** What a 403 means when the key is right. */
  noAccess?: string;
  /** Statuses this vendor uses in its own way, by the status that usually says it (Hunter: 429 is 402). */
  statuses?: Readonly<Record<number, number>>;
}

/** `details.reason` of an empty vendor account: a matter of that account, not of a spend limit here. */
export const PROVIDER_CREDIT = 'provider_credit';

/** An empty vendor account, in words for the card: what is wrong and what to do next. */
export const noCreditError = (label: string, o: { status?: number; noCredit?: string; unit?: string } = {}): ZtrError =>
  new ZtrError(
    'quota_exhausted',
    `the ${label} account has no ${o.unit ?? 'credit'} left${o.status !== undefined ? ` (HTTP ${o.status})` : ''}: ${o.noCredit ?? `add credits or choose a larger plan at ${label}`}`,
    { ...(o.status !== undefined ? { status: o.status } : {}), reason: PROVIDER_CREDIT },
  );
/** A key the vendor does not know. */
export const wrongKeyError = (label: string, status: number): ZtrError =>
  new ZtrError('invalid_credentials', `${label} did not accept the API key (HTTP ${status}): enter a working key for ${label}`, { status });

/**
 * A vendor's refusal in words for the card, never the key or the vendor's own text. Any other error stays
 * as it is. `sent` is the status the vendor really answered, where it means something else than usual.
 */
export function plainRefusal(err: unknown, label: string, r: Refusals = {}, sent?: number): unknown {
  const details = err instanceof ZtrError ? rec(err.details) : {};
  if (typeof details.status !== 'number') return err;
  const status = sent ?? details.status;
  const shown = { ...details, status };
  switch (details.status) {
    case 429:
      return new ZtrError('throttled', `${label} is getting too many requests (HTTP ${status}): wait a few minutes and try again`, shown);
    case 402:
      return noCreditError(label, { ...r, status });
    case 403:
      if (r.noAccess) return new ZtrError('invalid_credentials', `${label} knows this key, but it may not search (HTTP 403): ${r.noAccess}`, shown);
      return wrongKeyError(label, status);
    case 401:
      return wrongKeyError(label, status);
    default:
      return err;
  }
}

export function api(ctx: ProviderCtx, b: Pick<Backend, 'base' | 'auth' | 'label' | 'timeoutMs' | 'refusals'>): Api {
  let last: { headers: Headers; status: number } | null = null;
  const usual = b.refusals?.statuses ?? {};
  const seen = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const res = await ctx.fetch(input, init);
    last = { headers: res.headers, status: res.status };
    const means = usual[res.status];
    return means === undefined ? res : new Response(null, { status: means, headers: res.headers });
  }) as typeof fetch;
  const json = jsonApi({ ...ctx, fetch: seen }, { base: b.base, auth: b.auth, label: b.label, ...(b.timeoutMs !== undefined ? { timeoutMs: b.timeoutMs } : {}) });
  const say = (err: unknown): never => {
    throw plainRefusal(err, b.label, b.refusals, last?.status);
  };
  return {
    get: <T = unknown>(path: string, r?: RequestOptions) => json.get<T>(path, r).catch(say),
    post: <T = unknown>(path: string, body?: unknown, r?: RequestOptions) => json.post<T>(path, body, r).catch(say),
    header: (name) => last?.headers.get(name) ?? null,
  };
}

/**
 * The cost fields of an answer. Core books a priced call that reports no cost at its full price, so a
 * call that really cost nothing says so as a run whose total is 0.
 */
const costOf = (costMicros: number): { costMicros: number; cumulative: boolean; providerRunId?: string } =>
  costMicros > 0 ? { costMicros, cumulative: false } : { costMicros: 0, cumulative: true, providerRunId: `free:${randomUUID()}` };

/** A person without a country, found in a search of exactly one country, is in that country. */
function withCountry(items: PeopleSearchItem[], f: PeopleSearchFilters): PeopleSearchItem[] {
  const only = f.countries?.length === 1 ? countryCode(f.countries[0]!) : undefined;
  return only === undefined ? items : items.map((i) => (i.country ? i : { ...i, country: only }));
}

/**
 * The people.search@1 capability of a synchronous vendor API; every call goes through `ctx.fetch`. A
 * `status` answers with what that one page cost (`cumulative: false`): the real cost where the vendor
 * says it, else its price for the people returned.
 */
export function searchCapability(b: Backend): PeopleSearch {
  const client = (ctx: ProviderCtx) => api(ctx, b);
  return {
    async count(ctx, f) {
      const { count, records, credits } = await b.count(client(ctx), f);
      const costMicros = usedMicros(b.id, records, credits, parseSettings(ctx.settings));
      await ctx.usage({ costMicros, units: records, unit: 'records' });
      return { count, ...costOf(costMicros) };
    },
    async start(ctx, i) {
      if (!(await ctx.secret()) && b.auth.type !== 'none') throw new ZtrError('needs_key', `the ${b.label} API key is not set`);
      return { externalId: encodeRun(i) };
    },
    async status(ctx, externalId, { offset, limit }) {
      const run = decodeRun(externalId);
      const want = Math.max(0, Math.min(limit, run.limit - offset));
      if (want === 0) return { state: 'succeeded', items: [], nextOffset: offset, ...costOf(0) };
      const page = await b.page(client(ctx), run, { offset, limit: want, ctx, runId: externalId });
      const costMicros = usedMicros(b.id, page.returned, page.credits, parseSettings(ctx.settings));
      await ctx.usage({ costMicros, units: page.returned, unit: 'records' });
      const nextOffset = offset + page.returned;
      const done = page.last === true || page.returned < want || nextOffset >= run.limit;
      return { state: done ? 'succeeded' : 'running', items: withCountry(page.items, run), nextOffset, ...costOf(costMicros) };
    },
    async cancel() {
      /* nothing runs at the vendor between calls */
    },
  };
}

/** The probe of a backend: the key must be set, then one smallest search; billed records go to the usage ledger. */
export function backendProbe(b: Backend): ProviderProbe | undefined {
  const probe = b.probe;
  if (!probe) return undefined;
  return {
    cost: probe.cost,
    async run(ctx) {
      if (b.auth.type !== 'none' && !(await ctx.secret())) return { ok: false, message: `the ${b.label} API key is not set` };
      try {
        const records = await probe.run(api(ctx, b), ctx);
        if (records > 0) await ctx.usage({ costMicros: usedMicros(b.id, records, undefined, parseSettings(undefined)), units: records, unit: 'records' });
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
  };
}

export function makeProvider(b: Backend): ProviderImpl {
  const probe = backendProbe(b);
  return {
    ...(probe ? { probe } : {}),
    async check(ctx) {
      if (b.auth.type !== 'none' && !(await ctx.secret())) return { ok: false, message: `the ${b.label} API key is not set` };
      try {
        await b.check(api(ctx, b));
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'people.search@1': searchCapability(b) },
  };
}

export type { AsyncCapability };
