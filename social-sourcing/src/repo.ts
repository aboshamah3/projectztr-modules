// Database access of the tool (`tool_social_sourcing.watch` and `.match`). Tool code runs
// in-process on the action's ztr_app transaction, so every statement is scoped by RLS.
import { sql } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import type { SignalWatchItem } from '@ztr/sdk';

export type WatchStatus = 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'stopped_cost_cap';
export type MatchStatus = 'new' | 'imported' | 'dismissed';

export interface WatchRow {
  id: string;
  name: string;
  keywords: string[];
  sources: string[];
  externalId: string;
  providerId: string | null;
  maxItems: number;
  status: WatchStatus;
  costMicros: number;
  capMicros: number | null;
  nextOffset: number;
  matchCount: number;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface MatchRow {
  id: string;
  watchId: string;
  url: string;
  author: string | null;
  text: string;
  matchedAt: Date;
  status: MatchStatus;
  importedPersonId: string | null;
}

export interface WatchUpdate {
  status: WatchStatus;
  costMicros: number;
  nextOffset: number;
  matchCount: number;
  error: string | null;
  updatedAt: Date;
}

export interface SourcingRepo {
  /** Saved settings of the tool (`maxCostUsdPerRun`) and the active provider id. */
  install(tx: Tx): Promise<{ providerId: string | null; maxCostUsdPerRun: number }>;
  createWatch(
    tx: Tx,
    w: { name: string; keywords: string[]; sources: string[]; externalId: string; providerId: string | null; maxItems: number; capMicros: number | null; now: Date },
  ): Promise<WatchRow>;
  getWatch(tx: Tx, id: string, lock?: boolean): Promise<WatchRow | null>;
  listWatches(tx: Tx, limit: number): Promise<WatchRow[]>;
  /** Inserts matches not seen in this watch yet (by url); returns how many were new. */
  addMatches(tx: Tx, watchId: string, items: SignalWatchItem[]): Promise<number>;
  /** Updates a watch that is still `running` (the guard); false when it had already left `running`. */
  updateWatch(tx: Tx, id: string, u: WatchUpdate): Promise<boolean>;
  /** Ids of `running` watches, least recently moved first (the refresh job's work list). */
  activeWatchIds(tx: Tx, limit: number): Promise<string[]>;
  listMatches(tx: Tx, q: { watchId?: string | undefined; status?: MatchStatus | undefined; limit: number; offset?: number | undefined }): Promise<MatchRow[]>;
  /** The matches of a watch with these ids, whatever their status. */
  matchesByIds(tx: Tx, watchId: string, ids: string[]): Promise<MatchRow[]>;
  /** Matches that are still `new` (all of a watch, or the given ids). */
  matchesToImport(tx: Tx, watchId: string, matchIds: string[] | undefined, limit: number): Promise<MatchRow[]>;
  markImported(tx: Tx, matchId: string, personId: string, attestation: unknown, now: Date): Promise<void>;
  /** Marks `new` matches as dismissed; returns how many changed. */
  dismiss(tx: Tx, matchIds: string[]): Promise<number>;
}

export const DEFAULT_MAX_COST_USD = 5;

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

type WatchRaw = {
  id: string;
  name: string;
  keywords: string[];
  sources: string[];
  external_id: string;
  provider_id: string | null;
  max_items: number;
  status: WatchStatus;
  cost_micros: string | number;
  cap_micros: string | number | null;
  next_offset: number;
  match_count: number;
  error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};
/** A raw `execute` returns timestamps as text; the views (zod `z.date()`) need Date objects. */
const toDate = (v: Date | string): Date => (v instanceof Date ? v : new Date(v));
const watchOf = (r: WatchRaw): WatchRow => ({
  id: r.id,
  name: r.name,
  keywords: r.keywords,
  sources: r.sources,
  externalId: r.external_id,
  providerId: r.provider_id,
  maxItems: num(r.max_items),
  status: r.status,
  costMicros: num(r.cost_micros),
  capMicros: r.cap_micros === null ? null : num(r.cap_micros),
  nextOffset: num(r.next_offset),
  matchCount: num(r.match_count),
  error: r.error,
  createdAt: toDate(r.created_at),
  updatedAt: toDate(r.updated_at),
});

type MatchRaw = {
  id: string;
  watch_id: string;
  url: string;
  author: string | null;
  body: string;
  matched_at: Date | string;
  status: MatchStatus;
  imported_person_id: string | null;
};
const matchOf = (r: MatchRaw): MatchRow => ({
  id: r.id,
  watchId: r.watch_id,
  url: r.url,
  author: r.author,
  text: r.body,
  matchedAt: toDate(r.matched_at),
  status: r.status,
  importedPersonId: r.imported_person_id,
});

const ws = sql`nullif(current_setting('app.workspace_id', true), '')`;

export const sqlRepo: SourcingRepo = {
  async install(tx) {
    const r = await tx.execute<{ provider_id: string | null; settings: { values?: Record<string, unknown> | null } | null }>(
      sql`select provider_id, settings from public.tool_install where tool_id = 'social-sourcing' limit 1`,
    );
    const v = r.rows[0]?.settings?.values?.maxCostUsdPerRun;
    return {
      providerId: r.rows[0]?.provider_id ?? null,
      maxCostUsdPerRun: typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : DEFAULT_MAX_COST_USD,
    };
  },

  async createWatch(tx, w) {
    const res = await tx.execute<WatchRaw>(sql`
      insert into tool_social_sourcing.watch (workspace_id, name, keywords, sources, external_id, provider_id, max_items, status, cap_micros, created_at, updated_at)
      values (${ws}, ${w.name}, ${sql`array[${sql.join(w.keywords.map((k) => sql`${k}`), sql`, `)}]::text[]`},
              ${sql`array[${sql.join(w.sources.map((k) => sql`${k}`), sql`, `)}]::text[]`},
              ${w.externalId}, ${w.providerId}, ${w.maxItems}, 'running', ${w.capMicros}, ${w.now}, ${w.now})
      returning *`);
    return watchOf(res.rows[0]!);
  },

  async getWatch(tx, id, lock = false) {
    const res = await tx.execute<WatchRaw>(lock ? sql`select * from tool_social_sourcing.watch where id = ${id}::uuid for update` : sql`select * from tool_social_sourcing.watch where id = ${id}::uuid`);
    return res.rows[0] ? watchOf(res.rows[0]) : null;
  },

  async listWatches(tx, limit) {
    const res = await tx.execute<WatchRaw>(sql`select * from tool_social_sourcing.watch order by created_at desc, id limit ${limit}`);
    return res.rows.map(watchOf);
  },

  async addMatches(tx, watchId, items) {
    let added = 0;
    for (const m of items) {
      const res = await tx.execute<{ id: string }>(sql`
        insert into tool_social_sourcing.match (workspace_id, watch_id, url, author, body, matched_at)
        values (${ws}, ${watchId}::uuid, ${m.url}, ${m.author ?? null}, ${m.text}, ${m.at}::timestamptz)
        on conflict (workspace_id, watch_id, url) do nothing
        returning id`);
      added += res.rows.length;
    }
    return added;
  },

  async updateWatch(tx, id, u) {
    const res = await tx.execute(sql`
      update tool_social_sourcing.watch set status = ${u.status}, cost_micros = ${u.costMicros}, next_offset = ${u.nextOffset},
        match_count = ${u.matchCount}, error = ${u.error}, updated_at = ${u.updatedAt}
      where id = ${id}::uuid and status = 'running'`);
    return (res.rowCount ?? 0) > 0;
  },
  async activeWatchIds(tx, limit) {
    const res = await tx.execute<{ id: string }>(
      sql`select id from tool_social_sourcing.watch where status = 'running' order by updated_at, id limit ${limit}`,
    );
    return res.rows.map((r) => r.id);
  },


  async listMatches(tx, q) {
    const res = await tx.execute<MatchRaw>(sql`
      select * from tool_social_sourcing.match
       where (${q.watchId ?? null}::uuid is null or watch_id = ${q.watchId ?? null}::uuid)
         and (${q.status ?? null}::text is null or status = ${q.status ?? null}::text)
       order by matched_at desc, id limit ${q.limit} offset ${q.offset ?? 0}`);
    return res.rows.map(matchOf);
  },

  async matchesByIds(tx, watchId, ids) {
    if (ids.length === 0) return [];
    const res = await tx.execute<MatchRaw>(sql`
      select * from tool_social_sourcing.match where watch_id = ${watchId}::uuid
         and id in (${sql.join(ids.map((x) => sql`${x}::uuid`), sql`, `)})`);
    return res.rows.map(matchOf);
  },

  async matchesToImport(tx, watchId, matchIds, limit) {
    const res = matchIds
      ? await tx.execute<MatchRaw>(sql`
          select * from tool_social_sourcing.match where watch_id = ${watchId}::uuid and status = 'new'
            and id in (${sql.join(matchIds.map((x) => sql`${x}::uuid`), sql`, `)})
          order by matched_at desc, id limit ${limit}`)
      : await tx.execute<MatchRaw>(sql`
          select * from tool_social_sourcing.match where watch_id = ${watchId}::uuid and status = 'new' order by matched_at desc, id limit ${limit}`);
    return res.rows.map(matchOf);
  },

  async markImported(tx, matchId, personId, attestation, now) {
    await tx.execute(sql`
      update tool_social_sourcing.match set status = 'imported', imported_person_id = ${personId}::uuid, imported_at = ${now}, attestation = ${JSON.stringify(attestation)}::jsonb
      where id = ${matchId}::uuid`);
  },

  async dismiss(tx, matchIds) {
    const res = await tx.execute(sql`
      update tool_social_sourcing.match set status = 'dismissed'
       where status = 'new' and id in (${sql.join(matchIds.map((x) => sql`${x}::uuid`), sql`, `)})`);
    return res.rowCount ?? 0;
  },
};

// ---- privacy (core calls these through the tool's exportPerson / purgePerson hooks) ----------

/** Matches imported as `personId`, as stored (for a privacy export). */
export async function exportPersonRows(tx: Tx, personId: string): Promise<Record<string, unknown>[]> {
  const res = await tx.execute<Record<string, unknown>>(sql`
    select id, watch_id, url, author, body, matched_at, status, imported_at, created_at
    from tool_social_sourcing.match where imported_person_id = ${personId}::uuid order by created_at`);
  return res.rows;
}

/**
 * Erasure: blanks what identifies the person in their matches (post URL, author, text,
 * attestation) and unlinks `imported_person_id`. The rows stay, so a watch's counts do not change;
 * the URL becomes `erased:<id>` because it is part of the per-watch dedupe key.
 */
export async function erasePersonRows(tx: Tx, personId: string): Promise<number> {
  const res = await tx.execute(sql`
    update tool_social_sourcing.match
    set url = 'erased:' || id::text, author = null, body = '', attestation = null, imported_person_id = null
    where imported_person_id = ${personId}::uuid`);
  return res.rowCount ?? 0;
}
