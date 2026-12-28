// Database access of the tool (`tool_intent_signals.watch` and `.signal`). Tool code runs
// in-process on the action's ztr_app transaction, so every statement is scoped by RLS. Runtime
// code has no search_path set to the tool schema, so every table name is schema-qualified.
import { sql } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import type { SignalWatchItem } from '@ztr/sdk';
import { DEFAULT_MAX_COST_USD, parseSettings, type ToolSettings, type Source } from './common.js';

export type WatchStatus = 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'stopped_cost_cap';

export interface WatchRow {
  id: string;
  name: string;
  source: Source;
  keywords: string[];
  personId: string | null;
  externalId: string;
  providerId: string | null;
  maxItems: number;
  status: WatchStatus;
  costMicros: number;
  capMicros: number | null;
  nextOffset: number;
  signalCount: number;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SignalRow {
  id: string;
  watchId: string;
  kind: string;
  url: string;
  author: string | null;
  text: string;
  observedAt: Date;
  personId: string | null;
}

export interface WatchUpdate {
  status: WatchStatus;
  costMicros: number;
  nextOffset: number;
  signalCount: number;
  error: string | null;
  updatedAt: Date;
}

export interface SignalsRepo {
  /** Saved settings of the tool and the active provider id. */
  install(tx: Tx): Promise<{ providerId: string | null; settings: ToolSettings }>;
  createWatch(
    tx: Tx,
    w: { name: string; source: Source; keywords: string[]; personId: string | null; externalId: string; providerId: string | null; maxItems: number; capMicros: number | null; now: Date },
  ): Promise<WatchRow>;
  getWatch(tx: Tx, id: string, lock?: boolean): Promise<WatchRow | null>;
  listWatches(tx: Tx, limit: number): Promise<WatchRow[]>;
  /** Inserts signals not seen in this watch yet (by url); returns the new ones. */
  addSignals(tx: Tx, watch: { id: string; kind: string; personId: string | null }, items: SignalWatchItem[]): Promise<SignalRow[]>;
  /** Updates a watch that is still `running` (the guard); false when it had already left `running`. */
  updateWatch(tx: Tx, id: string, u: WatchUpdate): Promise<boolean>;
  /** Ids of `running` watches, least recently moved first (the refresh job's work list). */
  activeWatchIds(tx: Tx, limit: number): Promise<string[]>;
  getSignal(tx: Tx, id: string): Promise<SignalRow | null>;
  listSignals(tx: Tx, q: { personId?: string | undefined; watchId?: string | undefined; unassigned?: boolean | undefined; limit: number; offset?: number | undefined }): Promise<SignalRow[]>;
  attach(tx: Tx, signalId: string, personId: string): Promise<void>;
  purgePerson(tx: Tx, personId: string): Promise<number>;
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

type WatchRaw = {
  id: string;
  name: string;
  source: Source;
  keywords: string[];
  person_id: string | null;
  external_id: string;
  provider_id: string | null;
  max_items: number;
  status: WatchStatus;
  cost_micros: string | number;
  cap_micros: string | number | null;
  next_offset: number;
  signal_count: number;
  error: string | null;
  created_at: Date;
  updated_at: Date;
};
const watchOf = (r: WatchRaw): WatchRow => ({
  id: r.id,
  name: r.name,
  source: r.source,
  keywords: r.keywords,
  personId: r.person_id,
  externalId: r.external_id,
  providerId: r.provider_id,
  maxItems: num(r.max_items),
  status: r.status,
  costMicros: num(r.cost_micros),
  capMicros: r.cap_micros === null ? null : num(r.cap_micros),
  nextOffset: num(r.next_offset),
  signalCount: num(r.signal_count),
  error: r.error,
  createdAt: new Date(r.created_at),
  updatedAt: new Date(r.updated_at),
});

type SignalRaw = {
  id: string;
  watch_id: string;
  kind: string;
  url: string;
  author: string | null;
  body: string;
  observed_at: Date | string;
  person_id: string | null;
};
const signalOf = (r: SignalRaw): SignalRow => ({
  id: r.id,
  watchId: r.watch_id,
  kind: r.kind,
  url: r.url,
  author: r.author,
  text: r.body,
  observedAt: new Date(r.observed_at),
  personId: r.person_id,
});

const ws = sql`nullif(current_setting('app.workspace_id', true), '')`;
const textArray = (a: string[]) => sql`array[${sql.join(a.map((k) => sql`${k}`), sql`, `)}]::text[]`;

export const sqlRepo: SignalsRepo = {
  async install(tx) {
    const r = await tx.execute<{ provider_id: string | null; settings: { values?: Record<string, unknown> | null } | null }>(
      sql`select provider_id, settings from public.tool_install where tool_id = 'intent-signals' limit 1`,
    );
    return { providerId: r.rows[0]?.provider_id ?? null, settings: parseSettings(r.rows[0]?.settings?.values ?? { maxCostUsdPerRun: DEFAULT_MAX_COST_USD }) };
  },

  async createWatch(tx, w) {
    const res = await tx.execute<WatchRaw>(sql`
      insert into tool_intent_signals.watch (workspace_id, name, source, keywords, person_id, external_id, provider_id, max_items, status, cap_micros, created_at, updated_at)
      values (${ws}, ${w.name}, ${w.source}, ${textArray(w.keywords)}, ${w.personId}::uuid, ${w.externalId}, ${w.providerId}, ${w.maxItems}, 'running', ${w.capMicros}, ${w.now}, ${w.now})
      returning *`);
    return watchOf(res.rows[0]!);
  },

  async getWatch(tx, id, lock = false) {
    const res = await tx.execute<WatchRaw>(lock ? sql`select * from tool_intent_signals.watch where id = ${id}::uuid for update` : sql`select * from tool_intent_signals.watch where id = ${id}::uuid`);
    return res.rows[0] ? watchOf(res.rows[0]) : null;
  },

  async listWatches(tx, limit) {
    const res = await tx.execute<WatchRaw>(sql`select * from tool_intent_signals.watch order by created_at desc, id limit ${limit}`);
    return res.rows.map(watchOf);
  },

  async addSignals(tx, watch, items) {
    const added: SignalRow[] = [];
    for (const m of items) {
      const res = await tx.execute<SignalRaw>(sql`
        insert into tool_intent_signals.signal (workspace_id, watch_id, kind, url, author, body, observed_at, person_id)
        values (${ws}, ${watch.id}::uuid, ${watch.kind}, ${m.url}, ${m.author ?? null}, ${m.text}, ${m.at}::timestamptz, ${watch.personId}::uuid)
        on conflict (workspace_id, watch_id, url) do nothing
        returning *`);
      if (res.rows[0]) added.push(signalOf(res.rows[0]));
    }
    return added;
  },

  async updateWatch(tx, id, u) {
    const res = await tx.execute(sql`
      update tool_intent_signals.watch set status = ${u.status}, cost_micros = ${u.costMicros}, next_offset = ${u.nextOffset},
        signal_count = ${u.signalCount}, error = ${u.error}, updated_at = ${u.updatedAt}
      where id = ${id}::uuid and status = 'running'`);
    return (res.rowCount ?? 0) > 0;
  },
  async activeWatchIds(tx, limit) {
    const res = await tx.execute<{ id: string }>(
      sql`select id from tool_intent_signals.watch where status = 'running' order by updated_at, id limit ${limit}`,
    );
    return res.rows.map((r) => r.id);
  },


  async getSignal(tx, id) {
    const res = await tx.execute<SignalRaw>(sql`select * from tool_intent_signals.signal where id = ${id}::uuid`);
    return res.rows[0] ? signalOf(res.rows[0]) : null;
  },

  async listSignals(tx, q) {
    const res = await tx.execute<SignalRaw>(sql`
      select * from tool_intent_signals.signal
       where (${q.personId ?? null}::uuid is null or person_id = ${q.personId ?? null}::uuid)
         and (${q.watchId ?? null}::uuid is null or watch_id = ${q.watchId ?? null}::uuid)
         and (${q.unassigned === true} = false or person_id is null)
       order by observed_at desc, id limit ${q.limit} offset ${q.offset ?? 0}`);
    return res.rows.map(signalOf);
  },

  async attach(tx, signalId, personId) {
    await tx.execute(sql`update tool_intent_signals.signal set person_id = ${personId}::uuid where id = ${signalId}::uuid`);
  },

  async purgePerson(tx, personId) {
    const r = await tx.execute(sql`delete from tool_intent_signals.signal where person_id = ${personId}::uuid`);
    // A watch made for the person goes too (its other signals cascade).
    const w = await tx.execute(sql`delete from tool_intent_signals.watch where person_id = ${personId}::uuid`);
    return (r.rowCount ?? 0) + (w.rowCount ?? 0);
  },
};

export type { ToolSettings };
