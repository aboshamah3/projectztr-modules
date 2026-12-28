// Telegram tool (`telegram`). Capability message.send@1 (a Transport with `preflight`) from one
// provider: a Telegram bot (`bot`, recommended), over the Bot API with grammY.
//
// Sending: this tool never calls Telegram to send. `telegram.send` asks core for a dispatch
// (`dispatch.channel.create`, channel `telegram`); core runs the outbound gate (per-channel
// permission and suppression, quiet hours, caps, this transport's preflight = "did this person
// message the bot first?", else `not_initiated`), waits for a human approval, runs the gate again
// and only then calls the transport's `send`.
//
// Inbound: Telegram's webhook (`telegram.bot`, secret-token header verified by core) stores each
// private-chat message and records the chat as one that wrote first. `telegram.chats.link` ties
// such a chat to a person (their Telegram contact point, the recipient the gate resolves).
//
// The user-account alternative (mtcute) is not built: MTProto runs over raw TCP/WebSocket and
// cannot go through the egress-checked `ctx.fetch` (docs/tools/telegram.md).
//
// Every action declared here is also declared in tool.json (`actions[]`, same id and effects).
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ZtrError, defineAction, defineTool, type ActionCtx, type InboxMessage, type InboxThread, type ToolDef } from '@ztr/sdk';
import { MAX_TEXT, TOOL_ID, PLATFORM, WEBHOOK_SLUG, toChatId } from './common.js';
import { BOT_ID, createBotProvider } from './bot.js';
import { onWebhook } from './flow.js';
import { telegramStepActions, type StepsRepo } from './steps.js';
import { sqlRepo, type InboxThreadRow, type Position, type TelegramRepo } from './repo.js';

export { TOOL_ID, BOT_ID, PLATFORM, WEBHOOK_SLUG };
export { MESSAGE_RECEIVED } from './flow.js';
export { TELEGRAM_STEP_WARNING, NO_LINKED_CHAT, sqlStepsRepo } from './steps.js';

/** The recommended provider. */
export const PROVIDER_ID = BOT_ID;

const PersonId = z.uuid();
const ChatId = z.string().refine((v) => toChatId(v) !== null, 'a private Telegram chat id (digits)');

export const StatusInput = z.object({}).strict();
export const StatusOutput = z.object({
  state: z.enum(['ok', 'idle', 'attention']),
  message: z.string(),
  chats: z.number().int(),
  linked: z.number().int(),
  blocked: z.number().int(),
  lastInboundAt: z.date().nullable(),
});

export const ThreadsListInput = z.object({ limit: z.number().int().min(1).max(200).default(50) }).strict();
export const ThreadsListOutput = z.object({
  rows: z.array(
    z.object({
      chatId: z.string(),
      name: z.string(),
      username: z.string().nullable(),
      personId: z.string().nullable(),
      lastInboundAt: z.date(),
      status: z.enum(['can_reply', 'blocked']),
      lastMessage: z.string(),
      messages: z.number().int(),
    }),
  ),
});

export const MessagesListInput = z.object({ personId: PersonId, limit: z.number().int().min(1).max(200).default(50) }).strict();
export const MessagesListOutput = z.object({
  rows: z.array(z.object({ id: z.string(), direction: z.literal('in'), body: z.string(), receivedAt: z.date(), chatId: z.string() })),
});

export const LinkInput = z.object({ chatId: ChatId, personId: PersonId }).strict();
export const LinkOutput = z.object({ contactPointId: z.string(), personId: z.string(), chatId: z.string(), created: z.boolean() });

export const SendInput = z
  .object({
    personId: PersonId,
    purpose: z.enum(['marketing', 'service', 'requested_reply']),
    text: z.string().trim().min(1).max(MAX_TEXT),
    contactPointId: z.uuid().optional(),
    maxCostMicros: z.number().int().min(0).optional(),
  })
  .strict();
export const SendOutput = z.object({ dispatchId: z.string(), state: z.string() });

// --- Inbox channel (`inbox.channels[]` in tool.json): threads, messages, reply, link, unlink ---

