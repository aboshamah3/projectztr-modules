// Database access of the linkedin-outreach tool. Tool code runs in-process on a ztr_app
// transaction with `app.workspace_id` set, so RLS scopes every statement (the tool's `task` table
// and the core tables read here: person, tool_kv).
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import { TOOL_ID } from './common.js';
import { OUTBOX_ADD, OUTBOX_DONE, type OutboxAdd } from './provider.js';

export type TaskStatus = 'open' | 'done' | 'skipped';

export interface TaskRow {
  id: string;
  personId: string;
  personName: string | null;
  kind: string;
  status: TaskStatus;
  dueAt: Date;
  note: string | null;
  source: 'manual' | 'capability';
  completedAt: Date | null;
  createdAt: Date;
}

export interface TaskRepo {
  /** Moves task.queue@1 capability calls (tool store `outbox:*`) into the task table. */
  drainOutbox(tx: Tx): Promise<number>;
  /** Inserts a task; null when the person is not in this workspace (or erased). */
  add(tx: Tx, t: OutboxAdd & { id?: string; source: 'manual' | 'capability' }): Promise<string | null>;
  get(tx: Tx, id: string): Promise<TaskRow | null>;
  /** Marks an open task done or skipped; false when it is unknown or not open. */
  complete(tx: Tx, id: string, status: 'done' | 'skipped', at: Date): Promise<boolean>;
  list(tx: Tx, q: { status?: TaskStatus; dueBefore?: Date; kind?: string; excludeKind?: string; limit: number }): Promise<TaskRow[]>;
  /** Tasks of `kind` marked done since `since`. */
  doneSince(tx: Tx, kind: string, since: Date): Promise<number>;
  /** Every task of a person (privacy export). */
  forPerson(tx: Tx, personId: string): Promise<TaskRow[]>;
  /** Deletes a person's tasks (privacy erasure); returns how many. */
  purgePerson(tx: Tx, personId: string): Promise<number>;
}

type Rows<T> = { rows: T[]; rowCount?: number | null };
const exec = <T>(tx: Tx, text: SQL) => tx.execute(text) as unknown as Promise<Rows<T>>;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type TaskDb = {
  id: string;
  person_id: string;
  person_name: string | null;
  kind: string;
  status: TaskStatus;
  due_at: Date | string;
  note: string | null;
  source: 'manual' | 'capability';
  completed_at: Date | string | null;
  created_at: Date | string;
};
const toRow = (x: TaskDb): TaskRow => ({
  id: x.id,
  personId: x.person_id,
  personName: x.person_name,
  kind: x.kind,
  status: x.status,
  dueAt: new Date(x.due_at),
  note: x.note,
  source: x.source,
  completedAt: x.completed_at === null ? null : new Date(x.completed_at),
  createdAt: new Date(x.created_at),
});

const COLS = sql`t.id, t.person_id, p.display_name as person_name, t.kind, t.status, t.due_at, t.note, t.source, t.completed_at, t.created_at`;
const FROM = sql`tool_linkedin_outreach.task t left join public.person p on p.id = t.person_id`;

export const sqlRepo: TaskRepo = {
  async drainOutbox(tx) {
    const r = await exec<{ key: string; value: unknown }>(
      tx,
      sql`select key, value from public.tool_kv where tool_id = ${TOOL_ID} and key like 'outbox:%' order by created_at, key for update`,
    );
    let n = 0;
    // Adds first, then completions (a capability may enqueue and complete in one transaction).
    const rows = [...r.rows].sort((a, b) => Number(b.key.startsWith(OUTBOX_ADD)) - Number(a.key.startsWith(OUTBOX_ADD)));
    for (const { key, value } of rows) {
      if (key.startsWith(OUTBOX_ADD)) {
        const id = key.slice(OUTBOX_ADD.length);
        const v = value as OutboxAdd;
        if (UUID_RE.test(id) && v && typeof v === 'object') {
          await sqlRepo.add(tx, { id, personId: v.personId, kind: v.kind, dueAt: v.dueAt, note: v.note ?? null, source: 'capability' });
          n++;
        }
      } else if (key.startsWith(OUTBOX_DONE)) {
        const id = key.slice(OUTBOX_DONE.length);
        const at = new Date((value as { at?: string } | null)?.at ?? Date.now());
        if (UUID_RE.test(id)) await sqlRepo.complete(tx, id, 'done', Number.isNaN(at.getTime()) ? new Date() : at);
        n++;
      }
      await exec(tx, sql`delete from public.tool_kv where tool_id = ${TOOL_ID} and key = ${key}`);
    }
    return n;
  },

  async add(tx, t) {
    if (!UUID_RE.test(t.personId)) return null;
    const id = t.id ?? null;
    const r = await exec<{ id: string }>(
      tx,
      sql`insert into tool_linkedin_outreach.task (id, workspace_id, person_id, kind, due_at, note, source)
          select coalesce(${id}::uuid, gen_random_uuid()), p.workspace_id, p.id, ${t.kind}, ${t.dueAt}::timestamptz, ${t.note}, ${t.source}
          from public.person p where p.id = ${t.personId}::uuid and p.erased_at is null
          on conflict (id) do nothing
          returning id`,
    );
    return r.rows[0]?.id ?? (id && (await sqlRepo.get(tx, id)) ? id : null);
  },

  async get(tx, id) {
    if (!UUID_RE.test(id)) return null;
    const r = await exec<TaskDb>(tx, sql`select ${COLS} from ${FROM} where t.id = ${id}::uuid limit 1`);
    return r.rows[0] ? toRow(r.rows[0]) : null;
  },

  async complete(tx, id, status, at) {
    if (!UUID_RE.test(id)) return false;
    const r = await exec<{ id: string }>(
      tx,
      sql`update tool_linkedin_outreach.task set status = ${status}, completed_at = ${at.toISOString()}::timestamptz, updated_at = now()
          where id = ${id}::uuid and status = 'open' returning id`,
    );
    return r.rows.length > 0;
  },

  async list(tx, q) {
    const where: SQL[] = [];
    if (q.status) where.push(sql`t.status = ${q.status}`);
    if (q.dueBefore) where.push(sql`t.due_at <= ${q.dueBefore.toISOString()}::timestamptz`);
    if (q.kind) where.push(sql`t.kind = ${q.kind}`);
    if (q.excludeKind) where.push(sql`t.kind <> ${q.excludeKind}`);
    const w = where.length ? sql`where ${sql.join(where, sql` and `)}` : sql``;
    const r = await exec<TaskDb>(tx, sql`select ${COLS} from ${FROM} ${w} order by t.due_at, t.created_at, t.id limit ${q.limit}`);
    return r.rows.map(toRow);
  },

  async doneSince(tx, kind, since) {
    const r = await exec<{ n: number | string }>(
      tx,
      sql`select count(*)::int as n from tool_linkedin_outreach.task where kind = ${kind} and status = 'done' and completed_at >= ${since.toISOString()}::timestamptz`,
    );
    return Number(r.rows[0]?.n ?? 0);
  },

  async forPerson(tx, personId) {
    if (!UUID_RE.test(personId)) return [];
    const r = await exec<TaskDb>(tx, sql`select ${COLS} from ${FROM} where t.person_id = ${personId}::uuid order by t.created_at, t.id`);
    return r.rows.map(toRow);
  },

  async purgePerson(tx, personId) {
    if (!UUID_RE.test(personId)) return 0;
    const r = await exec<{ id: string }>(tx, sql`delete from tool_linkedin_outreach.task where person_id = ${personId}::uuid returning id`);
    return r.rows.length;
  },
};
