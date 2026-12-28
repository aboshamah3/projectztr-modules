// LinkedIn outreach tool (`linkedin-outreach`). Recommended: `manual`, a task list a person works
// by hand (no key, no account risk). Alternatives `unipile` and `heyreach` send connection invites
// automatically; both are `risk: high`, so the core refuses them until a person in the workspace
// acknowledged the risk (`tools.acknowledge_risk`). Automated invites leave only through the core:
// `linkedin_outreach.invite` calls `dispatch.channel.create` (outbound gate + a human approval per
// message), and the core then calls the provider's message.send@1 transport, which keeps the daily
// cap of 20 invites. Every action declared here is also declared in tool.json.
import { z } from 'zod';
import { ZtrError, defineAction, defineTool, type ActionCtx, type ToolDef } from '@ztr/sdk';
import { DAILY_INVITE_CAP, INVITE_NOTE_MAX, startOfDay } from './common.js';
import { PROVIDER_ID, createProvider } from './provider.js';
import { HEYREACH_ID, createHeyreachProvider } from './heyreach.js';
import { UNIPILE_ID, createUnipileProvider } from './unipile.js';
import { sqlRepo, type TaskRepo, type TaskRow } from './repo.js';
import { linkedinStepActions, type StepsRepo } from './steps.js';
export { LINKEDIN_STEP_WARNING, NO_LINKEDIN_URL, sqlStepsRepo } from './steps.js';

export { PROVIDER_ID, createProvider } from './provider.js';
export { TOOL_ID, DAILY_INVITE_CAP } from './common.js';

const Uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'an id (uuid)');
export const TaskKind = z.enum(['invite', 'message', 'follow_up', 'visit_profile']);

const TaskView = z.object({
  id: z.string(),
  personId: z.string(),
  personName: z.string().nullable(),
  kind: z.string(),
  status: z.enum(['open', 'done', 'skipped']),
  dueAt: z.date(),
  note: z.string().nullable(),
  source: z.enum(['manual', 'capability']),
  completedAt: z.date().nullable(),
  createdAt: z.date(),
});

export const TaskAddInput = z
  .object({
    personId: Uuid,
    kind: TaskKind,
    /** ISO 8601; default now. */
    dueAt: z.iso.datetime({ offset: true }).optional(),
    note: z.string().max(1000).optional(),
  })
  .strict();
export const TaskAddOutput = z.object({ taskId: z.string() });

export const TaskCompleteInput = z.object({ taskId: Uuid, outcome: z.enum(['done', 'skipped']).default('done') }).strict();
export const TaskCompleteOutput = z.object({ taskId: z.string(), status: z.enum(['done', 'skipped']) });

export const TasksDueInput = z.object({ limit: z.number().int().min(1).max(100).default(50) }).strict();
export const TasksDueOutput = z.object({ items: z.array(TaskView), invitesLeftToday: z.number().int(), dailyInviteCap: z.number().int() });

export const TasksListInput = z
  .object({ status: z.enum(['open', 'done', 'skipped']).optional(), limit: z.number().int().min(1).max(500).default(100) })
  .strict();
export const TasksListOutput = z.object({ items: z.array(TaskView) });

export const InviteInput = z
  .object({
    personId: Uuid,
    note: z.string().trim().min(1).max(INVITE_NOTE_MAX),
    purpose: z.enum(['marketing', 'service', 'requested_reply']).default('marketing'),
    contactPointId: Uuid.optional(),
    operationId: z.string().min(1).max(200).optional(),
  })
  .strict();
export const InviteOutput = z.object({ dispatchId: z.string(), state: z.string() });

export interface ToolDeps {
  repo: TaskRepo;
  steps?: StepsRepo;
}

/**
 * Open invite tasks a person may still do today: 20 minus invites marked done since 00:00 UTC.
 * (Actions get no tool settings; the lower `dailyInviteCap` setting applies to automated sends.)
 */
async function invitesLeft(ctx: ActionCtx, d: ToolDeps): Promise<{ left: number; cap: number }> {
  const cap = DAILY_INVITE_CAP;
  const done = await d.repo.doneSince(ctx.tx, 'invite', startOfDay(ctx.now()));
  return { left: Math.max(0, cap - done), cap };
}

