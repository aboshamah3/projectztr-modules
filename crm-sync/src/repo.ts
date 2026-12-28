// Database access of the crm-sync tool (`tool_crm_sync.*`). Tool code runs in-process on the
// action's ztr_app transaction, so every statement is scoped by RLS to the workspace.
import { sql } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import { DIRECTIONS, LOCAL_FIELDS, type Direction, type FieldMapping, type LocalField } from './common.js';
import type { Assertion } from './engine.js';

export interface LinkRow {
  id: string;
  provider: string;
  externalId: string;
  personId: string;
  remoteDeletedAt: Date | null;
}

/** One link with the outcome of its last push (crm_sync.links). */
export interface LinkStateRow {
  personId: string;
  externalId: string;
  createdAt: Date;
  remoteDeletedAt: Date | null;
  lastPushAt: Date | null;
  /** The CRM's reason when it refused the last push; null after an accepted one. */
  lastPushError: string | null;
}

export interface CursorRow {
  provider: string;
  cursor: string | null;
  lastPullAt: Date | null;
  lastPushAt: Date | null;
  pulled: number;
  pushed: number;
  rejected: number;
  conflicts: number;
  lastError: string | null;
}

export interface CursorUpdate {
  cursor?: string;
  lastPullAt?: Date;
  lastPushAt?: Date;
  pulled?: number;
  pushed?: number;
  rejected?: number;
  conflicts?: number;
  /** null clears the last error. */
  lastError?: string | null;
}

export interface AssertionUpdate {
  field: LocalField;
  syncedValue?: unknown;
  localAt?: Date;
  remoteAt?: Date;
}