/** Why a chat cannot be answered, in the words the Inbox shows. */
export const REPLY_REASONS = {
  notLinked: 'This chat is not linked to a contact yet.',
  blocked: 'This person blocked the bot, so it cannot reply.',
  otherOwner: 'This chat belongs to another contact. Link the thread to that contact to reply.',
  chatMissing: 'This chat is not saved on the linked contact. Link the thread again to add it.',
} as const;

const PAGE = 50;
const CanReply = z.union([z.object({ ok: z.literal(true) }), z.object({ ok: z.literal(false), reason: z.string() })]);
export const InboxThreadView = z.object({
  id: z.string(),
  personId: z.string().nullable(),
  title: z.string(),
  preview: z.string(),
  lastMessageAt: z.string(),
  unread: z.boolean(),
  canReply: CanReply,
});
export const InboxMessageView = z.object({
  id: z.string(),
  direction: z.enum(['in', 'out']),
  at: z.string(),
  body: z.string(),
  state: z.enum(['received', 'draft', 'waiting_approval', 'sent', 'failed']),
  note: z.string().nullable(),
});
const Cursor = z.string().max(200);
export const InboxThreadsInput = z
  .object({ status: z.enum(['needs_reply', 'all']).default('all'), personId: PersonId.optional(), cursor: Cursor.optional() })
  .strict();
export const InboxThreadsOutput = z.object({ threads: z.array(InboxThreadView), nextCursor: z.string().nullable() });
export const InboxMessagesInput = z.object({ threadId: z.string().min(1).max(100), cursor: Cursor.optional() }).strict();
export const InboxMessagesOutput = z.object({ thread: InboxThreadView, messages: z.array(InboxMessageView), nextCursor: z.string().nullable() });
export const InboxReplyInput = z
  .object({
    threadId: z.string().min(1).max(100),
    body: z.string().trim().min(1).max(MAX_TEXT),
    purpose: z.enum(['marketing', 'service', 'requested_reply']).default('requested_reply'),
  })
  .strict();
export const InboxReplyOutput = z.object({ dispatchId: z.string(), state: z.string() });
export const InboxLinkInput = z.object({ threadId: z.string().min(1).max(100), personId: PersonId, confirm: z.boolean().optional() }).strict();
export const InboxLinkOutput = z.union([
  z.object({ linked: z.literal(true) }),
  z.object({ needsConfirm: z.object({ personIds: z.array(z.string()) }) }),
]);
export const InboxUnlinkInput = z.object({ threadId: z.string().min(1).max(100) }).strict();
export const InboxUnlinkOutput = z.object({ unlinked: z.boolean(), contactPointRemoved: z.boolean() });

/** Opaque keyset cursor: the (time, id) of the last item of a page. */
export function encodeCursor(p: Position): string {
  return Buffer.from(JSON.stringify({ a: p.at.toISOString(), i: p.id })).toString('base64url');
}
export function decodeCursor(c: string | undefined): Position | null {
  if (c === undefined) return null;
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as { a?: unknown; i?: unknown };
    const at = new Date(String(v.a));
    if (typeof v.i !== 'string' || !/^[0-9a-f-]{36}$/i.test(v.i) || Number.isNaN(at.getTime())) throw new Error('bad');
    return { at, id: v.i };
  } catch {
    throw new ZtrError('invalid_input', 'cursor is not valid', { fields: ['cursor'] });
  }
}

/** Whether a chat can be answered now, and if not, why. A bot can answer only a linked chat that wrote first. */
export function canReplyOf(t: InboxThreadRow): InboxThread['canReply'] {
  if (t.personId === null) return { ok: false, reason: REPLY_REASONS.notLinked };
  if (t.chatOwnerId === null) return { ok: false, reason: REPLY_REASONS.chatMissing };
  if (t.chatOwnerId !== t.personId) return { ok: false, reason: REPLY_REASONS.otherOwner };
  if (t.blocked) return { ok: false, reason: REPLY_REASONS.blocked };
  return { ok: true };
}

