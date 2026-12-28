// Database access of the enrichment tool. Tool code runs in-process on the action's ztr_app
// transaction, so every statement is scoped by RLS to the workspace.
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import type { KeyValue } from '@ztr/sdk';
import type { EmailStatus } from './common.js';

export interface EnrichmentSettings {
  /** Built-in site extraction through `page.fetch@1` (when the scraping tool is active). */
  siteExtraction: boolean;
  /** How long a cached result is reused; 0 turns the cache off. */
  cacheDays: number;
  /** Alternatives the user enabled, in waterfall order (after the chosen provider). */
  alternatives: string[];
}

export const DEFAULT_SETTINGS: EnrichmentSettings = { siteExtraction: true, cacheDays: 90, alternatives: [] };

export interface InstallInfo {
  /** The chosen (default) provider. */
  providerId: string | null;
  settings: EnrichmentSettings;
  /** The connections core may ask, the chosen one first: another one answers when it is down. */
  connected: string[];
  /** The verification tool's connections, which check the addresses found. */
  verifiers: string[];
  /** The scraping tool's connections, which read the pages of the company website. */
  scrapers: string[];
}

export interface CacheRow {
  email: string | null;
  title: string | null;
  phone: string | null;
  emailStatus: EmailStatus | 'none';
  provider: string;
  confidence: number;
  cachedAt: Date;
}

export interface ProvenanceRow {
  id: string;
  personId: string;
  field: 'email' | 'title' | 'phone';
  value: string;
  provider: string;
  status: EmailStatus;
  confidence: number | null;
  at: Date;
}

export interface UsageRow {
  provider: string;
  costMicros: number;
  units: Record<string, number>;
  runId: string;
}

export type Address = 'found' | 'had' | 'not_found' | 'failed';
export type Verification = EmailStatus | 'skipped';
export type BulkState = 'queued' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled';

/** One bulk find-and-verify run (`enrichment.enrich_bulk` v2). */
export interface BulkRun {
  id: string;
  state: BulkState;
  target: unknown;
  verify: boolean;
  /** The run's limit: min(the user's maximum, the approved maximum). */
  maxMicros: number;
  spentMicros: number;
  selected: number;
  stoppedAtBudget: boolean;
}

export interface BulkOutcome {
  personId: string;
  address: Address;
  verification: Verification;
  skipped: boolean;
}

export interface BulkCounts {
  found: number;
  verified: number;
  skipped: number;
  failed: number;
}

export interface EnrichmentRepo {
  install(tx: Tx): Promise<InstallInfo>;
  cacheGet(tx: Tx, key: string): Promise<CacheRow | null>;
  cachePut(tx: Tx, key: string, personId: string, row: Omit<CacheRow, 'cachedAt'>, at: Date): Promise<void>;
  addProvenance(tx: Tx, rows: Omit<ProvenanceRow, 'id'>[]): Promise<void>;
  provenance(tx: Tx, personId: string, limit: number): Promise<ProvenanceRow[]>;
  /** Sets `contact_point.verification_state` while it is still `unverified`. */
  setEmailState(tx: Tx, contactPointId: string, status: EmailStatus, at: Date): Promise<void>;
  /** One core usage-ledger row for a call to an alternative (the router records the chosen provider's). */
  recordUsage(tx: Tx, u: UsageRow): Promise<void>;
  /** The store of this tool's providers (`ctx.store`), for the alternatives the tool calls itself. */
  store(tx: Tx): KeyValue;
  /** Forgets the unfinished searches (`startAndRead`) that are too old to be read again. */
  dropOldSearches(tx: Tx): Promise<void>;
  /**
   * Erases what is kept about a person, and every unfinished search of the workspace: its key is a fingerprint
   * of a name, which leads back to a person but does not say to whom. Losing one costs a new search at most.
   */
  purgePerson(tx: Tx, personId: string): Promise<number>;
  createRun(tx: Tx, r: { target: unknown; verify: boolean; maxMicros: number }): Promise<string>;
  getRun(tx: Tx, id: string): Promise<BulkRun | null>;
  updateRun(tx: Tx, id: string, patch: Partial<Pick<BulkRun, 'state' | 'spentMicros' | 'selected' | 'stoppedAtBudget'>>): Promise<void>;
  /** Records one finished person of a run (a repeat for the same person is ignored). */
  addOutcome(tx: Tx, runId: string, o: BulkOutcome): Promise<void>;
  /** A run's outcomes in the order they were recorded; `after` is the last outcome id seen. */
  outcomes(tx: Tx, runId: string, after: string | null, limit: number): Promise<(BulkOutcome & { id: string })[]>;
  counts(tx: Tx, runId: string): Promise<BulkCounts>;
  /**
   * Of `personIds`, those an earlier run already finished for this request: an address was found
   * or none exists, and (when `verify`) the address was checked. `neverAsked`: see `doneOf`.
   */
  doneAmong(tx: Tx, personIds: string[], verify: boolean): Promise<Map<string, DoneBefore>>;
}

