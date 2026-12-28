// Voice tool (`voice`). Outbound AI phone calls from two providers: Retell (recommended) and
// Vapi. Capabilities: `message.send@1` (the transport core's dispatcher uses for channel `voice`)
// and `voice.call@1` (call status only; `start` refuses).
//
// Calling: this tool never dials by itself. `voice.call` puts the AI disclosure line first in
// the script and asks core for a dispatch (`dispatch.channel.create`, channel `voice`); core runs
// the outbound gate (per-channel permission and suppression, quiet hours in the person's timezone,
// caps, budget), waits for a human approval, runs the gate again and only then calls the
// transport's `send`, which refuses any script without the disclosure line first.
//
// Results: Retell's signed webhook (`voice.retell`, verified by core) records the call and its
// transcript; `voice.calls.refresh` reads the status of calls still open (Vapi, missed webhooks).
//
// Every action declared here is also declared in tool.json (`actions[]`, same id and effects).
import { z } from 'zod';
import { ZtrError, defineAction, defineTool, type ActionCtx, type InboxMessage, type InboxThread, type ToolDef, type VoiceCall } from '@ztr/sdk';
import { TOOL_ID, buildScript, callHandle } from './common.js';
import { RETELL_ID, createRetellProvider } from './retell.js';
import { VAPI_ID, createVapiProvider } from './vapi.js';
import { applyResult, onWebhook, resultFromStatus } from './flow.js';
import { sqlRepo, type CallRow, type InboxCallRow, type VoiceRepo } from './repo.js';
import { voiceStepActions, type StepsRepo } from './steps.js';
export { CALL_STEP_WARNING, NO_CONSENT, NO_PHONE, sqlStepsRepo } from './steps.js';

export { TOOL_ID, RETELL_ID, VAPI_ID };
export { CALL_ENDED, WEBHOOK_SLUGS } from './flow.js';

/** The recommended provider. */
export const PROVIDER_ID = RETELL_ID;

/** Calls still open after this long are no longer polled by `voice.calls.refresh`. */
export const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const PersonId = z.uuid();

export const CallInput = z
  .object({
    personId: PersonId,
    purpose: z.enum(['marketing', 'service', 'requested_reply']),
    /** What the AI agent should say and do. The disclosure line is put before it. */
    script: z.string().min(1).max(9000),
    /** Business name spoken in the disclosure line ("… on behalf of <name>."). */
    onBehalfOf: z.string().min(1).max(100).optional(),
    contactPointId: z.uuid().optional(),
    maxCostMicros: z.number().int().min(0).optional(),
  })
  .strict();
export const CallOutput = z.object({ dispatchId: z.string(), state: z.string() });

export const CallsListInput = z.object({ personId: PersonId, limit: z.number().int().min(1).max(200).default(50) }).strict();
const CallView = z.object({
  id: z.string(),
  at: z.date(),
  title: z.string(),
  body: z.string(),
  status: z.string(),
  provider: z.string(),
  durationSecs: z.number().int().nullable(),
  costMicros: z.number().int().nullable(),
});
export const CallsListOutput = z.object({ rows: z.array(CallView) });

export const RefreshInput = z.object({ limit: z.number().int().min(1).max(100).default(25) }).strict();
export const RefreshOutput = z.object({ checked: z.number().int(), finished: z.number().int(), dropped: z.number().int(), errors: z.number().int() });

const STATE_LABEL: Record<string, string> = {
  queued: 'queued',
  ringing: 'ringing',
  in_progress: 'in progress',
  completed: 'completed',
  failed: 'failed',
  no_answer: 'no answer',
  busy: 'busy',
};

function duration(secs: number | null): string {
  if (secs === null) return '';
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return m > 0 ? ` · ${m}m ${s}s` : ` · ${s}s`;
}

export function callView(r: CallRow) {
  return {
    id: r.id,
    at: r.startedAt ?? r.createdAt,
    title: `AI call to ${r.phone} · ${STATE_LABEL[r.status] ?? r.status}${duration(r.durationSecs)}`,
    body: r.transcript ?? '',
    status: r.status,
    provider: r.provider,
    durationSecs: r.durationSecs,
    costMicros: r.costMicros,
  };
}

// --- Inbox channel (`inbox.channels[]` in tool.json): the read-only Calls tab ---

/** Calls are never answered by text. */
export const CALLS_REASON = 'Calls cannot be answered by text. Create a callback task.';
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
export const InboxThreadsInput = z
  .object({ status: z.enum(['needs_reply', 'all']).default('all'), personId: PersonId.optional(), cursor: z.string().max(200).optional() })
  .strict();