export function threadView(t: InboxThreadRow): InboxThread {
  const named = t.personName && t.personName.trim() !== '' ? t.personName : t.name.trim() !== '' ? t.name : null;
  return {
    id: t.id,
    personId: t.personId,
    title: named ?? (t.username ? `@${t.username}` : 'Telegram chat'),
    preview: t.lastBody.slice(0, 200),
    lastMessageAt: t.lastMessageAt.toISOString(),
    unread: t.lastDirection === 'in',
    canReply: canReplyOf(t),
  };
}

type DispatchState = { state?: string; holdReason?: string | null };
/** An outbound message's state, from the dispatch that carries it. */
export function outboundState(d: DispatchState | null): Pick<InboxMessage, 'state' | 'note'> {
  if (!d?.state) return { state: 'waiting_approval', note: null };
  const note = d.holdReason ?? null;
  switch (d.state) {
    case 'accepted':
    case 'delivered':
    case 'delegated':
      return { state: 'sent', note: null };
    case 'failed':
    case 'bounced':
    case 'cancelled':
    case 'voided':
      return { state: 'failed', note: note ?? d.state };
    default:
      return { state: 'waiting_approval', note };
  }
}

async function dispatchStates(ctx: ActionCtx, ids: string[]): Promise<Map<string, DispatchState | null>> {
  const out = new Map<string, DispatchState | null>();
  for (const id of new Set(ids)) {
    try {
      out.set(id, await ctx.run<{ dispatchId: string }, DispatchState>('dispatch.get', { dispatchId: id }));
    } catch {
      out.set(id, null);
    }
  }
  return out;
}

export interface ToolDeps {
  repo?: TelegramRepo;
  steps?: StepsRepo;
}

