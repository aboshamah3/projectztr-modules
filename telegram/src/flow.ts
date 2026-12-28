// Inbound Telegram: core verifies the webhook (manifest `webhooks[]`, the
// `X-Telegram-Bot-Api-Secret-Token` header against the stored secret), stores the receipt once and
// emits `webhook.received`; this flow reads the raw body (one Bot API `Update`), stores each
// private-chat message, threaded per chat, and records the chat as one that wrote first: the only
// chats the bot may message. A `my_chat_member` update with status `kicked` (the person blocked
// the bot) closes the chat again. It never sends anything.
import type { ActionCtx } from '@ztr/sdk';
import { WEBHOOK_SLUG, toChatId } from './common.js';
import type { TelegramRepo } from './repo.js';

/** Emitted once per new inbound message (ids only: no chat id, name or message text). */
export const MESSAGE_RECEIVED = 'telegram.message.received';

export type ParsedUpdate =
  | { kind: 'message'; chatId: string; messageId: number; name: string; username: string | null; body: string; at: Date }
  | { kind: 'member'; chatId: string; blocked: boolean }
  | { kind: 'ignored' };

const MEDIA = ['photo', 'video', 'voice', 'audio', 'document', 'sticker', 'animation', 'video_note', 'location', 'contact', 'poll'] as const;
const USERNAME = /^[A-Za-z0-9_]{1,64}$/;

function bodyOf(m: Record<string, any>): string {
  if (typeof m.text === 'string') return m.text;
  const media = MEDIA.find((k) => m[k] !== undefined);
  const tag = media ? `[${media}]` : '[message]';
  return typeof m.caption === 'string' ? `${tag} ${m.caption}` : tag;
}

/** Parses one Bot API Update. Only private chats with a person (not a bot) count; null when it is not an Update. */
export function parseUpdate(body: unknown): ParsedUpdate | null {
  const u = body as Record<string, any> | null;
  if (!u || typeof u !== 'object' || !Number.isSafeInteger(u.update_id)) return null;
  const m = u.message as Record<string, any> | undefined;
  if (m && typeof m === 'object') {
    const chatId = m.chat?.type === 'private' ? toChatId(m.chat?.id) : null;
    const date = Number(m.date);
    if (!chatId || m.from?.is_bot === true || !Number.isSafeInteger(m.message_id) || m.message_id <= 0 || !Number.isFinite(date) || date <= 0) {
      return { kind: 'ignored' };
    }
    const name = [m.chat?.first_name ?? m.from?.first_name, m.chat?.last_name ?? m.from?.last_name]
      .filter((x): x is string => typeof x === 'string' && x !== '')
      .join(' ')
      .slice(0, 300);
    const un = m.chat?.username ?? m.from?.username;
    return {
      kind: 'message',
      chatId,
      messageId: m.message_id,
      name,
      username: typeof un === 'string' && USERNAME.test(un) ? un : null,
      body: bodyOf(m),
      at: new Date(date * 1000),
    };
  }
  const cm = u.my_chat_member as Record<string, any> | undefined;
  if (cm && typeof cm === 'object') {
    const chatId = cm.chat?.type === 'private' ? toChatId(cm.chat?.id) : null;
    const status = cm.new_chat_member?.status;
    if (!chatId || (status !== 'kicked' && status !== 'member')) return { kind: 'ignored' };
    return { kind: 'member', chatId, blocked: status === 'kicked' };
  }
  return { kind: 'ignored' };
}

export interface WebhookOutcome {
  stored: number;
  duplicates: number;
  blocked: number;
  unblocked: number;
}

/** Applies one parsed update: stores the message (opening the chat) or records a block/unblock. */
export async function applyUpdate(ctx: ActionCtx, repo: TelegramRepo, p: ParsedUpdate): Promise<WebhookOutcome> {
  const o: WebhookOutcome = { stored: 0, duplicates: 0, blocked: 0, unblocked: 0 };
  if (p.kind === 'message') {
    const personId = await repo.personByChat(ctx.tx, p.chatId);
    const r = await repo.recordInbound(ctx.tx, { chatId: p.chatId, messageId: p.messageId, name: p.name, username: p.username, personId, body: p.body, at: p.at });
    if (r.duplicate) o.duplicates++;
    else {
      o.stored++;
      await ctx.emit(MESSAGE_RECEIVED, { chatRef: r.chatRef, personId, at: p.at.toISOString() });
    }
  } else if (p.kind === 'member') {
    // Unblocking alone does not open a chat that never wrote: setBlocked ignores unknown chats.
    if (await repo.setBlocked(ctx.tx, p.chatId, p.blocked)) p.blocked ? o.blocked++ : o.unblocked++;
  }
  return o;
}

/** `webhook.received` subscriber: reads the stored receipt of this tool's endpoint. */
export async function onWebhook(ctx: ActionCtx, repo: TelegramRepo, payload: unknown): Promise<WebhookOutcome | null> {
  const p = payload as { receiptId?: unknown; slug?: unknown } | null;
  if (p?.slug !== WEBHOOK_SLUG || typeof p.receiptId !== 'string') return null;
  const raw = await repo.receiptBody(ctx.tx, p.receiptId);
  if (!raw) return null;
  let parsed: ParsedUpdate | null;
  try {
    parsed = parseUpdate(JSON.parse(Buffer.from(raw).toString('utf8')));
  } catch {
    return null;
  }
  if (!parsed) return null;
  return applyUpdate(ctx, repo, parsed);
}