export const InboxThreadsOutput = z.object({ threads: z.array(InboxThreadView), nextCursor: z.string().nullable() });
export const InboxMessagesInput = z.object({ threadId: z.string().min(1).max(100), cursor: z.string().max(200).optional() }).strict();
export const InboxMessagesOutput = z.object({ thread: InboxThreadView, messages: z.array(InboxMessageView), nextCursor: z.string().nullable() });

function encodeCursor(p: { at: Date; id: string }): string {
  return Buffer.from(JSON.stringify({ a: p.at.toISOString(), i: p.id })).toString('base64url');
}
function decodeCursor(c: string | undefined): { at: Date; id: string } | null {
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

/** One call as an Inbox thread: who was called, the outcome, never answerable by text. */
export function callThread(r: InboxCallRow): InboxThread {
  const who = r.personName && r.personName.trim() !== '' ? r.personName : r.phone;
  const outcome = `${(STATE_LABEL[r.status] ?? r.status).replace(/^./, (c) => c.toUpperCase())}${duration(r.durationSecs)}`;
  return {
    id: r.id,
    personId: r.personId,
    title: `AI call to ${who}`,
    preview: r.endedReason ? `${outcome} · ${r.endedReason}` : outcome,
    lastMessageAt: r.lastAt.toISOString(),
    unread: false,
    canReply: { ok: false, reason: CALLS_REASON },
  };
}

const SPEAKER = /^\s*(agent|ai|assistant|bot|user|customer|caller|human)\s*:\s?(.*)$/i;
const AGENT = new Set(['agent', 'ai', 'assistant', 'bot']);

/** Transcript turns ("Agent: …" / "User: …" lines) as messages: the person's turns in, the AI's out. */
export function transcriptTurns(transcript: string | null): { direction: 'in' | 'out'; body: string }[] {
  if (!transcript || transcript.trim() === '') return [];
  const turns: { direction: 'in' | 'out'; body: string }[] = [];
  for (const line of transcript.split(/\r?\n/)) {
    const m = SPEAKER.exec(line);
    if (m) turns.push({ direction: AGENT.has(m[1]!.toLowerCase()) ? 'out' : 'in', body: m[2]!.trim() });
    else if (turns.length > 0) turns[turns.length - 1]!.body = `${turns[turns.length - 1]!.body}\n${line}`.trim();
    else if (line.trim() !== '') turns.push({ direction: 'in', body: line.trim() });
  }
  return turns.filter((t) => t.body !== '');
}

export function callMessages(r: InboxCallRow): InboxMessage[] {
  const at = (r.startedAt ?? r.createdAt).toISOString();
  return transcriptTurns(r.transcript).map((t, i) => ({
    id: `${r.id}:${i + 1}`,
    direction: t.direction,
    at,
    body: t.body,
    state: t.direction === 'in' ? ('received' as const) : ('sent' as const),
    note: null,
  }));
}

export interface ToolDeps {
  repo?: VoiceRepo;
  steps?: StepsRepo;
}

export function createTool(deps: ToolDeps = {}): ToolDef {
  const repo = deps.repo ?? sqlRepo;

  const call = defineAction({
    id: 'voice.call',
    version: 1,
    title: 'AI phone call',
    description:
      'Queues an AI phone call to a person through core. The script starts with the AI disclosure line. The outbound gate checks permission, suppression and quiet hours in the person\'s timezone, and a human approves the call (and its spend) before it is placed.',
    input: CallInput,
    output: CallOutput,
    effects: ['write', 'outbound', 'spend'],
    permissions: ['messages:draft'],
    idempotent: true,
    async handler(ctx: ActionCtx, input) {
      const text = buildScript(input.script, input.onBehalfOf);
      if (text.length > 10_000) throw new ZtrError('invalid_input', 'the call script is too long', { fields: ['script'] });
      // The only way out: core's channel dispatch (gate + human approval + the transport).
      return ctx.run<Record<string, unknown>, { dispatchId: string; state: string }>('dispatch.channel.create', {
        channel: 'voice',
        personId: input.personId,
        purpose: input.purpose,
        text,
        ...(input.contactPointId ? { contactPointId: input.contactPointId } : {}),
        ...(input.maxCostMicros !== undefined ? { maxCostMicros: input.maxCostMicros } : {}),
      });
    },
  });

  const callsList = defineAction({
    id: 'voice.calls.list',
    version: 1,
    title: 'AI calls',
    description: "A person's AI phone calls, newest first, with the result and the transcript.",
    input: CallsListInput,
    output: CallsListOutput,
    effects: ['read'],
    permissions: ['messages:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.listCalls(ctx.tx, input);
      return { rows: rows.map(callView) };
    },
  });

  const refresh = defineAction({
    id: 'voice.calls.refresh',
    version: 1,
    title: 'Refresh AI calls',
    description: 'Reads the result of calls that are still open from the provider (for Vapi, or when a webhook was missed) and records it.',
    input: RefreshInput,
    output: RefreshOutput,
    effects: ['write'],
    permissions: ['messages:draft'],
    idempotent: true,
    async handler(ctx, input) {
      const pending = await repo.listPending(ctx.tx, input.limit);
      const out = { checked: 0, finished: 0, dropped: 0, errors: 0 };
      if (pending.length === 0) return out;
      // needs_key (naming the provider and its signupUrl) comes from core when the provider has no key.
      const cap = (await ctx.capability('voice.call@1')) as VoiceCall;
      const now = ctx.now();
      for (const p of pending) {
        if (now.getTime() - new Date(p.at).getTime() > PENDING_MAX_AGE_MS) {
          await repo.clearPending(ctx.tx, p.provider, p.externalId);
          out.dropped++;
          continue;
        }
        out.checked++;
        try {
          // The router serves status for a provider-qualified handle; an entry stored before handles
          // existed is qualified with the provider it was placed on.
          const s = await cap.status(undefined as never, p.handle ?? callHandle(p.provider, p.externalId));
          const r = await applyResult(ctx, repo, resultFromStatus(p, s, now));
          if (r.final) out.finished++;
        } catch (err) {
          if (err instanceof ZtrError || (err as { code?: unknown } | null)?.code) {
            out.errors++;
            continue;
          }
          throw err;
        }
      }
      return out;
    },
  });

  const inboxThreads = defineAction({
    id: 'voice.inbox.threads',
    version: 1,
    title: 'Call threads',
    description:
      'AI calls as read-only threads, newest first: one thread per call with the outcome. Calls are never answered by text, so none waits for a reply (status needs_reply lists none).',
    input: InboxThreadsInput,
    output: InboxThreadsOutput,
    effects: ['read'],
    permissions: ['messages:read'],
    idempotent: true,
    // Reads only this tool's stored rows (and core dispatch.get); runs while the tool is paused.
    storedDataOnly: true,
    async handler(ctx, input) {
      if (input.status === 'needs_reply') return { threads: [], nextCursor: null };
      const rows = await repo.inboxCalls(ctx.tx, { personId: input.personId ?? null, after: decodeCursor(input.cursor), limit: PAGE });
      const last = rows[rows.length - 1];
      return { threads: rows.map(callThread), nextCursor: rows.length === PAGE && last ? encodeCursor({ at: last.lastAt, id: last.id }) : null };
    },
  });

  const inboxMessages = defineAction({
    id: 'voice.inbox.messages',
    version: 1,
    title: 'Call transcript',
    description: "One AI call as a thread and its transcript turns as messages, oldest first (the person's turns inbound, the AI's outbound).",
    input: InboxMessagesInput,
    output: InboxMessagesOutput,
    effects: ['read'],
    permissions: ['messages:read'],
    idempotent: true,
    // Reads only this tool's stored rows (and core dispatch.get); runs while the tool is paused.
    storedDataOnly: true,
    async handler(ctx, input) {
      const r = await repo.inboxCall(ctx.tx, input.threadId);
      if (!r) throw new ZtrError('not_found', 'call not found');
      return { thread: callThread(r), messages: callMessages(r), nextCursor: null };
    },
  });

  return defineTool({
    actions: [call, callsList, refresh, inboxThreads, inboxMessages, ...voiceStepActions(deps.steps)],
    providers: {
      [RETELL_ID]: createRetellProvider(),
      [VAPI_ID]: createVapiProvider(),
    },
    subscribers: {
      'webhook.received': async (ctx: ActionCtx, ev) => {
        await onWebhook(ctx, repo, ev.payload);
      },
    },
    async exportPerson(ctx, personId) {
      return { calls: await repo.listCalls(ctx.tx, { personId, limit: 200 }) };
    },
    async purgePerson(ctx, personId) {
      await repo.purgePerson(ctx.tx, personId);
    },
  });
}

export default createTool();
