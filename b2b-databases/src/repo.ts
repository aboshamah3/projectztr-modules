// Database access of the tool (`tool_b2b_databases.search` and `.result`). Tool code runs in-process
// on the action's ztr_app transaction, so every statement is scoped by RLS to the workspace.
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import type { PeopleSearchFilters, PeopleSearchItem } from '@ztr/sdk';
import { parseSettings, type ToolSettings } from './common.js';

export type SearchStatus = 'counted' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'stopped_cost_cap' | 'stopped_at_budget';

export interface SearchRow {
  id: string;
  source: string;
  providerId: string | null;
  filters: PeopleSearchFilters;
  count: number;
  countExact: boolean;
  countCostMicros: number;
  status: SearchStatus;
  externalId: string | null;
  maxItems: number | null;
  confirmedCount: number | null;
  costMicros: number;
  capMicros: number | null;
  nextOffset: number;
  itemCount: number;
  error: string | null;
  /** Set (and committed) before a page whose vendor call bills again when repeated; null once its rows are committed. */
  fetchingAt: Date | null;
  /** The cursor that page was asked for at. */
  fetchingOffset: number | null;
  /** What was counted as spent for pages that may have been billed and lost (an over-count, never an under-count). */
  retryMicros: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ResultRow extends PeopleSearchItem {
  id: string;
  searchId: string;
  /** The provider that found the row (rows older than migration 0002: their search's provider). */
  providerId: string | null;
  importedPersonId: string | null;
  revealedAt: Date | null;
}

export interface Install {
  /** The default connection. */
  providerId: string | null;
  /** The settings of the default connection. */
  settings: ToolSettings;
  /** The stored settings of every connection, by provider id (left out: only the default is known). */
  connections?: Record<string, unknown>;
}

export interface SearchUpdate {
  status: SearchStatus;
  costMicros: number;
  nextOffset: number;
  itemCount: number;
  error: string | null;
  updatedAt: Date;
  /** What was counted for lost pages (kept when absent). */
  retryMicros?: number;
}

export interface SearchRepo {
  install(tx: Tx): Promise<Install>;
  createSearch(
    tx: Tx,
    s: { source: string; providerId: string | null; filters: PeopleSearchFilters; count: number; countExact: boolean; countCostMicros: number; now: Date },
  ): Promise<SearchRow>;
  getSearch(tx: Tx, id: string, lock?: boolean): Promise<SearchRow | null>;
  listSearches(tx: Tx, limit: number): Promise<SearchRow[]>;
  /** Moves a `counted` search to `running`; false when it was not `counted` (already started). */
  markStarted(tx: Tx, id: string, s: { externalId: string; maxItems: number; confirmedCount: number; capMicros: number | null; now: Date }): Promise<boolean>;
  /**
   * Stores a step's outcome and clears the fetching mark. With `fromRunning` only a search that is still
   * `running` is updated; returns whether the row was updated (the guard for a once-only finish event).
   */
  updateSearch(tx: Tx, id: string, u: SearchUpdate, o?: { fromRunning?: boolean }): Promise<boolean>;
  /** Marks the page at `offset` as being fetched (and, for a lost page, what it was counted as). */
  markFetching(tx: Tx, id: string, m: { offset: number; now: Date; costMicros?: number; retryMicros?: number }): Promise<void>;
  /** Running searches the refresh job moves, least recently moved first. */
  activeRuns(tx: Tx, limit: number): Promise<SearchRow[]>;
  /** Inserts results not seen in this search yet, each marked with the provider that found it; returns how many were new. */
  addResults(tx: Tx, searchId: string, items: PeopleSearchItem[], providerId?: string | null): Promise<number>;
  listResults(tx: Tx, q: { searchId?: string | undefined; limit: number; offset?: number }): Promise<ResultRow[]>;
  /** Results of a search with the given ids, saved or not; ids of other searches are left out. */
  resultsByIds(tx: Tx, searchId: string, ids: string[]): Promise<ResultRow[]>;
  /** Results of a search not imported yet (all, or the given ids). */
  toImport(tx: Tx, searchId: string, ids: string[] | undefined, limit: number): Promise<ResultRow[]>;
  markImported(tx: Tx, id: string, personId: string, attestation: unknown, now: Date): Promise<void>;
  /** Imported results of a search (all, or the given ids) whose contact was not revealed yet. */
  toReveal(tx: Tx, searchId: string, ids: string[] | undefined, limit: number): Promise<(ResultRow & { importedPersonId: string })[]>;
  markRevealed(tx: Tx, ids: string[], now: Date): Promise<void>;
}

const n = (v: unknown): number => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
/** Postgres text cannot hold NUL. */
const clean = (v: string | undefined | null): string | null => (v == null ? null : v.replaceAll('\u0000', ''));

export const dedupeKey = (i: PeopleSearchItem): string =>
  createHash('sha256')
    .update(JSON.stringify([i.linkedinUrl?.toLowerCase() ?? '', i.name.toLowerCase(), (i.company ?? '').toLowerCase(), i.domain ?? '']))
    .digest('hex');

type SearchRaw = {
  id: string;
  source: string;
  provider_id: string | null;
  filters: PeopleSearchFilters;
  count: number;
  count_exact: boolean;
  count_cost_micros: string | number;
  status: SearchStatus;
  external_id: string | null;
  max_items: number | null;
  confirmed_count: number | null;
  cost_micros: string | number;
  cap_micros: string | number | null;
  next_offset: number;
  item_count: number;
  error: string | null;
  fetching_at?: Date | string | null;
  fetching_offset?: number | null;
  retry_micros?: string | number | null;
  created_at: Date | string;
  updated_at: Date | string;
};
/** Raw `execute` returns timestamps as text; the views (zod `z.date()`) need Date objects. */
const toDate = (v: Date | string): Date => (v instanceof Date ? v : new Date(v));
const searchOf = (r: SearchRaw): SearchRow => ({
  id: r.id,
  source: r.source,
  providerId: r.provider_id,
  filters: r.filters,
  count: n(r.count),
  countExact: r.count_exact,
  countCostMicros: n(r.count_cost_micros),
  status: r.status,
  externalId: r.external_id,
  maxItems: r.max_items,
  confirmedCount: r.confirmed_count,
  costMicros: n(r.cost_micros),
  capMicros: r.cap_micros === null ? null : n(r.cap_micros),
  nextOffset: n(r.next_offset),
  itemCount: n(r.item_count),
  error: r.error,
  fetchingAt: r.fetching_at == null ? null : toDate(r.fetching_at),
  fetchingOffset: r.fetching_offset == null ? null : n(r.fetching_offset),
  retryMicros: n(r.retry_micros ?? 0),
  createdAt: toDate(r.created_at),
  updatedAt: toDate(r.updated_at),
});

type ResultRaw = {
  id: string;
  search_id: string;
  name: string;
  title: string | null;
  company: string | null;
  domain: string | null;
  linkedin_url: string | null;
  country: string | null;
  provider_id?: string | null;
  search_provider_id?: string | null;
  imported_person_id: string | null;
  revealed_at: Date | string | null;
};
const resultOf = (r: ResultRaw): ResultRow => ({
  id: r.id,
  searchId: r.search_id,
  providerId: r.provider_id ?? r.search_provider_id ?? null,
  name: r.name,
  ...(r.title ? { title: r.title } : {}),
  ...(r.company ? { company: r.company } : {}),
  ...(r.domain ? { domain: r.domain } : {}),
  ...(r.linkedin_url ? { linkedinUrl: r.linkedin_url } : {}),
  ...(r.country ? { country: r.country } : {}),
  importedPersonId: r.imported_person_id,
  revealedAt: r.revealed_at === null ? null : toDate(r.revealed_at),
});

/** A result row with its search's provider, for rows written before they carried their own. */
const RESULT = sql`select r.*, (select s.provider_id from tool_b2b_databases.search s where s.workspace_id = r.workspace_id and s.id = r.search_id) as search_provider_id
  from tool_b2b_databases.result r`;

const uuids = (ids: string[]) => sql.join(ids.map((x) => sql`${x}::uuid`), sql`, `);

export const sqlRepo: SearchRepo = {
  async install(tx) {
    const r = await tx.execute<{ provider_id: string | null; settings: { values?: unknown } | null }>(
      sql`select provider_id, settings from public.tool_install where tool_id = 'b2b-databases' limit 1`,
    );
    const c = await tx.execute<{ provider_id: string; settings: unknown }>(sql`select provider_id, settings from public.tool_connection where tool_id = 'b2b-databases'`);
    return {
      providerId: r.rows[0]?.provider_id ?? null,
      settings: parseSettings(r.rows[0]?.settings?.values),
      connections: Object.fromEntries(c.rows.map((x) => [x.provider_id, x.settings])),
    };
  },

  async createSearch(tx, s) {
    const res = await tx.execute<SearchRaw>(sql`
      insert into tool_b2b_databases.search (workspace_id, source, provider_id, filters, count, count_exact, count_cost_micros, status, created_at, updated_at)
      values (nullif(current_setting('app.workspace_id', true), ''), ${s.source}, ${s.providerId}, ${JSON.stringify(s.filters)}::jsonb,
              ${s.count}, ${s.countExact}, ${s.countCostMicros}, 'counted', ${s.now}, ${s.now})
      returning *`);
    return searchOf(res.rows[0]!);
  },

  async getSearch(tx, id, lock = false) {
    const res = await tx.execute<SearchRaw>(lock ? sql`select * from tool_b2b_databases.search where id = ${id}::uuid for update` : sql`select * from tool_b2b_databases.search where id = ${id}::uuid`);
    return res.rows[0] ? searchOf(res.rows[0]) : null;
  },

  async listSearches(tx, limit) {
    const res = await tx.execute<SearchRaw>(sql`select * from tool_b2b_databases.search order by created_at desc, id limit ${limit}`);
    return res.rows.map(searchOf);
  },

  async markStarted(tx, id, s) {
    const res = await tx.execute<{ id: string }>(sql`
      update tool_b2b_databases.search set status = 'running', external_id = ${s.externalId}, max_items = ${s.maxItems}, confirmed_count = ${s.confirmedCount},
        confirmed_at = ${s.now}, cap_micros = ${s.capMicros}, updated_at = ${s.now}
      where id = ${id}::uuid and status = 'counted' returning id`);
    return res.rows.length === 1;
  },

  async updateSearch(tx, id, u, o = {}) {
    const res = await tx.execute<{ id: string }>(sql`
      update tool_b2b_databases.search set status = ${u.status}, cost_micros = ${u.costMicros}, next_offset = ${u.nextOffset},
        item_count = ${u.itemCount}, error = ${clean(u.error)}, updated_at = ${u.updatedAt},
        retry_micros = coalesce(${u.retryMicros ?? null}::bigint, retry_micros), fetching_at = null, fetching_offset = null
      where id = ${id}::uuid ${o.fromRunning ? sql`and status = 'running'` : sql``}
      returning id`);
    return res.rows.length === 1;
  },

  async markFetching(tx, id, m) {
    await tx.execute(sql`
      update tool_b2b_databases.search set fetching_at = ${m.now}, fetching_offset = ${m.offset}, updated_at = ${m.now},
        cost_micros = coalesce(${m.costMicros ?? null}::bigint, cost_micros), retry_micros = coalesce(${m.retryMicros ?? null}::bigint, retry_micros)
      where id = ${id}::uuid`);
  },

  async activeRuns(tx, limit) {
    const res = await tx.execute<SearchRaw>(sql`
      select * from tool_b2b_databases.search where status = 'running' and external_id is not null
      order by updated_at, created_at, id limit ${limit}`);
    return res.rows.map(searchOf);
  },

  async addResults(tx, searchId, items, providerId = null) {
    let added = 0;
    for (const i of items) {
      const res = await tx.execute<{ id: string }>(sql`
        insert into tool_b2b_databases.result (workspace_id, search_id, dedupe_key, name, title, company, domain, linkedin_url, country, provider_id)
        values (nullif(current_setting('app.workspace_id', true), ''), ${searchId}::uuid, ${dedupeKey(i)}, ${clean(i.name)}, ${clean(i.title)},
                ${clean(i.company)}, ${clean(i.domain)}, ${clean(i.linkedinUrl)}, ${clean(i.country)}, ${providerId})
        on conflict (workspace_id, search_id, dedupe_key) do nothing
        returning id`);
      added += res.rows.length;
    }
    return added;
  },

  async listResults(tx, q) {
    const offset = q.offset ?? 0;
    const res = q.searchId
      ? await tx.execute<ResultRaw>(sql`${RESULT} where r.search_id = ${q.searchId}::uuid order by created_at, id limit ${q.limit} offset ${offset}`)
      : await tx.execute<ResultRaw>(sql`${RESULT} order by r.created_at desc, id limit ${q.limit} offset ${offset}`);
    return res.rows.map(resultOf);
  },

  async resultsByIds(tx, searchId, ids) {
    if (ids.length === 0) return [];
    const res = await tx.execute<ResultRaw>(sql`
      ${RESULT} where r.search_id = ${searchId}::uuid and id in (${uuids(ids)}) order by created_at, id`);
    return res.rows.map(resultOf);
  },

  async toImport(tx, searchId, ids, limit) {
    const res = ids
      ? await tx.execute<ResultRaw>(sql`
          ${RESULT} where r.search_id = ${searchId}::uuid and imported_person_id is null and id in (${uuids(ids)})
          order by created_at, id limit ${limit}`)
      : await tx.execute<ResultRaw>(sql`
          ${RESULT} where r.search_id = ${searchId}::uuid and imported_person_id is null order by created_at, id limit ${limit}`);
    return res.rows.map(resultOf);
  },

  async markImported(tx, id, personId, attestation, now) {
    await tx.execute(sql`
      update tool_b2b_databases.result set imported_person_id = ${personId}::uuid, imported_at = ${now}, attestation = ${JSON.stringify(attestation)}::jsonb
      where id = ${id}::uuid`);
  },

  async toReveal(tx, searchId, ids, limit) {
    const res = ids
      ? await tx.execute<ResultRaw>(sql`
          ${RESULT} where r.search_id = ${searchId}::uuid and imported_person_id is not null and revealed_at is null and id in (${uuids(ids)})
          order by created_at, id limit ${limit}`)
      : await tx.execute<ResultRaw>(sql`
          ${RESULT} where r.search_id = ${searchId}::uuid and imported_person_id is not null and revealed_at is null
          order by created_at, id limit ${limit}`);
    return res.rows.map(resultOf) as (ResultRow & { importedPersonId: string })[];
  },

  async markRevealed(tx, ids, now) {
    if (ids.length === 0) return;
    await tx.execute(sql`update tool_b2b_databases.result set revealed_at = ${now} where id in (${uuids(ids)})`);
  },
};

// ---- privacy (core calls these through the tool's exportPerson / purgePerson hooks) ----------

/** Result rows imported as `personId`, as stored (for a privacy export). */
export async function exportPersonRows(tx: Tx, personId: string): Promise<Record<string, unknown>[]> {
  const res = await tx.execute<Record<string, unknown>>(sql`
    select id, search_id, name, title, company, domain, linkedin_url, country, imported_at, revealed_at, created_at
    from tool_b2b_databases.result where imported_person_id = ${personId}::uuid order by created_at`);
  return res.rows;
}

/**
 * Erasure: blanks what identifies the person in their result rows (name, title, company, domain,
 * LinkedIn URL, country, attestation) and unlinks `imported_person_id`. The rows stay, so a
 * search's counts do not change. Returns how many rows were scrubbed.
 */
export async function erasePersonRows(tx: Tx, personId: string): Promise<number> {
  const res = await tx.execute(sql`
    update tool_b2b_databases.result
    set name = '', title = null, company = null, domain = null, linkedin_url = null, country = null,
        attestation = null, imported_person_id = null
    where imported_person_id = ${personId}::uuid`);
  return res.rowCount ?? 0;
}
