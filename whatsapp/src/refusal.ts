// A vendor's refusal in words for a person: what is wrong and what to do next, never the key and
// never the vendor's own text. `jsonApi` keeps only the HTTP status, so the error code is read from
// a copy of the answer. Codes: Meta's error-code page and Twilio's error pages (read 2026-12-25).
import { ZtrError, type ErrorCode, type ProviderCtx } from '@ztr/sdk';
import { coreRefusal } from './common.js';

type Plain = { code: ErrorCode; message: string; reason?: string };

/** The recipient cannot be reached on WhatsApp (Meta 131026, Twilio 63024 and 63003). */
const NO_WHATSAPP: Plain = {
  code: 'invalid_input',
  message: 'This number cannot get WhatsApp messages: it may have no WhatsApp, a very old app, or the person has not accepted the terms of WhatsApp.',
  reason: 'not_on_whatsapp',
};
const WINDOW: Plain = {
  code: 'blocked_by_policy',
  message: "More than 24 hours since this person's last message: only an approved template can be sent now.",
  reason: 'window_closed',
};
const TOO_MANY: Plain = { code: 'throttled', message: 'WhatsApp is getting too many messages from this number: wait a few minutes and try again.' };
const HELD_BACK: Plain = {
  code: 'blocked_by_policy',
  message: 'WhatsApp held this message back: too many earlier messages from this number were blocked or not wanted. Send less, and look at the quality rating in WhatsApp Manager.',
  reason: 'held_back',
};
const NO_MARKETING: Plain = { code: 'blocked_by_policy', message: 'This person told WhatsApp that they want no marketing messages from you.', reason: 'no_marketing' };
const PAYMENT: Plain = {
  code: 'quota_exhausted',
  message: 'Meta cannot charge the WhatsApp account: check the payment method in the billing settings of Meta Business.',
  reason: 'provider_credit',
};
const LOCKED: Plain = { code: 'forbidden', message: 'Meta has locked or restricted this WhatsApp account: look at its status in WhatsApp Manager.', reason: 'account_locked' };
const TEMPLATE_PAUSED: Plain = {
  code: 'invalid_input',
  message: 'WhatsApp has paused or switched off this template: use another one, or correct it in WhatsApp Manager.',
  reason: 'template_paused',
};

/** Meta's error codes (also what 360dialog passes on). A code that is not here keeps the mapping of its HTTP status. */
const META: Readonly<Record<number, Plain>> = {
  4: TOO_MANY,
  80007: TOO_MANY,
  130429: TOO_MANY,
  131056: TOO_MANY,
  131048: HELD_BACK,
  131049: HELD_BACK,
  131050: NO_MARKETING,
  131026: NO_WHATSAPP,
  131047: WINDOW,
  131042: PAYMENT,
  131021: { code: 'invalid_input', message: 'This is the number you send from: a WhatsApp business number cannot write to itself.' },
  368: LOCKED,
  131031: LOCKED,
  132000: { code: 'invalid_input', message: 'This template needs values that were not sent: use a template without variables.', reason: 'template_values' },
  132012: { code: 'invalid_input', message: 'This template needs values that were not sent: use a template without variables.', reason: 'template_values' },
  132001: { code: 'invalid_input', message: 'WhatsApp has no approved template with this name in this language: compare both with WhatsApp Manager.', reason: 'template_not_found' },
  132007: { code: 'invalid_input', message: 'WhatsApp refuses the text of this template: change it in WhatsApp Manager.', reason: 'template_refused' },
  132015: TEMPLATE_PAUSED,
  132016: TEMPLATE_PAUSED,
  133010: {
    code: 'unavailable',
    message: 'This phone number is not registered for the WhatsApp Cloud API yet: finish its setup in WhatsApp Manager.',
    reason: 'not_configured',
  },
};

/** Twilio's error codes for WhatsApp. */
const TWILIO: Readonly<Record<number, Plain>> = {
  20005: { code: 'quota_exhausted', message: 'The Twilio account is not active: check its balance and status at Twilio.', reason: 'provider_credit' },
  20429: TOO_MANY,
  63018: TOO_MANY,
  63003: NO_WHATSAPP,
  63024: NO_WHATSAPP,
  63016: WINDOW,
  63049: HELD_BACK,
  63051: LOCKED,
  63007: { code: 'unavailable', message: 'Twilio: the sending number is not set up for WhatsApp. Finish the WhatsApp sender at Twilio, or correct the number.', reason: 'not_configured' },
  21211: { code: 'invalid_input', message: 'Twilio says that this is not a valid phone number.' },
  21610: { code: 'blocked_by_policy', message: 'This person told Twilio that they want no more messages from this number.', reason: 'unsubscribed' },
};

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : null);