/** An earlier outcome that leaves nothing to do; `neverAsked`: only because there was nothing to look the person up with. */
export type DoneBefore = Pick<BulkOutcome, 'address' | 'verification'> & { neverAsked: boolean };

/**
 * Who is done, from their outcomes, oldest first. `not_found` with `skipped` alone means that no provider was
 * asked; a run after a real lookup writes the same, but then the outcome of that lookup is there too, and it counts.
 */
export function doneOf(rows: Iterable<BulkOutcome>, verify: boolean): Map<string, DoneBefore> {
  const out = new Map<string, DoneBefore>();
  for (const { personId, address, verification, skipped } of rows) {
    if (!outcomeIsDone({ address, verification }, verify)) continue;
    const neverAsked = address === 'not_found' && skipped;
    if (neverAsked && out.has(personId)) continue;
    out.set(personId, { address, verification, neverAsked });
  }
  return out;
}

/** Whether an earlier outcome means there is nothing left to do for this request. */
export function outcomeIsDone(o: Pick<BulkOutcome, 'address' | 'verification'>, verify: boolean): boolean {
  if (o.address === 'failed') return false;
  if (o.address === 'not_found') return true;
  return !verify || o.verification !== 'skipped';
}

const STATUSES = new Set(['valid', 'invalid', 'risky', 'unknown']);

export function parseSettings(values: unknown): EnrichmentSettings {
  const v = (values && typeof values === 'object' ? values : {}) as Record<string, unknown>;
  const days = typeof v.cacheDays === 'number' && Number.isInteger(v.cacheDays) && v.cacheDays >= 0 ? Math.min(v.cacheDays, 3650) : DEFAULT_SETTINGS.cacheDays;
  return {
    siteExtraction: typeof v.siteExtraction === 'boolean' ? v.siteExtraction : DEFAULT_SETTINGS.siteExtraction,
    cacheDays: days,
    alternatives: Array.isArray(v.alternatives) ? [...new Set(v.alternatives.filter((x): x is string => typeof x === 'string'))] : [],
  };
}

type Rows<T> = { rows: T[]; rowCount?: number | null };
const exec = <T>(tx: Tx, text: SQL) => tx.execute(text) as unknown as Promise<Rows<T>>;

