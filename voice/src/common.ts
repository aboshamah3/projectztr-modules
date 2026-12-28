// Shared pieces of the voice tool: ids, the AI disclosure line every script starts with, phone
// numbers, call states, the provider-store keys the transports write, and settings.
import { ZtrError, type ProviderCtx, type VoiceCallStatus } from '@ztr/sdk';

export const TOOL_ID = 'voice';

/**
 * The AI disclosure line. It is the first line of every call script: `voice.call` puts it there
 * before the human approves the dispatch, and every transport refuses (before any network call) a
 * script whose first line is not a disclosure line, so an edited draft cannot drop it.
 */
export const DISCLOSURE_PREFIX = 'Hello, this is an automated call from an AI assistant';

const ON_BEHALF_RE = /^[^\r\n]{1,100}$/;

/** `Hello, this is an automated call from an AI assistant[ on behalf of <name>].` */
export function disclosureLine(onBehalfOf?: string): string {
  const name = onBehalfOf?.trim();
  if (name && !ON_BEHALF_RE.test(name)) throw new ZtrError('invalid_input', 'onBehalfOf must be one line of at most 100 characters', { fields: ['onBehalfOf'] });
  return name ? `${DISCLOSURE_PREFIX} on behalf of ${name}.` : `${DISCLOSURE_PREFIX}.`;
}

/** True when the script's first line is a disclosure line. */
export function isDisclosed(script: string): boolean {
  const first = script.replace(/^﻿/, '').split(/\r?\n/, 1)[0] ?? '';
  return first.startsWith(DISCLOSURE_PREFIX);
}

/** The script as dispatched: the disclosure line first, then the caller's text (never a second disclosure line). */
export function buildScript(script: string, onBehalfOf?: string): string {
  const body = script.trim();
  if (body === '') throw new ZtrError('invalid_input', 'the call script is empty', { fields: ['script'] });
  const lines = body.split(/\r?\n/);
  const rest = isDisclosed(body) ? lines.slice(1).join('\n').trim() : body;
  return rest === '' ? disclosureLine(onBehalfOf) : `${disclosureLine(onBehalfOf)}\n${rest}`;
}

/** The first line (the disclosure) and the rest, for providers that take an opening line separately. */
export function splitScript(script: string): { opening: string; rest: string } {
  const [opening = '', ...rest] = script.split(/\r?\n/);
  return { opening: opening.trim(), rest: rest.join('\n').trim() };
}

/** Last line of defence inside every transport: no disclosure line first, no call. */
export function assertDisclosed(script: string): void {
  if (!isDisclosed(script)) {
    throw new ZtrError('blocked_by_policy', 'the call script must start with the AI disclosure line', { reason: 'disclosure_missing' });
  }
}

const E164 = /^\+[1-9]\d{6,14}$/;

/** `+<digits>` from common spellings (`+49 151 …`, `004915…` is not accepted); null when it is no E.164 number. */
export function toE164(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const digits = v.trim().replace(/[\s().-]/g, '');
  const withPlus = digits.startsWith('+') ? digits : `+${digits}`;
  return E164.test(withPlus) ? withPlus : null;
}

export function recipient(to: string): string {
  const e = toE164(to);
  if (!e) throw new ZtrError('invalid_input', 'the recipient is not a phone number in international format');
  return e;
}

export type CallState = VoiceCallStatus['state'];
export const CALL_STATES: readonly CallState[] = ['queued', 'ringing', 'in_progress', 'completed', 'failed', 'no_answer', 'busy'];
export const FINAL_STATES: ReadonlySet<CallState> = new Set(['completed', 'failed', 'no_answer', 'busy']);

/** Store key: the call a dispatch already started (retries of the same dispatch never dial twice). */
export const sentKey = (idempotencyKey: string) => `sent:${idempotencyKey}`;
/** Store key of a create-call in flight (or whose outcome is unknown) for one dispatch. */
export const attemptKey = (idempotencyKey: string) => `attempt:${idempotencyKey}`;
/** Store key prefix of calls placed but not yet final (read by `voice.calls.refresh`). */
export const PENDING_PREFIX = 'call:';
export const pendingKey = (provider: string, externalId: string) => `${PENDING_PREFIX}${provider}:${externalId}`;

export interface PendingCall {
  provider: string;
  externalId: string;
  /** Provider-qualified handle core's router resolves (`voice/<provider>~<id>`); absent on entries from before it was stored. */
  handle?: string;
  to: string;
  /** `dispatch:<id>` from core. */
  dispatch: string;
  at: string;
}

/** The dispatch id inside core's idempotency key `dispatch:<uuid>`; null otherwise. */
export function dispatchIdOf(key: unknown): string | null {
  const m = typeof key === 'string' ? /^dispatch:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(key) : null;
  return m ? m[1]!.toLowerCase() : null;
}

/** Plain settings object (the tool's settings.schema.json). */
export interface VoiceSettings {
  fromNumber?: string;
  retellAgentId?: string;
  vapiAssistantId?: string;
  vapiPhoneNumberId?: string;
}
export function settingsOf(v: unknown): VoiceSettings {
  return v && typeof v === 'object' ? (v as VoiceSettings) : {};
}

/** Requires a setting; `unavailable` with `details.reason: 'not_configured'` (core marks the send failed, never retries). */
export function requireSetting(value: string | undefined, name: string, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ZtrError('unavailable', `${label}: the setting "${name}" is not set`, { reason: 'not_configured' });
  }
  return value.trim();
}

/**
 * A vendor's refusal in words for the card: what is wrong and what to do next, never the key and
 * never the vendor's own text. Every other error passes unchanged.
 */
export function plainRefusal(err: unknown, vendor: string): never {
  const details = err instanceof ZtrError ? ((err.details ?? {}) as { status?: unknown }) : {};
  const { status } = details;
  if (status === 401 || status === 403) throw new ZtrError('invalid_credentials', `${vendor} did not accept the API key (HTTP ${status}): enter a working key for ${vendor}`, details);
  if (status === 402) throw new ZtrError('quota_exhausted', `the ${vendor} account has no credit left (HTTP 402): add credit or a payment method at ${vendor}`, { ...details, reason: 'provider_credit' });
  if (status === 429) throw new ZtrError('throttled', `${vendor} is getting too many requests (HTTP 429): wait a minute and try again, or check what your ${vendor} plan allows`, details);
  throw err;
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

/** `ctx` whose fetch throws core's refusal as this bundle's error: `jsonApi` calls every other class a network error. */
export function withCoreRefusal(ctx: ProviderCtx): ProviderCtx {
  const fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => {
    try {
      return await ctx.fetch(input, init);
    } catch (err) {
      throw coreRefusal(err) ?? err;
    }
  }) as typeof globalThis.fetch;
  return { ...ctx, fetch };
}

/** `voice.call@1.start` is never served: a call starts only from an approved dispatch, through the gate. */
export function refuseDirectStart(): never {
  throw new ZtrError('forbidden', 'calls start only from an approved dispatch (voice.call → dispatch.channel.create), never directly', {
    reason: 'core_dispatch_only',
  });
}

export const nonNegInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;

/**
 * The handle core's capability router needs to reach the provider a call was placed on for
 * `voice.call@1.status` (`<toolId>/<providerId>~<provider call id>`, as for any async job).
 */
export function callHandle(providerId: string, externalId: string): string {
  return `${TOOL_ID}/${providerId}~${externalId}`;
}
