// Database access of the verification tool. Tool code runs in-process on the action's
// ztr_app transaction, so every statement is scoped by RLS to the workspace.
import { sql } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import type { VerifyStatus } from './common.js';

export interface ContactPointRow {
  id: string;
  personId: string;
  kind: string;
  value: string;
  verificationState: string;
}

export interface ResultRow {
  id: string;
  contactPointId: string;
  email: string;
  provider: string;
  status: VerifyStatus;
  reason: string | null;
  checkedAt: Date;
}

export interface InstallInfo {
  providerId: string | null;
  settings: { verifyOnImport: boolean; skipRoleAddresses: boolean };
  /** The connections core may ask, the chosen one first: another one answers when it is down. */
  connected: string[];
}

export interface VerificationRepo {
  contactPoint(tx: Tx, id: string): Promise<ContactPointRow | null>;
  install(tx: Tx): Promise<InstallInfo>;
  saveResult(
    tx: Tx,
    r: { contactPointId: string; provider: string; status: VerifyStatus; reason: string | null; checkedAt: Date },
  ): Promise<string>;
  listContactPoints(tx: Tx, listId: string, version: number, onlyUnverified: boolean, limit: number): Promise<string[]>;
  /** Email contact points of these people, oldest first (`verify_list` with a target). */
  personContactPoints(tx: Tx, personIds: string[], onlyUnverified: boolean, limit: number): Promise<string[]>;
  /** Unverified email contact points an import job granted permission on, oldest first. */
  importContactPoints(tx: Tx, importJobId: string, limit: number): Promise<string[]>;
  results(tx: Tx, q: { personId?: string | undefined; contactPointId?: string | undefined; limit: number }): Promise<ResultRow[]>;
  resultsForPerson(tx: Tx, personId: string): Promise<Omit<ResultRow, 'id'>[]>;
  purgePerson(tx: Tx, personId: string): Promise<number>;
}

const bool = (v: unknown): boolean => v === true;

export const sqlRepo: VerificationRepo = {
  async contactPoint(tx, id) {
    const r = await tx.execute<{ id: string; person_id: string; kind: string; value: string; verification_state: string }>(
      sql`select id, person_id, kind, value_canonical as value, verification_state from public.contact_point where id = ${id}::uuid`,
    );
    const row = r.rows[0];
    return row
      ? { id: row.id, personId: row.person_id, kind: row.kind, value: row.value, verificationState: row.verification_state }
      : null;
  },

  async install(tx) {
    const r = await tx.execute<{ provider_id: string | null; state: string; settings: { values?: Record<string, unknown> | null } | null }>(
      sql`select provider_id, state, settings from public.tool_install where tool_id = 'verification' limit 1`,
    );
    const conns = await tx.execute<{ provider_id: string }>(
      sql`select provider_id from public.tool_connection where tool_id = 'verification' and state = 'active' order by created_at, provider_id`,
    );
    const chosen = r.rows[0]?.provider_id ?? null;
    const active = r.rows[0]?.state === 'active' ? conns.rows.map((c) => c.provider_id) : [];
    const values = (r.rows[0]?.settings?.values ?? {}) as Record<string, unknown>;
    return {
      providerId: chosen,
      // An active tool without connection rows answers through its chosen provider.
      connected: active.length > 0 ? active.sort((a, b) => Number(b === chosen) - Number(a === chosen)) : chosen !== null && r.rows[0]?.state === 'active' ? [chosen] : [],
      settings: { verifyOnImport: bool(values.verifyOnImport), skipRoleAddresses: bool(values.skipRoleAddresses) },
    };
  },

  async importContactPoints(tx, importJobId, limit) {
    const r = await tx.execute<{ id: string }>(sql`
      select cp.id from public.contact_point cp
      where cp.kind = 'email' and cp.verification_state = 'unverified'
        and exists (
          select 1 from public.permission_event pe
          where pe.contact_point_id = cp.id and pe.surface = 'csv_import' and pe.evidence->>'importJobId' = ${importJobId}
        )
      order by cp.created_at, cp.id
      limit ${limit}`);
    return r.rows.map((x) => x.id);
  },

  async saveResult(tx, r) {
    const ins = await tx.execute<{ id: string }>(sql`
      insert into tool_verification.result (workspace_id, contact_point_id, provider, status, reason, checked_at)
      values (current_setting('app.workspace_id'), ${r.contactPointId}::uuid, ${r.provider}, ${r.status}, ${r.reason}, ${r.checkedAt})
      returning id`);
    // The gate (core) reads this state: `invalid` blocks sends with reason `invalid_address`. A later answer
    // that settles nothing (`unknown`, `risky`) does not open the address again; only `valid` does.
    const settles = r.status === 'valid' || r.status === 'invalid';
    await tx.execute(sql`
      update public.contact_point
         set verification_state = ${r.status}, verified_at = ${r.checkedAt}, updated_at = now()
       where id = ${r.contactPointId}::uuid and (${settles} or verification_state <> 'invalid')`);
    return ins.rows[0]!.id;
  },

  async listContactPoints(tx, listId, version, onlyUnverified, limit) {
    const r = await tx.execute<{ id: string }>(sql`
      select cp.id
        from public.contact_list_snapshot s
        join public.contact_point cp on cp.person_id = any(s.person_ids)
       where s.list_id = ${listId}::uuid and s.version = ${version}
         and cp.kind = 'email'
         and (${!onlyUnverified} or cp.verification_state = 'unverified')
       order by cp.created_at, cp.id
       limit ${limit}`);
    return r.rows.map((x) => x.id);
  },

  async personContactPoints(tx, personIds, onlyUnverified, limit) {
    if (personIds.length === 0) return [];
    const r = await tx.execute<{ id: string }>(sql`
      select cp.id
        from public.contact_point cp
       where cp.person_id = any(${`{${personIds.join(',')}}`}::uuid[])
         and cp.kind = 'email'
         and (${!onlyUnverified} or cp.verification_state = 'unverified')
       order by cp.created_at, cp.id
       limit ${limit}`);
    return r.rows.map((x) => x.id);
  },

  async results(tx, q) {
    const r = await tx.execute<{
      id: string;
      contact_point_id: string;
      email: string;
      provider: string;
      status: VerifyStatus;
      reason: string | null;
      checked_at: Date | string;
    }>(sql`
      select r.id, r.contact_point_id, cp.value_canonical as email, r.provider, r.status, r.reason, r.checked_at
        from tool_verification.result r
        join public.contact_point cp on cp.id = r.contact_point_id
       where (${q.personId ?? null}::uuid is null or cp.person_id = ${q.personId ?? null}::uuid)
         and (${q.contactPointId ?? null}::uuid is null or r.contact_point_id = ${q.contactPointId ?? null}::uuid)
       order by r.checked_at desc, r.id
       limit ${q.limit}`);
    return r.rows.map((x) => ({
      id: x.id,
      contactPointId: x.contact_point_id,
      email: x.email,
      provider: x.provider,
      status: x.status,
      reason: x.reason,
      checkedAt: new Date(x.checked_at),
    }));
  },

  async resultsForPerson(tx, personId) {
    const rows = await sqlRepo.results(tx, { personId, limit: 10_000 });
    return rows.map(({ id: _id, ...rest }) => rest);
  },

  async purgePerson(tx, personId) {
    const r = await tx.execute(sql`
      delete from tool_verification.result r
       using public.contact_point cp
       where cp.id = r.contact_point_id and cp.person_id = ${personId}::uuid`);
    return r.rowCount ?? 0;
  },
};
