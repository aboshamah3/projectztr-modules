// WhatsApp tool (`whatsapp`). Capability message.send@1 (a Transport with `preflight`) from three
// providers: Meta's WhatsApp Cloud API (recommended), Twilio and 360dialog.
//
// Sending: this tool never calls a provider to send. `whatsapp.send` asks core for a dispatch
// (`dispatch.channel.create`, channel `whatsapp`); core runs the outbound gate (per-channel
// permission and suppression, quiet hours, caps, this transport's preflight = the 24-hour window),
// waits for a human approval, runs the gate again and only then calls the transport's `send`.
//
// Inbound: Meta's signed webhook (`whatsapp.meta-cloud`, verified by core) stores each message,
// threaded per contact, moves the contact's window start and says which sent messages never arrived.
//
// Every action declared here is also declared in tool.json (`actions[]`, same id and effects).
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ZtrError, defineAction, defineTool, type ActionCtx, type InboxMessage, type InboxThread, type ToolDef } from '@ztr/sdk';
import { TOOL_ID, WINDOW_MS, parseTemplateBody, templateBody } from './common.js';
import { META_CLOUD_ID, createMetaCloudProvider } from './meta-cloud.js';
import { TWILIO_ID, createTwilioProvider } from './twilio.js';
import { DIALOG360_ID, createDialog360Provider } from './dialog360.js';
import { onWebhook } from './flow.js';
import { sqlRepo, type InboxThreadRow, type Position, type WhatsAppRepo } from './repo.js';
import { whatsappStepActions, type StepsRepo } from './steps.js';
export { WHATSAPP_STEP_WARNING, NO_WHATSAPP_NUMBER, sqlStepsRepo } from './steps.js';

export { TOOL_ID, META_CLOUD_ID, TWILIO_ID, DIALOG360_ID };
export { MESSAGE_FAILED, MESSAGE_RECEIVED, WEBHOOK_SLUGS } from './flow.js';

/** The recommended provider. */
export const PROVIDER_ID = META_CLOUD_ID;

const PersonId = z.uuid();
const TemplateName = z.string().regex(/^[a-z0-9_]{1,512}$/, 'lowercase letters, digits and underscores');
const Language = z.string().regex(/^[a-z]{2,3}(_[A-Za-z]{2,4})?$/, 'a language code such as en or en_US');
const TemplateStatusEnum = z.enum(['pending', 'approved', 'rejected', 'paused', 'disabled']);

export const StatusInput = z.object({}).strict();
export const StatusOutput = z.object({
  state: z.enum(['ok', 'idle', 'attention']),
  message: z.string(),
  businessNumber: z.string().nullable(),
  approvedTemplates: z.number().int(),
  pendingTemplates: z.number().int(),
  rejectedTemplates: z.number().int(),
});

const TemplateView = z.object({
  id: z.string(),
  name: z.string(),
  language: z.string(),
  category: z.string(),
  status: TemplateStatusEnum,
  statusReason: z.string().nullable(),
  updatedAt: z.date(),
});
export const TemplatesListInput = z.object({ limit: z.number().int().min(1).max(500).default(200) }).strict();
export const TemplatesListOutput = z.object({ rows: z.array(TemplateView) });

export const TemplatesSaveInput = z
  .object({
    name: TemplateName,
    language: Language,
    category: z.enum(['marketing', 'utility', 'authentication']).default('utility'),
    body: z.string().max(1024).default(''),
    /** For providers without template webhooks: the status shown in the provider's console. */
    status: TemplateStatusEnum.optional(),
  })
  .strict();
export const TemplatesSaveOutput = TemplateView;

export const ThreadsListInput = z.object({ limit: z.number().int().min(1).max(200).default(50) }).strict();
export const ThreadsListOutput = z.object({
  rows: z.array(
    z.object({
      contactId: z.string(),
      phone: z.string(),
      personId: z.string().nullable(),
      lastInboundAt: z.date(),
      window: z.enum(['open', 'closed']),
      lastMessage: z.string(),
      messages: z.number().int(),
    }),
  ),
});

export const MessagesListInput = z.object({ personId: PersonId, limit: z.number().int().min(1).max(200).default(50) }).strict();
export const MessagesListOutput = z.object({
  rows: z.array(
    z.object({ id: z.string(), direction: z.literal('in'), body: z.string(), receivedAt: z.date(), provider: z.string(), phone: z.string() }),
  ),
});

export const SendInput = z
  .object({
    personId: PersonId,
    purpose: z.enum(['marketing', 'service', 'requested_reply']),
    text: z.string().min(1).max(4096).optional(),
    template: z.object({ name: TemplateName, language: Language }).strict().optional(),
    contactPointId: z.uuid().optional(),
    maxCostMicros: z.number().int().min(0).optional(),
  })
  .strict()
  .refine((v) => (v.text === undefined) !== (v.template === undefined), { message: 'give either text or template', path: ['text'] });
