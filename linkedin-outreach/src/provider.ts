// The `manual` provider (mode `code`: runs inside the tool, no key, no egress, no account risk).
// Capability: task.queue@1. A person does each LinkedIn step by hand from the task list; nothing is
// sent by the tool. Capability calls get only a ProviderCtx (no database transaction), so they
// write to the tool store (`outbox:*` keys, same transaction as the caller); the tool's actions
// move those entries into the `task` table before they read it (repo.drainOutbox).
import { randomUUID } from 'node:crypto';
import { ZtrError, type ProviderImpl, type TaskQueueInput } from '@ztr/sdk';

export const PROVIDER_ID = 'manual';

export const OUTBOX_ADD = 'outbox:add:';
export const OUTBOX_DONE = 'outbox:done:';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KIND_RE = /^[a-z][a-z_]{0,39}$/;

export interface OutboxAdd {
  personId: string;
  kind: string;
  dueAt: string;
  note: string | null;
}

/** Validates a task.queue@1 input; throws `invalid_input`. */
export function parseTaskInput(i: TaskQueueInput): OutboxAdd {
  if (!UUID_RE.test(i.personId)) throw new ZtrError('invalid_input', 'personId must be a person id (uuid)');
  if (!KIND_RE.test(i.kind)) throw new ZtrError('invalid_input', 'kind must be a short lower-case word such as invite or follow_up');
  const due = new Date(i.dueAt);
  if (Number.isNaN(due.getTime())) throw new ZtrError('invalid_input', 'dueAt must be an ISO 8601 date');
  if (i.note !== undefined && i.note.length > 1000) throw new ZtrError('invalid_input', 'note is at most 1000 characters');
  return { personId: i.personId, kind: i.kind, dueAt: due.toISOString(), note: i.note ?? null };
}

export function createProvider(): ProviderImpl {
  return {
    async check() {
      return { ok: true };
    },
    capabilities: {
      'task.queue@1': {
        async enqueue(ctx, i) {
          const task = parseTaskInput(i);
          const taskId = randomUUID();
          await ctx.store.set(`${OUTBOX_ADD}${taskId}`, task);
          return { taskId };
        },
        async complete(ctx, taskId) {
          if (!UUID_RE.test(taskId)) throw new ZtrError('invalid_input', 'taskId must be a task id (uuid)');
          await ctx.store.set(`${OUTBOX_DONE}${taskId}`, { at: new Date().toISOString() });
        },
      },
    },
  };
}