export function createActions(d: ToolDeps) {
  const taskAdd = defineAction({
    id: 'linkedin_outreach.task_add',
    version: 1,
    title: 'Add a LinkedIn task',
    description: 'Adds a LinkedIn step (invite, message, follow-up, visit profile) for a person to the task list. Nothing is sent: a person does it by hand.',
    input: TaskAddInput,
    output: TaskAddOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: false,
    async handler(ctx, i) {
      await d.repo.drainOutbox(ctx.tx);
      const id = await d.repo.add(ctx.tx, {
        personId: i.personId,
        kind: i.kind,
        dueAt: i.dueAt ? new Date(i.dueAt).toISOString() : ctx.now().toISOString(),
        note: i.note ?? null,
        source: 'manual',
      });
      if (!id) throw new ZtrError('not_found', `person "${i.personId}" not found`);
      await ctx.emit('linkedin_outreach.task_added', { taskId: id, personId: i.personId, kind: i.kind });
      return { taskId: id };
    },
  });

  const taskComplete = defineAction({
    id: 'linkedin_outreach.task_complete',
    version: 1,
    title: 'Mark a LinkedIn task done',
    description: `Marks an open task done or skipped. At most ${DAILY_INVITE_CAP} invite tasks can be marked done per day (UTC).`,
    input: TaskCompleteInput,
    output: TaskCompleteOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: false,
    async handler(ctx, i) {
      await d.repo.drainOutbox(ctx.tx);
      const task = await d.repo.get(ctx.tx, i.taskId);
      if (!task) throw new ZtrError('not_found', `task "${i.taskId}" not found`);
      if (task.status !== 'open') throw new ZtrError('conflict', `task "${i.taskId}" is already ${task.status}`);
      if (task.kind === 'invite' && i.outcome === 'done') {
        const { left, cap } = await invitesLeft(ctx, d);
        if (left <= 0) {
          throw new ZtrError('quota_exhausted', `the daily cap of ${cap} LinkedIn invites is reached; do this one tomorrow`, { reason: 'daily_invite_cap', cap });
        }
      }
      if (!(await d.repo.complete(ctx.tx, i.taskId, i.outcome, ctx.now()))) {
        throw new ZtrError('conflict', `task "${i.taskId}" is no longer open`);
      }
      await ctx.emit('linkedin_outreach.task_completed', { taskId: i.taskId, personId: task.personId, kind: task.kind, outcome: i.outcome });
      return { taskId: i.taskId, status: i.outcome };
    },
  });

  const tasksDue = defineAction({
    id: 'linkedin_outreach.tasks_due',
    version: 1,
    title: 'LinkedIn tasks due',
    description: `Open LinkedIn tasks due now. Invite tasks are held back once ${DAILY_INVITE_CAP} invites were done today.`,
    input: TasksDueInput,
    output: TasksDueOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, i) {
      await d.repo.drainOutbox(ctx.tx);
      const now = ctx.now();
      const { left, cap } = await invitesLeft(ctx, d);
      const invites: TaskRow[] = left > 0 ? await d.repo.list(ctx.tx, { status: 'open', dueBefore: now, kind: 'invite', limit: Math.min(left, i.limit) }) : [];
      const others = await d.repo.list(ctx.tx, { status: 'open', dueBefore: now, excludeKind: 'invite', limit: i.limit });
      const items = [...invites, ...others].sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime() || a.id.localeCompare(b.id)).slice(0, i.limit);
      return { items, invitesLeftToday: left, dailyInviteCap: cap };
    },
  });

  const tasksList = defineAction({
    id: 'linkedin_outreach.tasks_list',
    version: 1,
    title: 'LinkedIn task queue',
    description: 'The LinkedIn task list, oldest due first, optionally by status.',
    input: TasksListInput,
    output: TasksListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, i) {
      await d.repo.drainOutbox(ctx.tx);
      return { items: await d.repo.list(ctx.tx, { ...(i.status ? { status: i.status } : {}), limit: i.limit }) };
    },
  });

  const invite = defineAction({
    id: 'linkedin_outreach.invite',
    version: 2,
    title: 'Request a LinkedIn invite',
    description:
      'Automated providers only (Unipile, HeyReach, after a person acknowledged the risk): asks the core to send a connection invite with this note. The core checks permission and suppression, then a person approves the message before it is sent.',
    input: InviteInput,
    output: InviteOutput,
    effects: ['write', 'outbound', 'spend'],
    permissions: ['messages:draft'],
    idempotent: true,
    async handler(ctx, i) {
      // Never calls a provider: the core's dispatch route runs the gate, waits for a human
      // approval, re-runs the gate and only then calls the provider's message.send@1 transport.
      const r = await ctx.run<Record<string, unknown>, { dispatchId: string; state: string }>('dispatch.channel.create', {
        channel: 'linkedin',
        personId: i.personId,
        purpose: i.purpose,
        text: i.note,
        ...(i.contactPointId ? { contactPointId: i.contactPointId } : {}),
        ...(i.operationId ? { operationId: i.operationId } : {}),
      });
      return { dispatchId: r.dispatchId, state: r.state };
    },
  });

  return { taskAdd, taskComplete, tasksDue, tasksList, invite };
}

export function createTool(d: ToolDeps = { repo: sqlRepo }): ToolDef {
  const a = createActions(d);
  return defineTool({
    actions: [a.taskAdd, a.taskComplete, a.tasksDue, a.tasksList, a.invite, ...linkedinStepActions(d.steps)],
    async exportPerson(ctx, personId) {
      return { tasks: await d.repo.forPerson(ctx.tx, personId) };
    },
    async purgePerson(ctx, personId) {
      await d.repo.purgePerson(ctx.tx, personId);
    },
    providers: {
      [PROVIDER_ID]: createProvider(),
      [UNIPILE_ID]: createUnipileProvider(),
      [HEYREACH_ID]: createHeyreachProvider(),
    },
  });
}

export default createTool();