export function createTool(deps: ToolDeps = {}): ToolDef {
  const repo = deps.repo ?? sqlRepo;

  const status = defineAction({
    id: 'telegram.status',
    version: 1,
    title: 'Telegram bot status',
    description: 'How many people wrote to the bot (the only people it can message), how many are linked to a person, and how many blocked it.',
    input: StatusInput,
    output: StatusOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx) {
      const s = await repo.summary(ctx.tx);
      const open = s.chats - s.blocked;
      const state = s.chats === 0 ? 'idle' : open === 0 ? 'attention' : 'ok';
      const message =
        s.chats === 0
          ? 'No one has written to the bot yet. A bot can only message people who messaged it first: share the bot link, and check that the webhook is set.'
          : `${s.chats} ${s.chats === 1 ? 'person has' : 'people have'} written to the bot (${s.linked} linked to a person, ${s.blocked} blocked it). ` +
            'The bot can only message people who messaged it first.';
      return { state, message, chats: s.chats, linked: s.linked, blocked: s.blocked, lastInboundAt: s.lastInboundAt };
    },
  });

  const threadsList = defineAction({
    id: 'telegram.threads.list',
    version: 1,
    title: 'Telegram conversations',
    description: 'The people who wrote to the bot, newest first, with whether the bot may still reply.',
    input: ThreadsListInput,
    output: ThreadsListOutput,
    effects: ['read'],
    permissions: ['messages:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.listThreads(ctx.tx, input.limit);
      return {
        rows: rows.map((r) => ({
          chatId: r.chatId,
          name: r.name,
          username: r.username,
          personId: r.personId,
          lastInboundAt: r.lastInboundAt,
          status: r.blocked ? ('blocked' as const) : ('can_reply' as const),
          lastMessage: r.lastMessage,
          messages: r.messages,
        })),
      };
    },
  });

  const messagesList = defineAction({
    id: 'telegram.messages.list',
    version: 1,
    title: 'Telegram messages',
    description: "A person's inbound Telegram messages, newest first.",
    input: MessagesListInput,
    output: MessagesListOutput,
    effects: ['read'],
    permissions: ['messages:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.listMessages(ctx.tx, input);
      return { rows: rows.map((r) => ({ id: r.id, direction: r.direction, body: r.body, receivedAt: r.receivedAt, chatId: r.chatId })) };
    },
  });

  const link = defineAction({
    id: 'telegram.chats.link',
    version: 1,
    title: 'Link Telegram chat to person',
    description:
      'Ties a chat that wrote to the bot to a person by adding their Telegram contact point, so messages to that person go to this chat. Only chats that wrote first can be linked.',
    input: LinkInput,
    output: LinkOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      const chatId = toChatId(input.chatId)!;
      const r = await repo.linkChat(ctx.tx, chatId, input.personId);
      return { contactPointId: r.contactPointId, personId: input.personId, chatId, created: r.created };
    },
  });

  const send = defineAction({
    id: 'telegram.send',
    version: 1,
    title: 'Send Telegram message',
    description:
      'Queues a Telegram message to a person through core. The outbound gate checks permission, suppression and that the person messaged the bot first, at creation and again at send. A person approves it first, unless the workspace\'s approval mode lets an owner\'s assistant send single messages (ask_launches, within_limits): then it is sent without a ticket, its price reserved at send against the spending limit.',
    input: SendInput,
    output: SendOutput,
    effects: ['write', 'spend'],
    permissions: ['messages:draft'],
    idempotent: true,
    async handler(ctx: ActionCtx, input) {
      // The only way out: core's channel dispatch (gate + approval, by a person or the approval mode + the transport).
      return ctx.run<Record<string, unknown>, { dispatchId: string; state: string }>('dispatch.channel.create', {
        channel: 'telegram',
        personId: input.personId,
        purpose: input.purpose,
        text: input.text,
        ...(input.contactPointId ? { contactPointId: input.contactPointId } : {}),
        ...(input.maxCostMicros !== undefined ? { maxCostMicros: input.maxCostMicros } : {}),
      });
    },
  });

  const notFound = () => new ZtrError('not_found', 'thread not found');

  const inboxThreads = defineAction({
    id: 'telegram.inbox.threads',
    version: 1,
    title: 'Telegram inbox threads',
    description:
      'Telegram chats, newest message first, with whether each waits for an answer (its newest message is inbound) and whether the bot can reply (only to a linked chat that wrote first).',
    input: InboxThreadsInput,
    output: InboxThreadsOutput,
    effects: ['read'],
    permissions: ['messages:read'],
    idempotent: true,
    // Reads only this tool's stored rows (and core dispatch.get); runs while the tool is paused.
    storedDataOnly: true,
    async handler(ctx, input) {
      const rows = await repo.inboxThreads(ctx.tx, {
        needsReply: input.status === 'needs_reply',
        personId: input.personId ?? null,
        after: decodeCursor(input.cursor),
        limit: PAGE,
      });
      const last = rows[rows.length - 1];
      return {
        threads: rows.map(threadView),
        nextCursor: rows.length === PAGE && last ? encodeCursor({ at: last.lastMessageAt, id: last.id }) : null,
      };
    },
  });

  const inboxMessages = defineAction({
    id: 'telegram.inbox.messages',
    version: 1,
    title: 'Telegram inbox messages',
    description: "One Telegram chat and its messages, oldest first; a reply sent from here shows its dispatch's state (waiting for approval, sent, failed with the reason).",
    input: InboxMessagesInput,
    output: InboxMessagesOutput,
    effects: ['read'],
    permissions: ['messages:read'],
    idempotent: true,
    // Reads only this tool's stored rows (and core dispatch.get); runs while the tool is paused.
    storedDataOnly: true,
    async handler(ctx, input) {
      const t = await repo.inboxThread(ctx.tx, input.threadId);
      if (!t) throw notFound();
      const rows = await repo.threadMessages(ctx.tx, t.id, { before: decodeCursor(input.cursor), limit: PAGE });
      const states = await dispatchStates(ctx, rows.flatMap((r) => (r.direction === 'out' && r.dispatchId ? [r.dispatchId] : [])));
      const oldest = rows[rows.length - 1];
      return {
        thread: threadView(t),
        messages: rows.reverse().map((r) => ({
          id: r.id,
          direction: r.direction,
          at: r.at.toISOString(),
          body: r.body,
          ...(r.direction === 'in' ? { state: 'received' as const, note: null } : outboundState(states.get(r.dispatchId ?? '') ?? null)),
        })),
        nextCursor: rows.length === PAGE && oldest ? encodeCursor({ at: oldest.at, id: oldest.id }) : null,
      };
    },
  });

  const inboxReply = defineAction({
    id: 'telegram.inbox.reply',
    version: 1,
    title: 'Reply on Telegram',
    description:
      'Answers a linked Telegram chat. It only drafts: core creates a dispatch that the outbound gate checks, at creation and again at send. A person approves it first, unless the workspace\'s approval mode lets an owner\'s assistant send single messages (ask_launches, within_limits).',
    input: InboxReplyInput,
    output: InboxReplyOutput,
    effects: ['write', 'spend'],
    permissions: ['messages:draft'],
    idempotent: true,
    async handler(ctx: ActionCtx, input) {
      const t = await repo.inboxThread(ctx.tx, input.threadId);
      if (!t) throw notFound();
      if (t.personId === null) throw new ZtrError('invalid_input', REPLY_REASONS.notLinked, { reason: 'not_linked' });
      if (t.chatOwnerId !== t.personId || t.chatContactPointId === null) {
        throw new ZtrError('conflict', t.chatOwnerId === null ? REPLY_REASONS.chatMissing : REPLY_REASONS.otherOwner, { reason: 'chat_not_on_contact' });
      }
      const operationId = ctx.idempotencyKey
        ? `${TOOL_ID}:reply:${t.id}:${createHash('sha256').update(ctx.idempotencyKey).digest('hex').slice(0, 32)}`
        : undefined;
      // The only way out: core's channel dispatch (gate + approval, by a person or the approval mode + the transport).
      const d = await ctx.run<Record<string, unknown>, { dispatchId: string; state: string }>('dispatch.channel.create', {
        channel: 'telegram',
        personId: t.personId,
        contactPointId: t.chatContactPointId,
        purpose: input.purpose,
        text: input.body,
        ...(operationId ? { operationId } : {}),
      });
      await repo.recordOutbound(ctx.tx, { chatRef: t.id, personId: t.personId, dispatchId: d.dispatchId, body: input.body, at: ctx.now() });
      return { dispatchId: d.dispatchId, state: d.state };
    },
  });

  const inboxLink = defineAction({
    id: 'telegram.inbox.link',
    version: 1,
    title: 'Link Telegram thread to contact',
    description:
      'Links a Telegram chat to the contact a person picked (never by name) and saves the chat on them. When the chat already belongs to another contact, it answers needsConfirm with the candidates and links only with confirm: true.',
    input: InboxLinkInput,
    output: InboxLinkOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      const t = await repo.inboxThread(ctx.tx, input.threadId);
      if (!t) throw notFound();
      if (!(await repo.personLive(ctx.tx, input.personId))) throw new ZtrError('not_found', 'person not found');
      const candidates = [...new Set([input.personId, ...(await repo.chatOwners(ctx.tx, t.chatId))])];
      if (candidates.length > 1 && input.confirm !== true) return { needsConfirm: { personIds: candidates } };
      await repo.linkThread(ctx.tx, t.id, input.personId);
      return { linked: true as const };
    },
  });

  const inboxUnlink = defineAction({
    id: 'telegram.inbox.unlink',
    version: 1,
    title: 'Unlink Telegram thread',
    description:
      'Undoes a chat link: the chat shows as not linked, and the chat is removed from the contact only when the link added it. A Telegram contact point the contact had before stays.',
    input: InboxUnlinkInput,
    output: InboxUnlinkOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      const t = await repo.inboxThread(ctx.tx, input.threadId);
      if (!t) throw notFound();
      return repo.unlinkThread(ctx.tx, t.id);
    },
  });

  return defineTool({
    actions: [status, threadsList, messagesList, link, send, inboxThreads, inboxMessages, inboxReply, inboxLink, inboxUnlink, ...telegramStepActions(deps.steps)],
    providers: { [BOT_ID]: createBotProvider() },
    subscribers: {
      'webhook.received': async (ctx: ActionCtx, ev) => {
        await onWebhook(ctx, repo, ev.payload);
      },
    },
    async exportPerson(ctx, personId) {
      return { messages: await repo.listMessages(ctx.tx, { personId, limit: 200 }) };
    },
    async purgePerson(ctx, personId) {
      await repo.purgePerson(ctx.tx, personId);
    },
  });
}

export default createTool();
