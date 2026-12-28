// Shared types and helpers of the payments tool: ids, the parsed form of a provider's payment
// event, money helpers and small validators. No I/O here.
import { ZtrError, httpError, type ProviderCtx } from '@ztr/sdk';

export const TOOL_ID = 'payments';

/** Webhook slugs (manifest `webhooks[]`) and the provider each one belongs to. */
export const WEBHOOK_SLUGS = {
  'payments.stripe': 'stripe',
} as const;

/** Provider id stored on invoices recorded by hand (`payments.mark_paid`). */
export const MANUAL_PROVIDER = 'manual';

/** Metadata key that carries the person id on the provider's side. */
export const PERSON_KEY = 'ztrPersonId';

/** One usage unit per provider API call; creating a link costs nothing (spend-free). */
export const REQUEST_USAGE = { costMicros: 0, units: 1, unit: 'request' } as const;

export type PaymentStatus = 'pending' | 'failed' | 'paid';

/** One payment event from a provider, after parsing. */
export interface ParsedPayment {
  /** The provider's id of the payment link the payment was made through. */
  externalLinkId: string;
  /** The provider's id of the payment itself (unique per provider): a duplicate delivery repeats it. */
  externalPaymentId: string;
  status: PaymentStatus;
  amountMinor?: number;
  currency?: string;
  /** ISO 8601: when the provider says it happened. */
  at: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

export const obj = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** A string field trimmed and capped, or undefined. */
export function str(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t ? t.slice(0, max) : undefined;
}

/** ISO 4217 code, upper case; throws `invalid_input` otherwise. */
export function currencyCode(v: string): string {
  const c = v.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(c)) throw new ZtrError('invalid_input', 'currency must be a three-letter ISO 4217 code');
  return c;
}

/** Number of minor-unit digits of a currency (2 for EUR/USD, 0 for JPY, 3 for KWD). */
export function fractionDigits(currency: string): number {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/** Minor units as a decimal string (`1050`, `EUR` → `10.50`). */
export function decimalAmount(amountMinor: number, currency: string): string {
  const d = fractionDigits(currency);
  if (d === 0) return String(amountMinor);
  const s = String(amountMinor).padStart(d + 1, '0');
  return `${s.slice(0, -d)}.${s.slice(-d)}`;
}

/** Minor units as major units for display (`1050`, `EUR` → `10.5`). */
export function majorAmount(amountMinor: number, currency: string): number {
  return amountMinor / 10 ** fractionDigits(currency);
}

/** What the vendor answered with, when the error of the shared client says so. */
export const statusOf = (err: unknown): number | undefined => {
  const s = err instanceof ZtrError ? obj(err.details)?.status : undefined;
  return typeof s === 'number' ? s : undefined;
};

/** What to do about a refusal, in the words of one provider. */
export interface Refusals {
  /** Ends "... did not accept the <key>": what the person entered, and the next step after the colon. */
  401: { key: string; next: string };
  403: { key: string; next: string };
  /** What to check when the provider refuses the link itself (400, 422). */
  refused: string;
}

/** A refusal in words that say what to do next; never the key or the vendor's own text. */
export function plain(err: unknown, label: string, words: Refusals): unknown {
  const status = statusOf(err);
  const details = obj((err as ZtrError).details) ?? {};
  switch (status) {
    case 401:
      return new ZtrError('invalid_credentials', `${label} did not accept the ${words[401].key} (HTTP 401): ${words[401].next}`, details);
    case 403:
      return new ZtrError('invalid_credentials', `${label} does not let this ${words[403].key} do that (HTTP 403): ${words[403].next}`, details);
    case 400:
    case 422:
      return new ZtrError('invalid_input', `${label} refused the payment link (HTTP ${status}): ${words.refused}`, details);
    case 429:
      return new ZtrError('throttled', `${label} is getting too many requests (HTTP 429): wait a few minutes and try again`, details);
    default:
      return err;
  }
}

/**
 * A POST with form fields in the body, which Stripe v1 and PayPal's token call take instead of JSON
 * (the shared `jsonApi` sends JSON only). Errors are the shared client's.
 */
export async function postForm(ctx: ProviderCtx, label: string, url: string, authorization: string, fields: Record<string, string | number>): Promise<unknown> {
  const body = new URLSearchParams(Object.entries(fields).map(([k, v]): [string, string] => [k, String(v)])).toString();
  let res: Response;
  try {
    res = await ctx.fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', authorization, 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    if (err instanceof ZtrError) throw err;
    throw new ZtrError('unavailable', `${label} POST failed (network error)`);
  }
  if (res.status >= 400) {
    await res.body?.cancel().catch(() => {});
    throw httpError(label, 'POST', res.status, res.headers.get('retry-after'));
  }
  try {
    return JSON.parse(await res.text());
  } catch {
    throw new ZtrError('unavailable', `${label} returned an unexpected response`);
  }
}

/** A provider's checkout URL: https only (never `javascript:` or plain http). */
export function checkoutUrl(v: unknown, label: string): string {
  if (typeof v !== 'string' || v.length > 2000) throw new ZtrError('unavailable', `${label} returned no payment link`);
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new ZtrError('unavailable', `${label} returned an invalid payment link`);
  }
  if (u.protocol !== 'https:') throw new ZtrError('unavailable', `${label} returned a payment link that is not https`);
  return u.href;
}

/** A provider id field: a non-empty string of at most 300 characters. */
export function externalId(v: unknown, label: string): string {
  const s = str(v, 301);
  if (!s || s.length > 300) throw new ZtrError('unavailable', `${label} returned an unexpected response`);
  return s;
}