export const SendOutput = z.object({ dispatchId: z.string(), state: z.string() });

// --- Inbox channel (`inbox.channels[]` in tool.json): threads, messages, reply, link, unlink ---

/** Why a thread cannot be answered by text, in the words the Inbox shows. */
export const REPLY_REASONS = {
  notLinked: 'This chat is not linked to a contact yet.',
  window: 'More than 24 hours since their last message. Send an approved template instead.',
  otherOwner: 'This number belongs to another contact. Link the thread to that contact to reply.',
  numberMissing: 'This number is not saved on the linked contact. Link the thread again to add it.',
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
    body: z.string().trim().min(1).max(4096).optional(),
    templateId: z.string().min(1).max(100).optional(),
    variables: z.array(z.string().max(1024)).max(20).optional(),
    purpose: z.enum(['marketing', 'service', 'requested_reply']).default('requested_reply'),
  })
  .strict()
  .refine((v) => (v.body === undefined) !== (v.templateId === undefined), { message: 'give either body or templateId', path: ['body'] })
  .refine((v) => v.templateId !== undefined || v.variables === undefined, { message: 'variables go with a templateId', path: ['variables'] });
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

/** Whether a thread can be answered with free text now, and if not, why. */
export function canReplyOf(t: InboxThreadRow, now: Date): InboxThread['canReply'] {
  if (t.personId === null) return { ok: false, reason: REPLY_REASONS.notLinked };
  if (t.phoneOwnerId === null) return { ok: false, reason: REPLY_REASONS.numberMissing };
  if (t.phoneOwnerId !== t.personId) return { ok: false, reason: REPLY_REASONS.otherOwner };
  if (now.getTime() - t.lastInboundAt.getTime() >= WINDOW_MS) return { ok: false, reason: REPLY_REASONS.window };
  return { ok: true };
}

export function threadView(t: InboxThreadRow, now: Date): InboxThread {
  return {
    id: t.id,
    personId: t.personId,
    title: t.personName && t.personName.trim() !== '' ? t.personName : t.phone,
    preview: t.lastBody.slice(0, 200),
    lastMessageAt: t.lastMessageAt.toISOString(),
    unread: t.lastDirection === 'in',
    canReply: canReplyOf(t, now),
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
      // pending_approval, approved, sending, held_review: not out yet.
      return { state: 'waiting_approval', note };
  }
}

