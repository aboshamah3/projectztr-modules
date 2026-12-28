// Shared pieces of the crm-sync tool: provider ids, the local fields a mapping can name, the
// default mapping of each provider, settings parsing and small value helpers used by providers.
import { ZtrError, jsonApi, type CrmChange, type JsonApi, type JsonApiOptions, type ProviderCtx } from '@ztr/sdk';

export const HUBSPOT_ID = 'hubspot';
export const ATTIO_ID = 'attio';
export const PIPEDRIVE_ID = 'pipedrive';
export const TWENTY_ID = 'twenty';
export const PROVIDER_IDS = [HUBSPOT_ID, ATTIO_ID, PIPEDRIVE_ID, TWENTY_ID] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/**
 * Local person fields a mapping can name. `email` and `phone` are the person's first contact point
 * of that kind; `suppressed` is the email suppression list (it only ever moves towards suppressed);
 * the rest are person field values.
 */
export const LOCAL_FIELDS = ['email', 'firstName', 'lastName', 'title', 'company', 'phone', 'suppressed'] as const;
export type LocalField = (typeof LOCAL_FIELDS)[number];
export const DIRECTIONS = ['both', 'pull', 'push'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export interface FieldMapping {
  localField: LocalField;
  remoteField: string;
  direction: Direction;
}

/**
 * The default mapping of each provider: its standard contact properties. Remote names are the flat
 * names each provider adapter returns and accepts.
 */
export const DEFAULT_MAPPINGS: Record<ProviderId, FieldMapping[]> = {
  hubspot: [
    { localField: 'email', remoteField: 'email', direction: 'both' },
    { localField: 'firstName', remoteField: 'firstname', direction: 'both' },
    { localField: 'lastName', remoteField: 'lastname', direction: 'both' },
    { localField: 'title', remoteField: 'jobtitle', direction: 'both' },
    { localField: 'company', remoteField: 'company', direction: 'both' },
    { localField: 'phone', remoteField: 'phone', direction: 'both' },
    { localField: 'suppressed', remoteField: 'hs_email_optout', direction: 'both' },
  ],
  attio: [
    { localField: 'email', remoteField: 'email_addresses', direction: 'both' },
    { localField: 'firstName', remoteField: 'first_name', direction: 'both' },
    { localField: 'lastName', remoteField: 'last_name', direction: 'both' },
    { localField: 'title', remoteField: 'job_title', direction: 'both' },
    { localField: 'phone', remoteField: 'phone_numbers', direction: 'both' },
  ],
  pipedrive: [
    { localField: 'email', remoteField: 'email', direction: 'both' },
    { localField: 'firstName', remoteField: 'first_name', direction: 'both' },
    { localField: 'lastName', remoteField: 'last_name', direction: 'both' },
    { localField: 'company', remoteField: 'org_name', direction: 'pull' },
    { localField: 'phone', remoteField: 'phone', direction: 'both' },
  ],
  twenty: [
    { localField: 'email', remoteField: 'primaryEmail', direction: 'both' },
    { localField: 'firstName', remoteField: 'firstName', direction: 'both' },
    { localField: 'lastName', remoteField: 'lastName', direction: 'both' },
    { localField: 'title', remoteField: 'jobTitle', direction: 'both' },
    { localField: 'phone', remoteField: 'primaryPhoneNumber', direction: 'both' },
  ],
};

export const isProviderId = (v: unknown): v is ProviderId => typeof v === 'string' && (PROVIDER_IDS as readonly string[]).includes(v);

/**
 * What every provider of this tool offers beside `crm.sync@1`'s pull and push, for people who are
 * chosen for a push and not linked yet: the CRM's contact with an address, and a new contact.
 */
export interface CrmContacts {
  /** The contact with this email address, or null. */
  find(ctx: ProviderCtx, email: string): Promise<CrmChange | null>;
  /** Creates a contact from mapped fields (CRM property -> value; always holds the address). */
  create(ctx: ProviderCtx, fields: Record<string, unknown>): Promise<{ externalId: string }>;
}

/** At most this many CRM records per pull page and per push run. */
export const PAGE_LIMIT = 100;

export const str = (v: unknown): string | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
};
export const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** ISO 8601 from an ISO string, epoch seconds or epoch milliseconds; undefined when it is none of them. */
export function isoAt(v: unknown): string | undefined {
  let d: Date;
  if (typeof v === 'number' && Number.isFinite(v)) d = new Date(v < 1e12 ? v * 1000 : v);
  else if (typeof v === 'string' && v.trim() !== '') d = new Date(v.trim().replace(/^(\d{4}-\d\d-\d\d) (\d)/, '$1T$2'));
  else return undefined;
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** Throws `needs_key` (naming the provider) when no key is stored; nothing falls back to another provider. */
export async function requireKey(ctx: ProviderCtx, provider: string): Promise<string> {
  const key = await ctx.secret();
  if (!key) throw new ZtrError('needs_key', `the ${provider} API key is not set`, { provider });
  return key;
}

/** Equality of JSON-ish values (field values are strings, numbers, booleans or null). */
export function sameValue(a: unknown, b: unknown): boolean {
  const norm = (v: unknown) => (v === undefined || v === '' ? null : typeof v === 'string' ? v.trim() : v);
  const x = norm(a);
  const y = norm(b);
  if (typeof x === 'string' && typeof y === 'string') return x.toLowerCase() === y.toLowerCase();
  return JSON.stringify(x) === JSON.stringify(y);
}

/** A CRM boolean (true, "true", "1", "yes") as a boolean. */
export const truthy = (v: unknown): boolean => v === true || v === 1 || (typeof v === 'string' && ['true', '1', 'yes'].includes(v.trim().toLowerCase()));

/** What the vendor answered with, when the error of the shared client says so. */
export const statusOf = (err: unknown): number | undefined => {
  const s = err instanceof ZtrError ? rec(err.details).status : undefined;
  return typeof s === 'number' ? s : undefined;
};

/** A refusal in words that say what to do next; never the key or the vendor's own text. */
function plain(err: unknown, label: string): unknown {
  const status = statusOf(err);
  const details = rec((err as ZtrError).details);
  switch (status) {
    case 401:
      return new ZtrError('invalid_credentials', `${label} did not accept the API key (HTTP 401): enter a working key for ${label}`, details);
    case 403:
      return new ZtrError('invalid_credentials', `${label} does not let this key do that (HTTP 403): allow the key to read and change contacts in ${label}`, details);
    case 402:
      return new ZtrError('quota_exhausted', `the ${label} plan does not include this (HTTP 402): choose a larger plan at ${label}`, details);
    case 429:
      return new ZtrError('throttled', `${label} is getting too many requests (HTTP 429): wait a few minutes and try again`, details);
    default:
      return err;
  }
}

/** The shared JSON client with refusals in everyday words. */
export function crmApi(ctx: ProviderCtx, o: JsonApiOptions & { label: string }): JsonApi {
  const api = jsonApi(ctx, o);
  const say = <T>(p: Promise<T>): Promise<T> =>
    p.catch((err: unknown) => {
      throw plain(err, o.label);
    });
  return {
    get: (path, r) => say(api.get(path, r)),
    delete: (path, r) => say(api.delete(path, r)),
    post: (path, body, r) => say(api.post(path, body, r)),
    put: (path, body, r) => say(api.put(path, body, r)),
    patch: (path, body, r) => say(api.patch(path, body, r)),
  };
}

/** The id of a contact the CRM just created, counted as one record. */
export async function newId(ctx: ProviderCtx, v: unknown, label: string): Promise<{ externalId: string }> {
  const externalId = str(v);
  if (!externalId) throw new ZtrError('unavailable', `${label} returned an unexpected response`);
  await ctx.usage({ costMicros: 0, units: 1, unit: 'record' });
  return { externalId };
}