export const sqlRepo: EnrichmentRepo = {
  async install(tx) {
    const installs = await exec<{ tool_id: string; provider_id: string | null; state: string; settings: { values?: unknown } | null }>(
      tx,
      sql`select tool_id, provider_id, state, settings from public.tool_install where tool_id in ('enrichment', 'verification', 'scraping')`,
    );
    const conns = await exec<{ tool_id: string; provider_id: string }>(
      tx,
      sql`select tool_id, provider_id from public.tool_connection
         where tool_id in ('enrichment', 'verification', 'scraping') and state = 'active' order by created_at, provider_id`,
    );
    /** As core's router: the default first, then the others; an active tool without such a row answers through its default. */
    const inUse = (toolId: string): string[] => {
      const row = installs.rows.find((x) => x.tool_id === toolId);
      if (!row?.provider_id || row.state !== 'active') return [];
      const ids = conns.rows.filter((x) => x.tool_id === toolId).map((x) => x.provider_id);
      if (ids.length === 0) return [row.provider_id];
      return ids.sort((a, b) => Number(b === row.provider_id) - Number(a === row.provider_id));
    };
    const own = installs.rows.find((x) => x.tool_id === 'enrichment');
    return {
      providerId: own?.provider_id ?? null,
      settings: parseSettings(own?.settings?.values),
      connected: inUse('enrichment'),
      verifiers: inUse('verification'),
      scrapers: inUse('scraping'),
    };
  },

  async cacheGet(tx, key) {
    const r = await exec<{ email: string | null; title: string | null; phone: string | null; email_status: string; provider: string; confidence: number; cached_at: Date | string }>(
      tx,
      sql`select email, title, phone, email_status, provider, confidence, cached_at from tool_enrichment.cache where lookup_key = ${key} limit 1`,
    );
    const x = r.rows[0];
    if (!x) return null;
    return {
      email: x.email,
      title: x.title,
      phone: x.phone,
      emailStatus: (STATUSES.has(x.email_status) ? x.email_status : 'none') as CacheRow['emailStatus'],
      provider: x.provider,
      confidence: Number(x.confidence),
      cachedAt: new Date(x.cached_at),
    };
  },

  async cachePut(tx, key, personId, row, at) {
    await exec(
      tx,
      sql`insert into tool_enrichment.cache (workspace_id, lookup_key, person_id, email, title, phone, email_status, provider, confidence, cached_at)
        values (current_setting('app.workspace_id'), ${key}, ${personId}::uuid, ${row.email}, ${row.title}, ${row.phone},
                ${row.emailStatus}, ${row.provider}, ${row.confidence}, ${at}::timestamptz)
        on conflict (workspace_id, lookup_key) do update
          set person_id = excluded.person_id, email = excluded.email, title = excluded.title, phone = excluded.phone,
              email_status = excluded.email_status, provider = excluded.provider, confidence = excluded.confidence,
              cached_at = excluded.cached_at`,
    );
  },

  async addProvenance(tx, rows) {
    for (const p of rows) {
      await exec(
        tx,
        sql`insert into tool_enrichment.provenance (workspace_id, person_id, field, value, provider, status, confidence, at)
          values (current_setting('app.workspace_id'), ${p.personId}::uuid, ${p.field}, ${p.value}, ${p.provider}, ${p.status},
                  ${p.confidence}, ${p.at}::timestamptz)`,
      );
    }
  },

  async provenance(tx, personId, limit) {
    const r = await exec<{ id: string; person_id: string; field: ProvenanceRow['field']; value: string; provider: string; status: EmailStatus; confidence: number | null; at: Date | string }>(
      tx,
      sql`select id, person_id, field, value, provider, status, confidence, at from tool_enrichment.provenance
         where person_id = ${personId}::uuid order by at desc, id limit ${Math.max(1, Math.min(500, Math.floor(limit)))}`,
    );
    return r.rows.map((x) => ({
      id: x.id,
      personId: x.person_id,
      field: x.field,
      value: x.value,
      provider: x.provider,
      status: x.status,
      confidence: x.confidence === null ? null : Number(x.confidence),
      at: new Date(x.at),
    }));
  },

  async setEmailState(tx, contactPointId, status, at) {
    await exec(
      tx,
      sql`update public.contact_point set verification_state = ${status}, verified_at = ${at}::timestamptz, updated_at = now()
         where id = ${contactPointId}::uuid and verification_state = 'unverified'`,
    );
  },

  async recordUsage(tx, u) {
    await exec(
      tx,
      sql`insert into public.usage_ledger (workspace_id, kind, tool_id, provider, units, cost_micros, run_id)
        values (current_setting('app.workspace_id'), 'provider', 'enrichment', ${u.provider}, ${JSON.stringify(u.units)}::jsonb,
                ${Math.max(0, Math.round(u.costMicros))}, ${u.runId})`,
    );
  },

  store(tx) {
    return {
      async get(key) {
        const r = await exec<{ value: unknown }>(tx, sql`select value from public.tool_kv where tool_id = 'enrichment' and key = ${key} limit 1`);
        return r.rows[0]?.value;
      },
      async set(key, value) {
        await sqlRepo.dropOldSearches(tx);
        await exec(
          tx,
          sql`insert into public.tool_kv (workspace_id, tool_id, key, value)
              values (current_setting('app.workspace_id'), 'enrichment', ${key}, ${JSON.stringify(value)}::jsonb)
              on conflict (workspace_id, tool_id, key) do update set value = excluded.value, updated_at = now()`,
        );
      },
      async delete(key) {
        await exec(tx, sql`delete from public.tool_kv where tool_id = 'enrichment' and key = ${key}`);
      },
    };
  },

  async dropOldSearches(tx) {
    // As long as `KEEP_MS` in common.ts lets a search be read again. A row that another lookup is deleting or
    // renewing is left to it: waiting would hold this lookup until the other one ends.
    await exec(
      tx,
      sql`delete from public.tool_kv kv using (
            select workspace_id, tool_id, key from public.tool_kv
             where tool_id = 'enrichment' and key like 'pending:%' and updated_at < now() - interval '1 day'
               for update skip locked) old
           where kv.workspace_id = old.workspace_id and kv.tool_id = old.tool_id and kv.key = old.key`,
    );
  },

  async purgePerson(tx, personId) {
    const a = await exec(tx, sql`delete from tool_enrichment.provenance where person_id = ${personId}::uuid`);
    const b = await exec(tx, sql`delete from tool_enrichment.cache where person_id = ${personId}::uuid`);
    const c = await exec(tx, sql`delete from tool_enrichment.bulk_outcome where person_id = ${personId}::uuid`);
    const d = await exec(tx, sql`delete from public.tool_kv where tool_id = 'enrichment' and key like 'pending:%'`);
    return (a.rowCount ?? 0) + (b.rowCount ?? 0) + (c.rowCount ?? 0) + (d.rowCount ?? 0);
  },

  async createRun(tx, r) {
    const res = await exec<{ id: string }>(
      tx,
      sql`insert into tool_enrichment.bulk_run (workspace_id, target, verify, max_micros)
        values (current_setting('app.workspace_id'), ${JSON.stringify(r.target)}::jsonb, ${r.verify}, ${Math.max(0, Math.floor(r.maxMicros))})
        returning id`,
    );
    return res.rows[0]!.id;
  },

  async getRun(tx, id) {
    const r = await exec<{ id: string; state: BulkState; target: unknown; verify: boolean; max_micros: string | number; spent_micros: string | number; selected: number; stopped_at_budget: boolean }>(
      tx,
      sql`select id, state, target, verify, max_micros, spent_micros, selected, stopped_at_budget from tool_enrichment.bulk_run where id = ${id}::uuid`,
    );
    const x = r.rows[0];
    if (!x) return null;
    return {
      id: x.id,
      state: x.state,
      target: x.target,
      verify: x.verify,
      maxMicros: Number(x.max_micros),
      spentMicros: Number(x.spent_micros),
      selected: Number(x.selected),
      stoppedAtBudget: x.stopped_at_budget,
    };
  },

  async updateRun(tx, id, p) {
    const sets: SQL[] = [sql`updated_at = now()`];
    if (p.state !== undefined) sets.push(sql`state = ${p.state}`);
    if (p.spentMicros !== undefined) sets.push(sql`spent_micros = ${Math.max(0, Math.round(p.spentMicros))}`);
    if (p.selected !== undefined) sets.push(sql`selected = ${p.selected}`);
    if (p.stoppedAtBudget !== undefined) sets.push(sql`stopped_at_budget = ${p.stoppedAtBudget}`);
    await exec(tx, sql`update tool_enrichment.bulk_run set ${sql.join(sets, sql`, `)} where id = ${id}::uuid`);
  },

  async addOutcome(tx, runId, o) {
    await exec(
      tx,
      sql`insert into tool_enrichment.bulk_outcome (workspace_id, run_id, person_id, address, verification, skipped)
        values (current_setting('app.workspace_id'), ${runId}::uuid, ${o.personId}::uuid, ${o.address}, ${o.verification}, ${o.skipped})
        on conflict (workspace_id, run_id, person_id) do nothing`,
    );
  },

  async outcomes(tx, runId, after, limit) {
    const cursor = after ? sql`and (o.at, o.id) > (select at, id from tool_enrichment.bulk_outcome where id = ${after}::uuid)` : sql``;
    const r = await exec<{ id: string; person_id: string; address: Address; verification: Verification; skipped: boolean }>(
      tx,
      sql`select o.id, o.person_id, o.address, o.verification, o.skipped from tool_enrichment.bulk_outcome o
         where o.run_id = ${runId}::uuid ${cursor} order by o.at, o.id limit ${Math.max(1, Math.min(500, Math.floor(limit)))}`,
    );
    return r.rows.map((x) => ({ id: x.id, personId: x.person_id, address: x.address, verification: x.verification, skipped: x.skipped }));
  },

  async counts(tx, runId) {
    const r = await exec<{ found: number; verified: number; skipped: number; failed: number }>(
      tx,
      sql`select count(*) filter (where address in ('found', 'had'))::int as found,
                 count(*) filter (where verification = 'valid')::int as verified,
                 count(*) filter (where skipped)::int as skipped,
                 count(*) filter (where address = 'failed')::int as failed
            from tool_enrichment.bulk_outcome where run_id = ${runId}::uuid`,
    );
    const x = r.rows[0];
    return { found: x?.found ?? 0, verified: x?.verified ?? 0, skipped: x?.skipped ?? 0, failed: x?.failed ?? 0 };
  },

  async doneAmong(tx, personIds, verify) {
    if (personIds.length === 0) return new Map();
    const r = await exec<{ person_id: string; address: Address; verification: Verification; skipped: boolean }>(
      tx,
      sql`select person_id, address, verification, skipped from tool_enrichment.bulk_outcome
         where person_id = any(${`{${personIds.join(',')}}`}::uuid[]) order by at, id`,
    );
    return doneOf(r.rows.map(({ person_id: personId, ...o }) => ({ personId, ...o })), verify);
  },
};