/** The dispatch states of the outbound rows of a page (a dispatch that cannot be read shows as waiting). */
export async function dispatchStates(ctx: ActionCtx, ids: string[]): Promise<Map<string, DispatchState | null>> {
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

/** Idempotency for a reply: the same request key gives the same dispatch, a new key a new one. */
export function replyOperationId(ctx: ActionCtx, threadId: string): string | undefined {
  if (!ctx.idempotencyKey) return undefined;
  return `${TOOL_ID}:reply:${threadId}:${createHash('sha256').update(ctx.idempotencyKey).digest('hex').slice(0, 32)}`;
}

export interface ToolDeps {
  repo?: WhatsAppRepo;
  steps?: StepsRepo;
}

export function createTool(deps: ToolDeps = {}): ToolDef {
  const repo = deps.repo ?? sqlRepo;

  const status = defineAction({
    id: 'whatsapp.status',
    version: 1,
    title: 'WhatsApp status',
    description: 'The business number the webhooks report and how many message templates Meta approved, has pending or rejected.',
    input: StatusInput,
    output: StatusOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx) {
      const [businessNumber, templates] = await Promise.all([repo.businessNumber(ctx.tx), repo.listTemplates(ctx.tx, 500)]);
      const count = (s: string) => templates.filter((t) => t.status === s).length;
      const approved = count('approved');
      const pending = count('pending');
      const rejected = count('rejected');
      const state = approved > 0 ? (rejected > 0 ? 'attention' : 'ok') : rejected > 0 ? 'attention' : 'idle';
      const number = businessNumber ? `Number ${businessNumber}. ` : 'No message received yet, so the number is not known. ';
      const message =
        `${number}${approved} approved template${approved === 1 ? '' : 's'}, ${pending} pending, ${rejected} rejected. ` +
        'Outside 24 hours after a contact last wrote, only an approved template can be sent.';
      return { state, message, businessNumber, approvedTemplates: approved, pendingTemplates: pending, rejectedTemplates: rejected };
    },
  });

  const templatesList = defineAction({
    id: 'whatsapp.templates.list',
    version: 1,
    title: 'WhatsApp templates',
    description: 'Lists the message templates with their review status at Meta.',
    input: TemplatesListInput,
    output: TemplatesListOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.listTemplates(ctx.tx, input.limit);
      return { rows: rows.map(({ body: _b, ...t }) => t) };
    },
  });

  const templatesSave = defineAction({
    id: 'whatsapp.templates.save',
    version: 1,
    title: 'Save WhatsApp template',
    description:
      'Records a message template created in the provider console (name, language, text). Its status follows Meta webhooks; set it by hand only for providers without them.',
    input: TemplatesSaveInput,
    output: TemplatesSaveOutput,
    effects: ['write'],
    permissions: ['modules:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const { body: _b, ...t } = await repo.upsertTemplate(ctx.tx, input);
      return t;
    },
  });

  const threadsList = defineAction({
    id: 'whatsapp.threads.list',
    version: 1,
    title: 'WhatsApp conversations',
    description: 'Inbound WhatsApp conversations, newest first, with whether the 24-hour window is still open.',
    input: ThreadsListInput,
    output: ThreadsListOutput,
    effects: ['read'],
    permissions: ['messages:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.listThreads(ctx.tx, input.limit, ctx.now());
      return { rows: rows.map(({ windowOpen, ...r }) => ({ ...r, window: windowOpen ? ('open' as const) : ('closed' as const) })) };
    },
  });

  const messagesList = defineAction({
    id: 'whatsapp.messages.list',
    version: 1,
    title: 'WhatsApp messages',
    description: "A person's inbound WhatsApp messages, newest first.",
    input: MessagesListInput,
    output: MessagesListOutput,
    effects: ['read'],
    permissions: ['messages:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.listMessages(ctx.tx, input);
      return { rows: rows.map((r) => ({ id: r.id, direction: r.direction, body: r.body, receivedAt: r.receivedAt, provider: r.provider, phone: r.phone })) };
    },
  });

  const send = defineAction({
    id: 'whatsapp.send',
    version: 1,
    title: 'Send WhatsApp message',
    description:
      'Queues a WhatsApp message (text, or an approved template) for a person through core. The outbound gate checks permission, suppression and the 24-hour window, at creation and again at send. A person approves it first, unless the workspace\'s approval mode lets an owner\'s assistant send single messages (ask_launches, within_limits): then it is sent without a ticket, its price reserved at send against the spending limit.',
    input: SendInput,
    output: SendOutput,
    effects: ['write', 'spend'],
    permissions: ['messages:draft'],
    idempotent: true,
    async handler(ctx: ActionCtx, input) {
      let text: string;
      if (input.template) {
        const t = await repo.template(ctx.tx, input.template.name, input.template.language);
        if (!t) throw new ZtrError('not_found', `template "${input.template.name}" (${input.template.language}) is not recorded`);
        if (t.status !== 'approved') {
          throw new ZtrError('blocked_by_policy', `template "${t.name}" is ${t.status}: only an approved template can be sent`, {
            reason: 'template_not_approved',
          });
        }
        text = templateBody(t.name, t.language);
      } else {
        text = input.text!;
        if (parseTemplateBody(text)) throw new ZtrError('invalid_input', 'use `template` to send a template', { fields: ['text'] });
      }
      // The only way out: core's channel dispatch (gate + approval, by a person or the approval mode + the transport).
      return ctx.run<Record<string, unknown>, { dispatchId: string; state: string }>('dispatch.channel.create', {
        channel: 'whatsapp',
        personId: input.personId,
        purpose: input.purpose,
        text,
        ...(input.contactPointId ? { contactPointId: input.contactPointId } : {}),
        ...(input.maxCostMicros !== undefined ? { maxCostMicros: input.maxCostMicros } : {}),
      });
    },
  });

  const notFound = () => new ZtrError('not_found', 'thread not found');

  const inboxThreads = defineAction({
    id: 'whatsapp.inbox.threads',
    version: 1,
    title: 'WhatsApp inbox threads',
    description:
      'WhatsApp threads, newest message first: one per number that wrote in, with whether it waits for an answer (its newest message is inbound) and whether a free-text reply is possible now.',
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
        threads: rows.map((r) => threadView(r, ctx.now())),
        nextCursor: rows.length === PAGE && last ? encodeCursor({ at: last.lastMessageAt, id: last.id }) : null,
      };
    },
  });

  const inboxMessages = defineAction({
    id: 'whatsapp.inbox.messages',
    version: 1,
    title: 'WhatsApp inbox messages',
    description: "One WhatsApp thread and its messages, oldest first; a reply sent from here shows its dispatch's state (waiting for approval, sent, failed with the reason).",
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
        thread: threadView(t, ctx.now()),
        messages: rows.reverse().map((r) => ({
          id: r.id,
          direction: r.direction,
          at: r.at.toISOString(),
          body: r.body,
          ...(r.direction === 'in'
            ? { state: 'received' as const, note: null }
            : r.undelivered !== null
              ? { state: 'failed' as const, note: r.undelivered }
              : outboundState(states.get(r.dispatchId ?? '') ?? null)),
        })),
        nextCursor: rows.length === PAGE && oldest ? encodeCursor({ at: oldest.at, id: oldest.id }) : null,
      };
    },
  });

  const inboxReply = defineAction({
    id: 'whatsapp.inbox.reply',
    version: 1,
    title: 'Reply on WhatsApp',
    description:
      'Answers a linked WhatsApp thread with text, or with an approved template (outside the 24-hour window). It only drafts: core creates a dispatch that the outbound gate checks, at creation and again at send. A person approves it first, unless the workspace\'s approval mode lets an owner\'s assistant send single messages (ask_launches, within_limits).',
    input: InboxReplyInput,
    output: InboxReplyOutput,
    effects: ['write', 'spend'],
    permissions: ['messages:draft'],
    idempotent: true,
    async handler(ctx: ActionCtx, input) {
      const t = await repo.inboxThread(ctx.tx, input.threadId);
      if (!t) throw notFound();
      if (t.personId === null) throw new ZtrError('invalid_input', REPLY_REASONS.notLinked, { reason: 'not_linked' });
      if (t.phoneOwnerId !== t.personId || t.phoneContactPointId === null) {
        throw new ZtrError('conflict', t.phoneOwnerId === null ? REPLY_REASONS.numberMissing : REPLY_REASONS.otherOwner, { reason: 'number_not_on_contact' });
      }
      let text: string;
      let shown: string;
      if (input.templateId !== undefined) {
        const tpl = await repo.templateById(ctx.tx, input.templateId);
        if (!tpl) throw new ZtrError('not_found', 'template not found');
        if (tpl.status !== 'approved') {
          throw new ZtrError('blocked_by_policy', `template "${tpl.name}" is ${tpl.status}: only an approved template can be sent`, { reason: 'template_not_approved' });
        }
        if ((input.variables ?? []).some((v) => v.trim() !== '')) {
          throw new ZtrError('invalid_input', 'templates with variables cannot be sent from here yet: choose a template without variables', { fields: ['variables'] });
        }
        text = templateBody(tpl.name, tpl.language);
        shown = tpl.body.trim() !== '' ? tpl.body : `Template ${tpl.name} (${tpl.language})`;
      } else {
        text = input.body!;
        if (parseTemplateBody(text)) throw new ZtrError('invalid_input', 'use templateId to send a template', { fields: ['body'] });
        shown = text;
      }
      const operationId = replyOperationId(ctx, t.id);
      // The only way out: core's channel dispatch (gate + approval, by a person or the approval mode + the transport).
      const d = await ctx.run<Record<string, unknown>, { dispatchId: string; state: string }>('dispatch.channel.create', {
        channel: 'whatsapp',
        personId: t.personId,
        contactPointId: t.phoneContactPointId,
        purpose: input.purpose,
        text,
        ...(operationId ? { operationId } : {}),
      });
      await repo.recordOutbound(ctx.tx, { contactId: t.id, personId: t.personId, dispatchId: d.dispatchId, body: shown, at: ctx.now() });
      return { dispatchId: d.dispatchId, state: d.state };
    },
  });

  const inboxLink = defineAction({
    id: 'whatsapp.inbox.link',
    version: 1,
    title: 'Link WhatsApp thread to contact',
    description:
      'Links a WhatsApp thread to the contact a person picked (never by name) and saves the number on them. When the number already belongs to another contact, it answers needsConfirm with the candidates and links only with confirm: true.',
    input: InboxLinkInput,
    output: InboxLinkOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      const t = await repo.inboxThread(ctx.tx, input.threadId);
      if (!t) throw notFound();
      if (!(await repo.personLive(ctx.tx, input.personId))) throw new ZtrError('not_found', 'person not found');
      const candidates = [...new Set([input.personId, ...(await repo.phoneOwners(ctx.tx, t.phone))])];
      if (candidates.length > 1 && input.confirm !== true) return { needsConfirm: { personIds: candidates } };
      await repo.linkThread(ctx.tx, t.id, input.personId);
      return { linked: true as const };
    },
  });

  const inboxUnlink = defineAction({
    id: 'whatsapp.inbox.unlink',
    version: 1,
    title: 'Unlink WhatsApp thread',
    description:
      'Undoes a thread link: the thread shows as not linked, and the number is removed from the contact only when the link added it. A number the contact had before stays.',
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
    actions: [status, templatesList, templatesSave, threadsList, messagesList, send, inboxThreads, inboxMessages, inboxReply, inboxLink, inboxUnlink, ...whatsappStepActions(repo, deps.steps)],
    providers: {
      [META_CLOUD_ID]: createMetaCloudProvider(),
      [TWILIO_ID]: createTwilioProvider(),
      [DIALOG360_ID]: createDialog360Provider(),
    },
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
