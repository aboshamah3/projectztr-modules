// Shared pieces of the WhatsApp tool: ids, the 24-hour customer-service window, the template
// message format and the provider-side window check every transport runs (preflight and send).
import { ZtrError, type KeyValue, type ProviderCtx } from '@ztr/sdk';

export const TOOL_ID = 'whatsapp';

/** WhatsApp's customer-service window: free-form messages only within 24 h of the contact's last message. */
export const WINDOW_MS = 24 * 60 * 60 * 1000;

/** `ProviderCtx.store` key holding the contact's last inbound time (ISO), written by the webhook flow. */
export const windowKey = (phone: string) => `window:${phone}`;

/** Store key for the business number the webhooks report (display only). */
export const BUSINESS_NUMBER_KEY = 'business_number';

const E164 = /^\+[1-9]\d{6,14}$/;

/** `+<digits>` from any WhatsApp spelling (`4915…`, `+49 151 …`, `whatsapp:+4915…`); null when it is no E.164 number. */
export function toE164(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().replace(/^whatsapp:/i, '');
  const digits = s.replace(/[\s().-]/g, '');
  const withPlus = digits.startsWith('+') ? digits : `+${digits}`;
  return E164.test(withPlus) ? withPlus : null;
}

/** The recipient as the providers want it: digits only (Meta, 360dialog). */
export const digitsOf = (e164: string) => e164.slice(1);

/**
 * A template message is sent as the body `template:<name>:<language>` (for example
 * `template:order_update:en_US`). Anything else is a free-form text message.
 */
const TEMPLATE_RE = /^template:([a-z0-9_]{1,512}):([a-z]{2,3}(?:_[A-Za-z]{2,4})?)$/;
export function parseTemplateBody(body: string): { name: string; language: string } | null {
  const m = TEMPLATE_RE.exec(body.trim());
  return m ? { name: m[1]!, language: m[2]! } : null;
}
export const templateBody = (name: string, language: string) => `template:${name}:${language}`;

/** True while the contact's last inbound message is less than 24 h old at `now`. */
export function windowOpen(lastInboundAt: Date | string | null | undefined, now: Date): boolean {
  if (!lastInboundAt) return false;
  const t = new Date(lastInboundAt).getTime();
  if (Number.isNaN(t)) return false;
  return now.getTime() - t < WINDOW_MS && t <= now.getTime() + 60_000;
}

export async function lastInbound(store: KeyValue, phone: string): Promise<string | null> {
  const v = await store.get(windowKey(phone));
  return typeof v === 'string' ? v : null;
}

/**
 * `Transport.preflight` for every provider: the core gate asks it at enroll and again at execute,
 * with the dispatch text as `body`. A template message (`template:<name>:<language>`; whether the
 * template is approved is checked by `whatsapp.send` before the dispatch exists) may go at any
 * time; anything else only inside the 24-hour window, else `window_closed` (fail closed: an
 * unknown contact, a bad timestamp or a missing body is treated as free text).
 */
export async function preflightWindow(
  store: KeyValue,
  to: string,
  now: Date = new Date(),
  body?: string,
): Promise<{ ok: true } | { ok: false; reason: 'window_closed' }> {
  const phone = toE164(to);
  if (!phone) return { ok: false, reason: 'window_closed' };
  if (typeof body === 'string' && parseTemplateBody(body)) return { ok: true };
  return windowOpen(await lastInbound(store, phone), now) ? { ok: true } : { ok: false, reason: 'window_closed' };
}

/**
 * Last line of defence inside `send`: outside the window only a template message may leave, and
 * a free-form one is refused before any network call. The gate's preflight normally stops it first.
 */
export async function assertSendable(store: KeyValue, to: string, body: string, now: Date = new Date()): Promise<void> {
  if (parseTemplateBody(body)) return;
  const r = await preflightWindow(store, to, now);
  if (!r.ok) {
    throw new ZtrError('blocked_by_policy', 'outside the 24-hour WhatsApp window only an approved template can be sent', {
      reason: 'window_closed',
    });
  }
}

/** Plain settings object (the tool's settings.schema.json). */
export interface WhatsAppSettings {
  phoneNumberId?: string;
  fromNumber?: string;
}
export function settingsOf(v: unknown): WhatsAppSettings {
  return v && typeof v === 'object' ? (v as WhatsAppSettings) : {};
}

/** Requires a setting; `unavailable` with `details.reason: 'not_configured'` (core marks the send failed, never retries). */
export function requireSetting(value: string | undefined, name: string, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ZtrError('unavailable', `${label}: the setting "${name}" is not set`, { reason: 'not_configured' });
  }
  return value.trim();
}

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

/** Errors that prove the request never left: no connection was opened. */
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

function chainProvesNotSent(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; e && typeof e === 'object' && depth < 6; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && NOT_SENT_CODES.has(code)) return true;
    const x = e as { cause?: unknown; error?: unknown };
    e = x.cause ?? x.error;
  }
  return false;
}

/**
 * One message POST to a Cloud API host (Meta, 360dialog) whose answer may be lost
 * after the request was written. A timeout, a dropped connection, an unreadable or malformed 2xx
 * answer, or a 2xx without a message id is `outcome_unknown` (core holds the dispatch for review and
 * never retries it), as Twilio and Telegram already do. Only a connection that never opened stays
 * `unavailable` (retried); an HTTP error keeps its mapping (a 5xx is retried, as before).
 */
export async function sendOnce<T>(ctx: ProviderCtx, label: string, post: (c: ProviderCtx) => Promise<T>): Promise<T> {
  let notSent = false;
  const fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => {
    try {
      return await ctx.fetch(input, init);
    } catch (err) {
      if (coreRefusal(err) || chainProvesNotSent(err)) notSent = true;
      throw err;
    }
  }) as typeof globalThis.fetch;
  try {
    return await post({ ...ctx, fetch });
  } catch (err) {
    const details = (err as { details?: { status?: unknown; reason?: unknown } | null } | null)?.details;
    const status = details?.status;
    const ambiguous = err instanceof ZtrError && err.code === 'unavailable' && (typeof status !== 'number' || status < 400) && !notSent;
    if (ambiguous && details?.reason !== 'not_configured') {
      throw new ZtrError('outcome_unknown', `${label}: the message may have been sent; the answer was lost or unreadable`);
    }
    throw err;
  }
}
