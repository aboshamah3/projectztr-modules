// Shared helpers for the three providers: prices, the encoded run id of the synchronous providers and
// item normalisation.
import { randomUUID } from 'node:crypto';
import { ZtrError, type LeadSourceInput, type LeadSourceItem } from '@ztr/sdk';

// ---- prices: the same figures as `pricing` in tool.json (keep them equal) ----

/** What each connection is paid with (`pricing.billing`). */
export const BILLING: Record<string, 'money' | 'credits'> = { apify: 'money', outscraper: 'money', serpapi: 'credits' };
/** Apify: what core reserves when a run starts, and the limit of a run that names none. */
export const START_PRICE_USD = 5;
/** Apify refuses a run of this Actor with a lower limit (its public record, read 2026-12-25). */
export const APIFY_MIN_USD = 0.5;
/** Outscraper: $3 for 1,000 places after the first 500. */
export const OUTSCRAPER_PLACE_MICROS = 3_000;
/** SerpApi: the Starter plan is $25 for 1,000 searches. */
export const SERPAPI_SEARCH_MICROS = 25_000;
/** The most one status page costs: 100 places at Outscraper, 5 searches at SerpApi. Apify polls are free. */
export const PAGE_PRICE_MICROS: Record<string, number> = { outscraper: 100 * OUTSCRAPER_PLACE_MICROS, serpapi: 5 * SERPAPI_SEARCH_MICROS };

/**
 * What this one call cost. A cost of 0 gets a run id of its own, because core books the full declared
 * price for a priced call that names no cost.
 */
export const callCost = (micros: number): { costMicros: number; cumulative?: boolean; providerRunId?: string } =>
  micros > 0 ? { costMicros: micros } : { costMicros: 0, cumulative: true, providerRunId: `free:${randomUUID()}` };

/** The vendor's account cannot pay for this: said in plain words, and never mixed up with a spend limit here. */
export const noCredit = (message: string, status: number): ZtrError => new ZtrError('quota_exhausted', message, { status, reason: 'provider_credit' });
export const httpStatusOf = (err: unknown): unknown => (err instanceof ZtrError ? (err.details as { status?: unknown } | undefined)?.status : undefined);

export const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

/** Builds an item, or null when it has no name or no stable id. Optional fields are left out when empty. */
export function item(o: {
  externalId: unknown;
  name: unknown;
  website?: unknown;
  phone?: unknown;
  address?: unknown;
  country?: unknown;
}): LeadSourceItem | null {
  const externalId = str(o.externalId);
  const name = str(o.name);
  if (!externalId || !name) return null;
  const out: LeadSourceItem = { externalId, name };
  const website = str(o.website);
  const phone = str(o.phone);
  const address = str(o.address);
  const country = str(o.country);
  if (website) out.website = website;
  if (phone) out.phone = phone;
  if (address) out.address = address;
  if (country) out.country = country.length === 2 ? country.toUpperCase() : country;
  return out;
}

/**
 * Outscraper and SerpApi answer a search in one request, so their "run" is only the search
 * parameters: `status` performs the request page by page. The id carries no secret.
 */
export function encodeRun(i: LeadSourceInput): string {
  return Buffer.from(JSON.stringify({ q: i.query, l: i.location ?? null, n: i.limit }), 'utf8').toString('base64url');
}

export function decodeRun(id: string): LeadSourceInput {
  try {
    const o = JSON.parse(Buffer.from(id, 'base64url').toString('utf8')) as { q?: unknown; l?: unknown; n?: unknown };
    if (typeof o.q === 'string' && typeof o.n === 'number') {
      return { query: o.q, ...(typeof o.l === 'string' ? { location: o.l } : {}), limit: o.n };
    }
  } catch {
    /* fall through */
  }
  throw new ZtrError('not_found', 'unknown search run id');
}

export const searchText = (i: LeadSourceInput): string => (i.location ? `${i.query} in ${i.location}` : i.query);
