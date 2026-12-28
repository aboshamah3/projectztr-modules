// Database access of the tool (`tool_source_google_maps.run` and `.place`). Tool code runs
// in-process on the action's ztr_app transaction, so every statement is scoped by RLS.
import { sql } from 'drizzle-orm';
import type { Tx } from '@ztr/db';

export type RunStatus = 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'stopped_cost_cap';

export interface RunRow {
  id: string;
  externalId: string;
  providerId: string | null;
  query: string;
  location: string | null;
  maxItems: number;
  status: RunStatus;
  costMicros: number;
  capMicros: number | null;
  nextOffset: number;
  itemCount: number;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PlaceRow {
  id: string;
  runId: string;
  externalId: string;
  name: string;
  website: string | null;
  phone: string | null;
  address: string | null;
  country: string | null;
  importedPersonId: string | null;
  /** The organization the place was saved as (null for places imported before version 2). */
  importedOrganizationId: string | null;
  importedAt: Date | null;
}

export interface NewPlace {
  externalId: string;
  name: string;
  website?: string | undefined;
  phone?: string | undefined;
  address?: string | undefined;
  country?: string | undefined;
}

export interface RunUpdate {
  status: RunStatus;
  costMicros: number;
  nextOffset: number;
  itemCount: number;
  error: string | null;
  updatedAt: Date;
}

export interface SourceRepo {
  /** Saved settings of the tool (`maxCostUsdPerRun`) and the active provider id. */
  install(tx: Tx): Promise<{ providerId: string | null; maxCostUsdPerRun: number }>;
  createRun(
    tx: Tx,
    r: { externalId: string; providerId: string | null; query: string; location: string | null; maxItems: number; capMicros: number | null; now: Date },
  ): Promise<RunRow>;
  getRun(tx: Tx, id: string, lock?: boolean): Promise<RunRow | null>;
  listRuns(tx: Tx, limit: number): Promise<RunRow[]>;
  /** Inserts places not seen in this run yet; returns how many were new. */
  addPlaces(tx: Tx, runId: string, places: NewPlace[]): Promise<number>;
  /**
   * Updates a run that is still `running` (the guard). Returns false when the run had
   * already left `running`, so a caller emits `run.finished` only for the change it made.
   */
  updateRun(tx: Tx, id: string, u: RunUpdate): Promise<boolean>;
  /** Ids of `running` runs, least recently moved first (the refresh job's work list). */
  activeRunIds(tx: Tx, limit: number): Promise<string[]>;
  listPlaces(tx: Tx, q: { runId?: string | undefined; limit: number; offset?: number }): Promise<PlaceRow[]>;
  /** Places of a run with the given ids, saved or not; ids of other runs are left out. */
  placesByIds(tx: Tx, runId: string, placeIds: string[]): Promise<PlaceRow[]>;
  markImported(tx: Tx, placeId: string, saved: { personId: string | null; organizationId: string | null }, attestation: unknown, now: Date): Promise<void>;
}

export const DEFAULT_MAX_COST_USD = 5;

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

type RunRaw = {
  id: string;
  external_id: string;
  provider_id: string | null;
  query: string;
  location: string | null;
  max_items: number;
  status: RunStatus;
  cost_micros: string | number;
  cap_micros: string | number | null;
  next_offset: number;
  item_count: number;
  error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};
/** A raw `execute` returns timestamps as text; the views (zod `z.date()`) need Date objects. */
const toDate = (v: Date | string): Date => (v instanceof Date ? v : new Date(v));
const runOf = (r: RunRaw): RunRow => ({
  id: r.id,
  externalId: r.external_id,
  providerId: r.provider_id,
  query: r.query,
  location: r.location,
  maxItems: num(r.max_items),
  status: r.status,
  costMicros: num(r.cost_micros),
  capMicros: r.cap_micros === null ? null : num(r.cap_micros),
  nextOffset: num(r.next_offset),
  itemCount: num(r.item_count),
  error: r.error,
  createdAt: toDate(r.created_at),
  updatedAt: toDate(r.updated_at),
});

type PlaceRaw = {
  id: string;
  run_id: string;
  external_id: string;
  name: string;
  website: string | null;
  phone: string | null;
  address: string | null;
  country: string | null;
  imported_person_id: string | null;
  imported_organization_id: string | null;
  imported_at: Date | string | null;
};
const placeOf = (r: PlaceRaw): PlaceRow => ({
  id: r.id,
  runId: r.run_id,
  externalId: r.external_id,
  name: r.name,
  website: r.website,
  phone: r.phone,
  address: r.address,
  country: r.country,
  importedPersonId: r.imported_person_id,
  importedOrganizationId: r.imported_organization_id ?? null,
  importedAt: r.imported_at === null ? null : toDate(r.imported_at),
});

export const sqlRepo: SourceRepo = {
  async install(tx) {
    const r = await tx.execute<{ provider_id: string | null; settings: { values?: Record<string, unknown> | null } | null }>(
      sql`select provider_id, settings from public.tool_install where tool_id = 'source-google-maps' limit 1`,
    );
    const v = r.rows[0]?.settings?.values?.maxCostUsdPerRun;
    return {
      providerId: r.rows[0]?.provider_id ?? null,
      maxCostUsdPerRun: typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : DEFAULT_MAX_COST_USD,
    };
  },

  async createRun(tx, r) {
    const res = await tx.execute<RunRaw>(sql`
      insert into tool_source_google_maps.run (workspace_id, external_id, provider_id, query, location, max_items, status, cap_micros, created_at, updated_at)
      values (nullif(current_setting('app.workspace_id', true), ''), ${r.externalId}, ${r.providerId}, ${r.query}, ${r.location}, ${r.maxItems}, 'running', ${r.capMicros}, ${r.now}, ${r.now})
      returning *`);
    return runOf(res.rows[0]!);
  },

  async getRun(tx, id, lock = false) {
    const res = await tx.execute<RunRaw>(lock ? sql`select * from tool_source_google_maps.run where id = ${id}::uuid for update` : sql`select * from tool_source_google_maps.run where id = ${id}::uuid`);
    return res.rows[0] ? runOf(res.rows[0]) : null;
  },

  async listRuns(tx, limit) {
    const res = await tx.execute<RunRaw>(sql`select * from tool_source_google_maps.run order by created_at desc, id limit ${limit}`);
    return res.rows.map(runOf);
  },

  async addPlaces(tx, runId, places) {
    let added = 0;
    for (const p of places) {
      const res = await tx.execute<{ id: string }>(sql`
        insert into tool_source_google_maps.place (workspace_id, run_id, external_id, name, website, phone, address, country)
        values (nullif(current_setting('app.workspace_id', true), ''), ${runId}::uuid, ${p.externalId}, ${p.name}, ${p.website ?? null}, ${p.phone ?? null}, ${p.address ?? null}, ${p.country ?? null})
        on conflict (workspace_id, run_id, external_id) do nothing
        returning id`);
      added += res.rows.length;
    }
    return added;
  },

  async updateRun(tx, id, u) {
    const res = await tx.execute(sql`
      update tool_source_google_maps.run set status = ${u.status}, cost_micros = ${u.costMicros}, next_offset = ${u.nextOffset},
        item_count = ${u.itemCount}, error = ${u.error}, updated_at = ${u.updatedAt}
      where id = ${id}::uuid and status = 'running'`);
    return (res.rowCount ?? 0) > 0;
  },

  async activeRunIds(tx, limit) {
    const res = await tx.execute<{ id: string }>(
      sql`select id from tool_source_google_maps.run where status = 'running' order by updated_at, id limit ${limit}`,
    );
    return res.rows.map((r) => r.id);
  },

  async listPlaces(tx, q) {
    const offset = q.offset ?? 0;
    const res = q.runId
      ? await tx.execute<PlaceRaw>(sql`select * from tool_source_google_maps.place where run_id = ${q.runId}::uuid order by created_at, id limit ${q.limit} offset ${offset}`)
      : await tx.execute<PlaceRaw>(sql`select * from tool_source_google_maps.place order by created_at desc, id limit ${q.limit} offset ${offset}`);
    return res.rows.map(placeOf);
  },

  async placesByIds(tx, runId, placeIds) {
    if (placeIds.length === 0) return [];
    const res = await tx.execute<PlaceRaw>(sql`
      select * from tool_source_google_maps.place where run_id = ${runId}::uuid
        and id in (${sql.join(placeIds.map((x) => sql`${x}::uuid`), sql`, `)})
      order by created_at, id`);
    return res.rows.map(placeOf);
  },

  async markImported(tx, placeId, saved, attestation, now) {
    await tx.execute(sql`
      update tool_source_google_maps.place set imported_person_id = ${saved.personId}::uuid, imported_organization_id = ${saved.organizationId}::uuid,
        imported_at = ${now}, attestation = ${JSON.stringify(attestation)}::jsonb
      where id = ${placeId}::uuid`);
  },
};


// ---- privacy (core calls these through the tool's exportPerson / purgePerson hooks) ----------

/** Places imported as `personId`, as stored (for a privacy export). */
export async function exportPersonRows(tx: Tx, personId: string): Promise<Record<string, unknown>[]> {
  const res = await tx.execute<Record<string, unknown>>(sql`
    select id, run_id, external_id, name, website, phone, address, country, imported_at, created_at
    from tool_source_google_maps.place where imported_person_id = ${personId}::uuid order by created_at`);
  return res.rows;
}

/**
 * Erasure: blanks what identifies the person in their places (name, website, phone, address,
 * country, attestation) and unlinks `imported_person_id` and `imported_organization_id`. The rows stay, so a run's counts do not
 * change. Returns how many rows were scrubbed.
 */
export async function erasePersonRows(tx: Tx, personId: string): Promise<number> {
  const res = await tx.execute(sql`
    update tool_source_google_maps.place
    set name = '', website = null, phone = null, address = null, country = null, attestation = null, imported_person_id = null,
        imported_organization_id = null
    where imported_person_id = ${personId}::uuid`);
  return res.rowCount ?? 0;
}
