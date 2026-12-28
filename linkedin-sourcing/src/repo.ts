// Database access of the post-engagers source (`tool_linkedin_sourcing.engager_run` and
// `.engager`). Tool code runs in-process on the action's ztr_app transaction, so every statement
// is scoped by RLS.
import { sql } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import type { PeopleSearchEngagement } from '@ztr/sdk';

export type RunStatus = 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'stopped_cost_cap';
export type EngagerKind = 'comments' | 'reactions' | 'both';

/** One provider job of a search (a search for `both` has two: comments, then reactions). */
export interface EngagerJob {
  kind: 'comments' | 'reactions';
  externalId: string;
  nextOffset: number;
  /** The provider's cost so far for this job, in micro-USD. */
  costMicros: number;
  /** Set once the job reached a final state and every row was read. */
  done: boolean;
  /**
   * Set (ISO time) before a priced page is fetched, in a transaction of its own, and
   * cleared with that page's rows. Still set after 5 minutes: the page was paid for and lost.
   */
  fetchingAt?: string | null;
  /** When the refresh job last read a page of it (ISO time): open jobs take turns. */
  polledAt?: string | null;
  /** Why the job failed (kept until the whole search finishes). */
  failed?: string | null;
}

export interface EngagerRunRow {
  id: string;
  providerId: string | null;
  postUrls: string[];
  kind: EngagerKind;
  maxItems: number;
  profileDetails: boolean;
  status: RunStatus;
  jobs: EngagerJob[];
  costMicros: number;
  capMicros: number | null;
  itemCount: number;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EngagerRow {
  id: string;
  runId: string;
  externalId: string;
  name: string;
  title: string | null;
  company: string | null;
  linkedinUrl: string;
  engagement: PeopleSearchEngagement;
  importedPersonId: string | null;
  importedAt: Date | null;
}

export interface NewEngager {
  externalId: string;
  name: string;
  title?: string | undefined;
  company?: string | undefined;
  linkedinUrl: string;
  engagement: PeopleSearchEngagement;
}

export interface RunUpdate {
  status: RunStatus;
  jobs: EngagerJob[];
  costMicros: number;
  itemCount: number;
  error: string | null;
  updatedAt: Date;
}

export interface NewRun {
  providerId: string | null;
  postUrls: string[];
  kind: EngagerKind;
  maxItems: number;
  profileDetails: boolean;
  capMicros: number | null;
  jobs: EngagerJob[];
  now: Date;
}

export interface EngagersRepo {
  /** Saved settings of the tool (`maxCostUsdPerRun`) and the default provider id. */
  install(tx: Tx): Promise<{ providerId: string | null; values: Record<string, unknown> | null }>;
  createRun(tx: Tx, r: NewRun): Promise<EngagerRunRow>;
  getRun(tx: Tx, id: string, lock?: boolean): Promise<EngagerRunRow | null>;
  listRuns(tx: Tx, limit: number): Promise<EngagerRunRow[]>;
  /** Updates a search that is still `running` (the guard); false when it had already left `running`. */
  updateRun(tx: Tx, id: string, u: RunUpdate): Promise<boolean>;
  /** Ids of `running` searches, least recently moved first (the refresh job's work list). */
  activeRunIds(tx: Tx, limit: number): Promise<string[]>;
  /** Inserts people not seen in this run yet (by external id); returns how many were new. */
  addEngagers(tx: Tx, runId: string, rows: NewEngager[]): Promise<number>;
  listEngagers(tx: Tx, q: { runId?: string | undefined; limit: number; offset?: number }): Promise<EngagerRow[]>;
  /** People of a run with the given ids; ids of other runs are left out. */
  engagersByIds(tx: Tx, runId: string, ids: string[]): Promise<EngagerRow[]>;
  markImported(tx: Tx, id: string, personId: string, attestation: unknown, now: Date): Promise<void>;
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
/** Raw `tx.execute` returns timestamps as text; the views validate Date objects. */
const date = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)));
const dateOrNull = (v: unknown): Date | null => (v === null || v === undefined ? null : date(v));
const json = <T>(v: unknown, fallback: T): T => {
  if (typeof v === 'string') {
    try {
      return JSON.parse(v) as T;
    } catch {
      return fallback;
    }
  }
  return (v ?? fallback) as T;
};

