// Shared helpers: settings, item mapping and the guards that keep this tool to logged-out data.
import { ZtrError, jsonApi, type JsonApi, type JsonApiOptions, type PeopleSearchFilters, type PeopleSearchItem, type ProviderCtx, type RequestOptions } from '@ztr/sdk';

export const DEFAULT_MAX_RECORDS = 100;
export const DEFAULT_APIFY_ACTOR = 'harvestapi/linkedin-profile-search';
/** Default cost cap of one post-engagers search, in USD (setting `maxCostUsdPerRun`). */
export const DEFAULT_MAX_COST_USD = 5;
/** Highest cost cap a search may have (the manifest's `limits.default.maxCostUsdPerRun`). */
export const MAX_COST_USD = 25;

export interface ToolSettings {
  maxRecordsPerRun: number;
  apifyActorId: string;
  brightDataDatasetId: string | null;
  /** The most one post-engagers search may cost, in USD. */
  maxCostUsdPerRun: number;
}

export function parseSettings(values: unknown): ToolSettings {
  const v = (values && typeof values === 'object' ? values : {}) as Record<string, unknown>;
  const max = v.maxRecordsPerRun;
  const actor = v.apifyActorId;
  const dataset = v.brightDataDatasetId;
  const cap = v.maxCostUsdPerRun;
  return {
    maxRecordsPerRun: typeof max === 'number' && Number.isInteger(max) && max >= 1 ? Math.min(max, 1000) : DEFAULT_MAX_RECORDS,
    apifyActorId: typeof actor === 'string' && /^[\w.~-]+[/~][\w.~-]+$/.test(actor) ? actor : DEFAULT_APIFY_ACTOR,
    brightDataDatasetId: typeof dataset === 'string' && /^[\w-]{3,80}$/.test(dataset) ? dataset : null,
    maxCostUsdPerRun: typeof cap === 'number' && Number.isFinite(cap) && cap > 0 ? Math.min(cap, MAX_COST_USD) : DEFAULT_MAX_COST_USD,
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

/**
 * A vendor's refusal in words for the card: what is wrong and what to do next, never the key. Any
 * other error stays as it is. `details.reason` tells an empty vendor account from a spend limit here.
 */
export function plainRefusal(err: unknown, vendor: string, noCredit: string): unknown {
  const details = err instanceof ZtrError ? ((err.details ?? {}) as { status?: unknown }) : {};
  const { status } = details;
  if (status === 401 || status === 403) return new ZtrError('invalid_credentials', `${vendor} did not accept the API key (HTTP ${status}): enter a working key for ${vendor}`, details);
  if (status === 402) return new ZtrError('quota_exhausted', `the ${vendor} account has no credit left (HTTP 402): ${noCredit}`, { ...details, reason: 'provider_credit' });
  if (status === 429) return new ZtrError('throttled', `${vendor} is getting too many requests (HTTP 429): wait a few minutes and try again`, details);
  return err;
}

/** `jsonApi` whose refusals are said by `plainRefusal`. */
export function plainApi(ctx: ProviderCtx, o: JsonApiOptions & { label: string }, noCredit: string): Pick<JsonApi, 'get' | 'post'> {
  const api = jsonApi(ctx, o);
  const say = (err: unknown): never => {
    throw plainRefusal(err, o.label, noCredit);
  };
  return {
    get: <T = unknown>(path: string, r?: RequestOptions) => api.get<T>(path, r).catch(say),
    post: <T = unknown>(path: string, body?: unknown, r?: RequestOptions) => api.post<T>(path, body, r).catch(say),
  };
}

/** Filters neither profile search can apply: refused before anything is paid, never dropped silently. */
const UNSUPPORTED = [
  ['companyDomains', 'company website'],
  ['industries', 'industry'],
  ['seniorities', 'seniority'],
  ['departments', 'department'],
  ['employeeRanges', 'company size'],
] as const;

/** Trims the filters a profile search takes (job titles, countries, words) and refuses the rest. */
export function profileFilters(vendor: string, f: PeopleSearchFilters): { titles: string[]; countries: string[]; keywords: string | undefined } {
  const clean = (xs: string[] | undefined) => (xs ?? []).map((x) => x.trim()).filter((x) => x !== '');
  for (const [field, words] of UNSUPPORTED) {
    if (clean(f[field]).length > 0) throw new ZtrError('invalid_input', `the LinkedIn search of ${vendor} cannot search by ${words}: remove it, or put it in the search words`);
  }
  const out = { titles: clean(f.titles), countries: clean(f.countries).map((c) => c.toUpperCase()), keywords: str(f.keywords) };
  if (out.titles.length === 0 && out.countries.length === 0 && out.keywords === undefined) {
    throw new ZtrError('invalid_input', `the LinkedIn search of ${vendor} needs a job title, a country or search words`);
  }
  return out;
}

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });

/** `GB` to `United Kingdom`: LinkedIn finds a place by its name. */
export function countryName(code: string): string {
  const name = COUNTRY_CODE.test(code) ? regionNames.of(code) : undefined;
  if (!name || name === code) throw new ZtrError('invalid_input', `"${code}" is not a two-letter country code`);
  return name.replace(/ & /g, ' and ');
}

const COUNTRY_CODE = /^[A-Za-z]{2}$/;

/** Builds an item, or null when it has no name or no LinkedIn profile URL (the only identity this tool returns). */
export function person(o: { name: unknown; title?: unknown; company?: unknown; linkedinUrl?: unknown; country?: unknown }): PeopleSearchItem | null {
  const name = str(o.name);
  const linkedin = str(o.linkedinUrl);
  if (!name || !linkedin) return null;
  const out: PeopleSearchItem = { name, linkedinUrl: /^https?:\/\//i.test(linkedin) ? linkedin : `https://${linkedin}` };
  const title = str(o.title);
  const company = str(o.company);
  const country = str(o.country);
  if (title) out.title = title;
  if (company) out.company = company;
  if (country && COUNTRY_CODE.test(country)) out.country = country.toUpperCase();
  return out;
}

/** Keys that would carry a LinkedIn login. No input this tool builds may contain one. */
export const SESSION_KEY = /cookie|session|li_at|password|token|credential|login/i;
