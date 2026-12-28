// Shared pieces of the Telegram tool: ids, the chat id format and the "who may the bot write to"
// rule every transport runs (preflight and send).
//
// Telegram rule: a bot can only message a person who messaged it first (they opened the bot and
// pressed Start, or wrote to it). The webhook flow records each such private chat in this tool's
// provider store (`chat:<chatId>`); the transport's `preflight` answers `not_initiated` for any
// other chat id, and for a chat whose person blocked the bot since.
import { ZtrError, type KeyValue } from '@ztr/sdk';

export const TOOL_ID = 'telegram';

/** Telegram platform name on `contact_point.platform` (kind `platform_id`). */
export const PLATFORM = 'telegram';

/** The webhook slug core verifies (`X-Telegram-Bot-Api-Secret-Token`). */
export const WEBHOOK_SLUG = 'telegram.bot';

/** Private chat ids are positive integers (they equal the user id); groups and channels are negative. */
const CHAT_ID = /^[1-9][0-9]{0,15}$/;

/** The canonical chat id (a decimal string) or null when it is not a private chat id. */
export function toChatId(v: unknown): string | null {
  const s = typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : typeof v === 'string' ? v.trim() : '';
  return CHAT_ID.test(s) ? s : null;
}

/** `ProviderCtx.store` key of one private chat that wrote to the bot. */
export const chatKey = (chatId: string) => `chat:${chatId}`;

/** The value stored under `chatKey`: when the person first wrote, and whether they blocked the bot since. */
export interface ChatState {
  initiatedAt: string;
  blocked: boolean;
}

export function chatStateOf(v: unknown): ChatState | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as { initiatedAt?: unknown; blocked?: unknown };
  if (typeof o.initiatedAt !== 'string' || Number.isNaN(Date.parse(o.initiatedAt))) return null;
  return { initiatedAt: o.initiatedAt, blocked: o.blocked === true };
}

/**
 * `Transport.preflight`: ok only for a private chat that wrote to the bot first and has not
 * blocked it. Fails closed: an unknown chat, a malformed id or a malformed store value is
 * `not_initiated`.
 */
export async function preflightInitiated(store: KeyValue, to: string): Promise<{ ok: true } | { ok: false; reason: 'not_initiated' }> {
  const chatId = toChatId(to);
  if (!chatId) return { ok: false, reason: 'not_initiated' };
  const st = chatStateOf(await store.get(chatKey(chatId)));
  return st && !st.blocked ? { ok: true } : { ok: false, reason: 'not_initiated' };
}

/** Last line of defence inside `send`: refuses a chat that did not write first, before any network call. */
export async function assertInitiated(store: KeyValue, to: string): Promise<string> {
  const chatId = toChatId(to);
  const r = await preflightInitiated(store, to);
  if (!chatId || !r.ok) {
    throw new ZtrError('blocked_by_policy', 'a Telegram bot can only message people who messaged it first', { reason: 'not_initiated' });
  }
  return chatId;
}

/** Bot tokens look like `<bot id>:<secret>`; anything else is refused before it reaches a URL. */
const BOT_TOKEN = /^[0-9]{1,20}:[A-Za-z0-9_-]{20,120}$/;
export const isBotToken = (v: string) => BOT_TOKEN.test(v);

/** Telegram's limit for one text message. */
export const MAX_TEXT = 4096;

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