const toError = (p: Plain, details: Record<string, unknown>): ZtrError => new ZtrError(p.code, p.message, { ...details, ...(p.reason ? { reason: p.reason } : {}) });

/** Why WhatsApp did not deliver a message it had accepted (`statuses[].errors[].code`), for the timeline and the thread. */
export function undeliveredReason(code: number | null): string {
  const p = code === null ? undefined : META[code];
  if (p) return p.message;
  return code === null ? 'WhatsApp could not deliver the message.' : `WhatsApp could not deliver the message (code ${code}).`;
}

export type RefusalOf = (r: { status: number; body: any; retryAfterMs: number | undefined }) => ZtrError | null;

/** Meta: `{ error: { code, error_subcode } }`; an access token in place of an API key. */
export const metaRefusal: RefusalOf = ({ status, body, retryAfterMs }) => {
  const code = num(body?.error?.code);
  const details = { status, ...(code !== null ? { providerCode: code } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (code !== null && META[code]) return toError(META[code], details);
  if (code === 10 || code === 131005 || (code !== null && code >= 200 && code <= 299)) {
    return new ZtrError('invalid_credentials', 'The access token may not send from this number: give the system user access to the WhatsApp account with both WhatsApp permissions, then enter a new access token.', details);
  }
  if (status === 401 || status === 403 || code === 0 || code === 190) {
    return new ZtrError('invalid_credentials', `Meta did not accept the access token (HTTP ${status}): it is wrong or too old, so enter a new access token.`, details);
  }
  if (status === 429) return toError(TOO_MANY, details);
  return null;
};

/** 360dialog: Meta's error for a message, its own `{ code: "insufficient_balance" }` for an empty account. */
export const dialog360Refusal: RefusalOf = (r) => {
  const { status, body, retryAfterMs } = r;
  const details = { status, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (body?.code === 'insufficient_balance' || body?.error?.code === 'insufficient_balance' || status === 402) {
    return new ZtrError('quota_exhausted', 'the 360dialog account has no balance left: add money to it at 360dialog', { ...details, reason: 'provider_credit' });
  }
  const code = num(body?.error?.code);
  if (code !== null && META[code]) return toError(META[code], { ...details, providerCode: code });
  if (status === 401 || status === 403) return new ZtrError('invalid_credentials', `360dialog did not accept the API key (HTTP ${status}): enter a working API key`, details);
  if (status === 429) return toError(TOO_MANY, details);
  return null;
};

/** Twilio: `{ code, message, status }`. */
export const twilioRefusal: RefusalOf = ({ status, body, retryAfterMs }) => {
  const code = num(body?.code);
  const details = { status, ...(code !== null ? { providerCode: code } : {}), ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  if (code !== null && TWILIO[code]) return toError(TWILIO[code], details);
  if (code === 20003 || status === 401 || status === 403) {
    return new ZtrError('invalid_credentials', `Twilio did not accept the key (HTTP ${status}): enter the Account SID and Auth Token again, as <Account SID>:<Auth Token>.`, details);
  }
  if (status === 429) return toError(TOO_MANY, details);
  return null;
};

/**
 * Runs `call` with a fetch that keeps the body of a refusal, and turns that refusal into plain words. Core's own
 * refusal of a request becomes an error of this bundle here, for every provider: nothing was sent.
 */
export async function withPlainRefusal<T>(ctx: ProviderCtx, plain: RefusalOf, call: (c: ProviderCtx) => Promise<T>): Promise<T> {
  let refused: { status: number; body: unknown } | null = null;
  const fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => {
    const res = await ctx.fetch(input, init).catch((err: unknown) => {
      throw coreRefusal(err) ?? err;
    });
    refused = null;
    if (res.status >= 400) {
      const text = await res.clone().text().catch(() => '');
      let body: unknown = null;
      try {
        body = JSON.parse(text.slice(0, 20_000));
      } catch {
        // Not JSON: the status alone decides.
      }
      refused = { status: res.status, body };
    }
    return res;
  }) as typeof globalThis.fetch;
  try {
    return await call({ ...ctx, fetch });
  } catch (err) {
    const r = refused as { status: number; body: unknown } | null;
    if (r && err instanceof ZtrError) {
      const retryAfterMs = (err.details as { retryAfterMs?: unknown } | undefined)?.retryAfterMs;
      const e = plain({ ...r, retryAfterMs: typeof retryAfterMs === 'number' ? retryAfterMs : undefined });
      if (e) throw e;
    }
    throw err;
  }
}