export interface CrmSyncRepo {
  /** The active provider id and the saved settings values. */
  install(tx: Tx): Promise<{ providerId: string | null; settings: Record<string, unknown> }>;
  /** The saved mapping of a provider; empty when none was saved (the caller uses the default). */
  mappings(tx: Tx, provider: string): Promise<FieldMapping[]>;
  /** Replaces the saved mapping of a provider. */
  saveMappings(tx: Tx, provider: string, mappings: FieldMapping[]): Promise<void>;
  cursor(tx: Tx, provider: string): Promise<CursorRow | null>;
  /** Upserts the cursor row; counters are added, the rest replaced when given. */
  updateCursor(tx: Tx, provider: string, u: CursorUpdate): Promise<void>;
  linkByExternal(tx: Tx, provider: string, externalId: string): Promise<LinkRow | null>;
  /** Live links (CRM record not deleted), optionally only for some people. */
  liveLinks(tx: Tx, provider: string, q: { personIds?: string[] | undefined; limit: number }): Promise<LinkRow[]>;
  /**
   * Moves links to the back of the push order (`updated_at, id`): a push without personIds takes
   * the 100 least recently considered links, so successive pushes visit every link and then wrap.
   */
  markConsidered(tx: Tx, linkIds: string[]): Promise<void>;
  /** Links a CRM record to a person; a link of a record that was deleted and came back lives again. */
  createLink(tx: Tx, provider: string, externalId: string, personId: string): Promise<LinkRow>;
  markRemoteDeleted(tx: Tx, linkId: string, at: Date): Promise<void>;
  assertions(tx: Tx, linkId: string): Promise<Map<LocalField, Assertion>>;
  saveAssertion(tx: Tx, linkId: string, a: AssertionUpdate): Promise<void>;
  linkCounts(tx: Tx, provider: string): Promise<{ linked: number; remoteDeleted: number }>;
  /** The links of these people with the given provider (any state), oldest first. */
  linkStates(tx: Tx, provider: string, personIds: string[]): Promise<LinkStateRow[]>;
  /** Records a push outcome per link: accepted (error null, pushed at `at`) or refused (the reason). */
  recordPush(tx: Tx, outcomes: { linkId: string; error: string | null }[], at: Date): Promise<void>;
  linksForPerson(tx: Tx, personId: string): Promise<LinkRow[]>;
  purgePerson(tx: Tx, personId: string): Promise<number>;
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const date = (v: unknown): Date | null => (v === null || v === undefined ? null : new Date(v as string));
const ws = sql`nullif(current_setting('app.workspace_id', true), '')`;

type LinkRaw = { id: string; provider: string; external_id: string; person_id: string; remote_deleted_at: Date | string | null };
const linkOf = (r: LinkRaw): LinkRow => ({
  id: r.id,
  provider: r.provider,
  externalId: r.external_id,
  personId: r.person_id,
  remoteDeletedAt: date(r.remote_deleted_at),
});

export const sqlRepo: CrmSyncRepo = {
  async install(tx) {
    const r = await tx.execute<{ provider_id: string | null; settings: { values?: Record<string, unknown> | null } | null }>(
      sql`select provider_id, settings from public.tool_install where tool_id = 'crm-sync' limit 1`,
    );
    return { providerId: r.rows[0]?.provider_id ?? null, settings: r.rows[0]?.settings?.values ?? {} };
  },

  async mappings(tx, provider) {
    const r = await tx.execute<{ local_field: string; remote_field: string; direction: string }>(
      sql`select local_field, remote_field, direction from tool_crm_sync.field_mapping where provider = ${provider} order by local_field`,
    );
    return r.rows
      .filter((x) => (LOCAL_FIELDS as readonly string[]).includes(x.local_field) && (DIRECTIONS as readonly string[]).includes(x.direction))
      .map((x) => ({ localField: x.local_field as LocalField, remoteField: x.remote_field, direction: x.direction as Direction }));
  },

  async saveMappings(tx, provider, mappings) {
    await tx.execute(sql`delete from tool_crm_sync.field_mapping where provider = ${provider}`);
    for (const m of mappings) {
      await tx.execute(sql`
        insert into tool_crm_sync.field_mapping (workspace_id, provider, local_field, remote_field, direction)
        values (${ws}, ${provider}, ${m.localField}, ${m.remoteField}, ${m.direction})`);
    }
  },

  async cursor(tx, provider) {
    const r = await tx.execute<{
      provider: string;
      cursor: string | null;
      last_pull_at: Date | string | null;
      last_push_at: Date | string | null;
      pulled: number;
      pushed: number;
      rejected: number;
      conflicts: number;
      last_error: string | null;
    }>(sql`select * from tool_crm_sync.sync_cursor where provider = ${provider} and entity = 'person'`);
    const x = r.rows[0];
    return x
      ? {
          provider: x.provider,
          cursor: x.cursor,
          lastPullAt: date(x.last_pull_at),
          lastPushAt: date(x.last_push_at),
          pulled: num(x.pulled),
          pushed: num(x.pushed),
          rejected: num(x.rejected),
          conflicts: num(x.conflicts),
          lastError: x.last_error,
        }
      : null;
  },

  async updateCursor(tx, provider, u) {
    const keepErr = u.lastError === undefined;
    await tx.execute(sql`
      insert into tool_crm_sync.sync_cursor (workspace_id, provider, entity, cursor, last_pull_at, last_push_at, pulled, pushed, rejected, conflicts, last_error)
      values (${ws}, ${provider}, 'person', ${u.cursor ?? null}, ${u.lastPullAt ?? null}, ${u.lastPushAt ?? null},
              ${u.pulled ?? 0}, ${u.pushed ?? 0}, ${u.rejected ?? 0}, ${u.conflicts ?? 0}, ${u.lastError ?? null})
      on conflict (workspace_id, provider, entity) do update set
        cursor = coalesce(excluded.cursor, sync_cursor.cursor),
        last_pull_at = coalesce(excluded.last_pull_at, sync_cursor.last_pull_at),
        last_push_at = coalesce(excluded.last_push_at, sync_cursor.last_push_at),
        pulled = sync_cursor.pulled + excluded.pulled,
        pushed = sync_cursor.pushed + excluded.pushed,
        rejected = sync_cursor.rejected + excluded.rejected,
        conflicts = sync_cursor.conflicts + excluded.conflicts,
        last_error = case when ${keepErr} then sync_cursor.last_error else excluded.last_error end,
        updated_at = now()`);
  },

  async linkByExternal(tx, provider, externalId) {
    const r = await tx.execute<LinkRaw>(
      sql`select * from tool_crm_sync.record_link where provider = ${provider} and entity = 'person' and external_id = ${externalId}`,
    );
    return r.rows[0] ? linkOf(r.rows[0]) : null;
  },

  async liveLinks(tx, provider, q) {
    const ids = q.personIds;
    const filter = ids && ids.length > 0 ? sql`and person_id in (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)})` : sql``;
    const r = await tx.execute<LinkRaw>(sql`
      select * from tool_crm_sync.record_link
       where provider = ${provider} and entity = 'person' and remote_deleted_at is null ${filter}
       order by updated_at, id limit ${q.limit}`);
    return r.rows.map(linkOf);
  },

  async markConsidered(tx, linkIds) {
    if (linkIds.length === 0) return;
    // clock_timestamp() keeps the page's own order (id breaks ties) after the move.
    await tx.execute(sql`
      update tool_crm_sync.record_link set updated_at = clock_timestamp()
       where id in (${sql.join(linkIds.map((i) => sql`${i}::uuid`), sql`, `)})`);
  },

  async createLink(tx, provider, externalId, personId) {
    const r = await tx.execute<LinkRaw>(sql`
      insert into tool_crm_sync.record_link (workspace_id, provider, entity, external_id, person_id)
      values (${ws}, ${provider}, 'person', ${externalId}, ${personId}::uuid)
      on conflict (workspace_id, provider, entity, external_id) do update set remote_deleted_at = null, updated_at = now()
      returning *`);
    return linkOf(r.rows[0]!);
  },

  async markRemoteDeleted(tx, linkId, at) {
    await tx.execute(sql`update tool_crm_sync.record_link set remote_deleted_at = ${at}, updated_at = now() where id = ${linkId}::uuid`);
  },

  async assertions(tx, linkId) {
    const r = await tx.execute<{ field: string; synced_value: unknown; local_at: Date | string | null; remote_at: Date | string | null }>(
      sql`select field, synced_value, local_at, remote_at from tool_crm_sync.field_assertion where link_id = ${linkId}::uuid`,
    );
    const out = new Map<LocalField, Assertion>();
    for (const x of r.rows) {
      const field = x.field as LocalField;
      out.set(field, { field, syncedValue: x.synced_value, localAt: date(x.local_at), remoteAt: date(x.remote_at) });
    }
    return out;
  },

  async saveAssertion(tx, linkId, a) {
    const hasValue = Object.hasOwn(a, 'syncedValue');
    const value = hasValue ? JSON.stringify(a.syncedValue ?? null) : null;
    await tx.execute(sql`
      insert into tool_crm_sync.field_assertion (workspace_id, link_id, field, synced_value, local_at, remote_at)
      values (${ws}, ${linkId}::uuid, ${a.field}, ${value}::jsonb, ${a.localAt ?? null}, ${a.remoteAt ?? null})
      on conflict (workspace_id, link_id, field) do update set
        synced_value = case when ${hasValue} then excluded.synced_value else field_assertion.synced_value end,
        local_at = greatest(field_assertion.local_at, excluded.local_at),
        remote_at = greatest(field_assertion.remote_at, excluded.remote_at),
        updated_at = now()`);
  },

  async linkCounts(tx, provider) {
    const r = await tx.execute<{ linked: string | number; deleted: string | number }>(sql`
      select count(*) filter (where remote_deleted_at is null) as linked,
             count(*) filter (where remote_deleted_at is not null) as deleted
        from tool_crm_sync.record_link where provider = ${provider}`);
    return { linked: num(r.rows[0]?.linked), remoteDeleted: num(r.rows[0]?.deleted) };
  },

  async linkStates(tx, provider, personIds) {
    if (personIds.length === 0) return [];
    const r = await tx.execute<{
      person_id: string;
      external_id: string;
      created_at: Date | string;
      remote_deleted_at: Date | string | null;
      last_push_at: Date | string | null;
      last_push_error: string | null;
    }>(sql`
      select person_id, external_id, created_at, remote_deleted_at, last_push_at, last_push_error
        from tool_crm_sync.record_link
       where provider = ${provider} and entity = 'person'
         and person_id in (${sql.join(personIds.map((i) => sql`${i}::uuid`), sql`, `)})
       order by created_at, id`);
    return r.rows.map((x) => ({
      personId: x.person_id,
      externalId: x.external_id,
      createdAt: new Date(x.created_at),
      remoteDeletedAt: date(x.remote_deleted_at),
      lastPushAt: date(x.last_push_at),
      lastPushError: x.last_push_error,
    }));
  },

  async recordPush(tx, outcomes, at) {
    for (const o of outcomes) {
      await tx.execute(
        o.error === null
          ? sql`update tool_crm_sync.record_link set last_push_at = ${at}, last_push_error = null where id = ${o.linkId}::uuid`
          : sql`update tool_crm_sync.record_link set last_push_error = ${o.error.slice(0, 500)} where id = ${o.linkId}::uuid`,
      );
    }
  },

  async linksForPerson(tx, personId) {
    const r = await tx.execute<LinkRaw>(sql`select * from tool_crm_sync.record_link where person_id = ${personId}::uuid order by created_at, id`);
    return r.rows.map(linkOf);
  },

  async purgePerson(tx, personId) {
    // Assertions go with their link (on delete cascade).
    const r = await tx.execute(sql`delete from tool_crm_sync.record_link where person_id = ${personId}::uuid`);
    return r.rowCount ?? 0;
  },
};