type RunRaw = {
  id: string;
  provider_id: string | null;
  post_urls: unknown;
  kind: EngagerKind;
  max_items: number;
  profile_details: boolean;
  status: RunStatus;
  jobs: unknown;
  cost_micros: string | number;
  cap_micros: string | number | null;
  item_count: number;
  error: string | null;
  created_at: Date;
  updated_at: Date;
};
const runOf = (r: RunRaw): EngagerRunRow => ({
  id: r.id,
  providerId: r.provider_id,
  postUrls: json<string[]>(r.post_urls, []),
  kind: r.kind,
  maxItems: num(r.max_items),
  profileDetails: r.profile_details === true,
  status: r.status,
  jobs: json<EngagerJob[]>(r.jobs, []),
  costMicros: num(r.cost_micros),
  capMicros: r.cap_micros === null ? null : num(r.cap_micros),
  itemCount: num(r.item_count),
  error: r.error,
  createdAt: date(r.created_at),
  updatedAt: date(r.updated_at),
});

type EngagerRaw = {
  id: string;
  run_id: string;
  external_id: string;
  name: string;
  title: string | null;
  company: string | null;
  linkedin_url: string;
  engagement: unknown;
  imported_person_id: string | null;
  imported_at: Date | null;
};
const engagerOf = (r: EngagerRaw): EngagerRow => ({
  id: r.id,
  runId: r.run_id,
  externalId: r.external_id,
  name: r.name,
  title: r.title,
  company: r.company,
  linkedinUrl: r.linkedin_url,
  engagement: json<PeopleSearchEngagement>(r.engagement, { kind: 'reaction', reactionType: 'LIKE', postUrl: '' }),
  importedPersonId: r.imported_person_id,
  importedAt: dateOrNull(r.imported_at),
});

export const sqlRepo: EngagersRepo = {
  async install(tx) {
    const r = await tx.execute<{ provider_id: string | null; settings: { values?: Record<string, unknown> | null } | null }>(
      sql`select provider_id, settings from public.tool_install where tool_id = 'linkedin-sourcing' limit 1`,
    );
    return { providerId: r.rows[0]?.provider_id ?? null, values: r.rows[0]?.settings?.values ?? null };
  },

  async createRun(tx, r) {
    const res = await tx.execute<RunRaw>(sql`
      insert into tool_linkedin_sourcing.engager_run
        (workspace_id, provider_id, post_urls, kind, max_items, profile_details, status, jobs, cap_micros, created_at, updated_at)
      values (nullif(current_setting('app.workspace_id', true), ''), ${r.providerId}, ${JSON.stringify(r.postUrls)}::jsonb, ${r.kind},
        ${r.maxItems}, ${r.profileDetails}, 'running', ${JSON.stringify(r.jobs)}::jsonb, ${r.capMicros}, ${r.now}, ${r.now})
      returning *`);
    return runOf(res.rows[0]!);
  },

  async getRun(tx, id, lock = false) {
    const res = await tx.execute<RunRaw>(
      lock
        ? sql`select * from tool_linkedin_sourcing.engager_run where id = ${id}::uuid for update`
        : sql`select * from tool_linkedin_sourcing.engager_run where id = ${id}::uuid`,
    );
    return res.rows[0] ? runOf(res.rows[0]) : null;
  },

  async listRuns(tx, limit) {
    const res = await tx.execute<RunRaw>(sql`select * from tool_linkedin_sourcing.engager_run order by created_at desc, id limit ${limit}`);
    return res.rows.map(runOf);
  },

  async updateRun(tx, id, u) {
    const res = await tx.execute(sql`
      update tool_linkedin_sourcing.engager_run set status = ${u.status}, jobs = ${JSON.stringify(u.jobs)}::jsonb,
        cost_micros = ${u.costMicros}, item_count = ${u.itemCount}, error = ${u.error}, updated_at = ${u.updatedAt}
      where id = ${id}::uuid and status = 'running'`);
    return (res.rowCount ?? 0) > 0;
  },

  async activeRunIds(tx, limit) {
    const res = await tx.execute<{ id: string }>(
      sql`select id from tool_linkedin_sourcing.engager_run where status = 'running' order by updated_at, id limit ${limit}`,
    );
    return res.rows.map((r) => r.id);
  },

  async addEngagers(tx, runId, rows) {
    let added = 0;
    for (const e of rows) {
      const res = await tx.execute<{ id: string }>(sql`
        insert into tool_linkedin_sourcing.engager (workspace_id, run_id, external_id, name, title, company, linkedin_url, engagement)
        values (nullif(current_setting('app.workspace_id', true), ''), ${runId}::uuid, ${e.externalId}, ${e.name}, ${e.title ?? null},
          ${e.company ?? null}, ${e.linkedinUrl}, ${JSON.stringify(e.engagement)}::jsonb)
        on conflict (workspace_id, run_id, external_id) do nothing
        returning id`);
      added += res.rows.length;
    }
    return added;
  },

  async listEngagers(tx, q) {
    const offset = q.offset ?? 0;
    const res = q.runId
      ? await tx.execute<EngagerRaw>(sql`select * from tool_linkedin_sourcing.engager where run_id = ${q.runId}::uuid order by created_at, seq limit ${q.limit} offset ${offset}`)
      : await tx.execute<EngagerRaw>(sql`select * from tool_linkedin_sourcing.engager order by created_at desc, seq desc limit ${q.limit} offset ${offset}`);
    return res.rows.map(engagerOf);
  },

  async engagersByIds(tx, runId, ids) {
    if (ids.length === 0) return [];
    const res = await tx.execute<EngagerRaw>(sql`
      select * from tool_linkedin_sourcing.engager where run_id = ${runId}::uuid
        and id in (${sql.join(ids.map((x) => sql`${x}::uuid`), sql`, `)})
      order by created_at, seq`);
    return res.rows.map(engagerOf);
  },

  async markImported(tx, id, personId, attestation, now) {
    await tx.execute(sql`
      update tool_linkedin_sourcing.engager set imported_person_id = ${personId}::uuid, imported_at = ${now},
        attestation = ${JSON.stringify(attestation)}::jsonb
      where id = ${id}::uuid`);
  },
};

// ---- privacy (core calls these through the tool's exportPerson / purgePerson hooks) ----------

/** Engagements saved as `personId`, as stored (for a privacy export). */
export async function exportPersonRows(tx: Tx, personId: string): Promise<Record<string, unknown>[]> {
  const res = await tx.execute<Record<string, unknown>>(sql`
    select id, run_id, name, title, company, linkedin_url, engagement, imported_at, created_at
    from tool_linkedin_sourcing.engager where imported_person_id = ${personId}::uuid order by created_at, seq`);
  return res.rows;
}

/**
 * Erasure: blanks what identifies the person in their rows (name, title, company, profile URL,
 * comment text, attestation) and unlinks `imported_person_id`. The rows stay, so a run's counts do
 * not change. Returns how many rows were scrubbed.
 */
export async function erasePersonRows(tx: Tx, personId: string): Promise<number> {
  const res = await tx.execute(sql`
    update tool_linkedin_sourcing.engager
    set name = '', title = null, company = null, linkedin_url = '', engagement = jsonb_build_object('kind', engagement->>'kind'),
        attestation = null, imported_person_id = null
    where imported_person_id = ${personId}::uuid`);
  return res.rowCount ?? 0;
}
