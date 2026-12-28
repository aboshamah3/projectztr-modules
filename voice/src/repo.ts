// Database access of the voice tool. Tool code runs in-process on a ztr_app transaction with
// `app.workspace_id` set, so RLS scopes every statement: the tool tables in tool_voice and the
// core tables read here (dispatch and contact_point to link a call to its person, webhook_receipt
// for the raw webhook body, and tool_kv: this tool's provider store, where the transports
// record each call they placed until its result is in).
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import { TOOL_ID, PENDING_PREFIX, pendingKey, type CallState, type PendingCall } from './common.js';

export interface CallUpsert {
  provider: string;
  externalId: string;
  dispatchId: string | null;
  personId: string | null;
  phone: string;
  status: CallState;
  endedReason?: string | null;
  durationSecs?: number;
  costMicros?: number;
  startedAt?: Date | null;
  endedAt?: Date | null;
}

export interface CallRow {
  id: string;
  provider: string;
  externalId: string;
  personId: string | null;
  phone: string;
  status: CallState;
  endedReason: string | null;
  durationSecs: number | null;
  costMicros: number | null;
  startedAt: Date | null;
  endedAt: Date | null;
  createdAt: Date;
  transcript: string | null;
}

export interface VoiceRepo {
  /** The person a call belongs to: its voice dispatch's person, else the person with that phone number. */
  personForCall(tx: Tx, q: { dispatchId: string | null; phone: string }): Promise<string | null>;
  /** Inserts or updates a call (per provider + external id); the state only moves forward. */
  upsertCall(tx: Tx, c: CallUpsert): Promise<{ id: string; created: boolean }>;
  /** Stores the call's transcript; a replayed shorter (earlier) transcript never replaces a longer one. */
  setTranscript(tx: Tx, callId: string, personId: string | null, body: string): Promise<void>;
  listCalls(tx: Tx, q: { personId: string; limit: number }): Promise<CallRow[]>;
  listPending(tx: Tx, limit: number): Promise<PendingCall[]>;
  /** True when a pending entry was removed (the first final result of that call). */
  clearPending(tx: Tx, provider: string, externalId: string): Promise<boolean>;
  receiptBody(tx: Tx, receiptId: string): Promise<Uint8Array | null>;
  purgePerson(tx: Tx, personId: string): Promise<number>;
  /** Calls for the Inbox, newest first (by end, start or creation time), optionally of one person. */
  inboxCalls(tx: Tx, q: { personId: string | null; after: { at: Date; id: string } | null; limit: number }): Promise<InboxCallRow[]>;
  inboxCall(tx: Tx, id: string): Promise<InboxCallRow | null>;
}

/** A call as the Inbox shows it: the call, its transcript and the linked person's name. */
export interface InboxCallRow extends CallRow {
  personName: string | null;
  /** The time the Inbox sorts by: end, else start, else when the call was queued. */
  lastAt: Date;
}

type InboxCallDb = {
  id: string;
  provider: string;
  external_id: string;
  person_id: string | null;
  person_name: string | null;
  phone: string;
  status: CallState;
  ended_reason: string | null;
  duration_secs: number | null;
  cost_micros: string | number | null;
  started_at: Date | string | null;
  ended_at: Date | string | null;
  created_at: Date | string;
  last_at: Date | string;
  transcript: string | null;
};

function inboxCallQuery(where: SQL, limit: number): SQL {
  return sql`select * from (
      select c.id, c.provider, c.external_id, c.person_id, p.display_name as person_name, c.phone, c.status, c.ended_reason,
             c.duration_secs, c.cost_micros, c.started_at, c.ended_at, c.created_at,
             coalesce(c.ended_at, c.started_at, c.created_at) as last_at, t.body as transcript
      from tool_voice.voice_call c
      left join tool_voice.voice_transcript t on t.call_id = c.id
      left join public.person p on p.id = c.person_id
    ) x
    where ${where}
    order by x.last_at desc, x.id desc limit ${limit}`;
}

type Rows<T> = { rows: T[]; rowCount?: number | null };
const exec = <T>(tx: Tx, text: SQL) => tx.execute(text) as unknown as Promise<Rows<T>>;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ws = sql`current_setting('app.workspace_id')`;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const date = (v: Date | string | null) => (v === null ? null : new Date(v));

/** queued < ringing < in_progress < any final state. */
const rank = (col: SQL) => sql`(case ${col} when 'queued' then 0 when 'ringing' then 1 when 'in_progress' then 2 else 3 end)`;

const toInboxCall = (x: InboxCallDb): InboxCallRow => ({
  id: x.id,
  provider: x.provider,
  externalId: x.external_id,
  personId: x.person_id,
  personName: x.person_name,
  phone: x.phone,
  status: x.status,
  endedReason: x.ended_reason,
  durationSecs: x.duration_secs,
  costMicros: x.cost_micros === null ? null : Number(x.cost_micros),
  startedAt: date(x.started_at),
  endedAt: date(x.ended_at),
  createdAt: new Date(x.created_at),
  lastAt: new Date(x.last_at),
  transcript: x.transcript,
});

export const sqlRepo: VoiceRepo = {
  async inboxCalls(tx, q) {
    const where: SQL[] = [sql`true`];
    if (q.personId !== null) {
      if (!UUID_RE.test(q.personId)) return [];
      where.push(sql`x.person_id = ${q.personId}::uuid`);
    }
    if (q.after) where.push(sql`(x.last_at, x.id) < (${q.after.at.toISOString()}::timestamptz, ${q.after.id}::uuid)`);
    const r = await exec<InboxCallDb>(tx, inboxCallQuery(sql.join(where, sql` and `), q.limit));
    return r.rows.map(toInboxCall);
  },
  async inboxCall(tx, id) {
    if (!UUID_RE.test(id)) return null;
    const r = await exec<InboxCallDb>(tx, inboxCallQuery(sql`x.id = ${id}::uuid`, 1));
    return r.rows[0] ? toInboxCall(r.rows[0]) : null;
  },
  async personForCall(tx, q) {
    if (q.dispatchId && UUID_RE.test(q.dispatchId)) {
      const r = await exec<{ person_id: string | null }>(
        tx,
        sql`select person_id from public.dispatch where id = ${q.dispatchId}::uuid and provider = ${`voice:${TOOL_ID}`} limit 1`,
      );
      if (r.rows[0]?.person_id) return r.rows[0].person_id;
    }
    const r = await exec<{ person_id: string }>(
      tx,
      sql`select person_id from public.contact_point
          where kind = 'phone' and platform is null and value_canonical = ${q.phone}
          order by created_at asc limit 1`,
    );
    return r.rows[0]?.person_id ?? null;
  },
  async upsertCall(tx, c) {
    const r = await exec<{ id: string; created: boolean }>(
      tx,
      sql`insert into tool_voice.voice_call
            (workspace_id, provider, external_id, dispatch_id, person_id, phone, status, ended_reason, duration_secs, cost_micros, started_at, ended_at)
          values (${ws}, ${c.provider}, ${c.externalId}, ${c.dispatchId}::uuid, ${c.personId}::uuid, ${c.phone}, ${c.status},
                  ${c.endedReason?.slice(0, 200) ?? null}, ${c.durationSecs ?? null}, ${c.costMicros ?? null},
                  ${iso(c.startedAt)}::timestamptz, ${iso(c.endedAt)}::timestamptz)
          on conflict (workspace_id, provider, external_id) do update set
            status = case when ${rank(sql`excluded.status`)} > ${rank(sql`tool_voice.voice_call.status`)}
                          then excluded.status else tool_voice.voice_call.status end,
            dispatch_id = coalesce(tool_voice.voice_call.dispatch_id, excluded.dispatch_id),
            person_id = coalesce(tool_voice.voice_call.person_id, excluded.person_id),
            ended_reason = coalesce(excluded.ended_reason, tool_voice.voice_call.ended_reason),
            duration_secs = coalesce(excluded.duration_secs, tool_voice.voice_call.duration_secs),
            cost_micros = coalesce(excluded.cost_micros, tool_voice.voice_call.cost_micros),
            started_at = coalesce(tool_voice.voice_call.started_at, excluded.started_at),
            ended_at = coalesce(excluded.ended_at, tool_voice.voice_call.ended_at),
            updated_at = now()
          returning id, (xmax = 0) as created`,
    );
    return { id: r.rows[0]!.id, created: r.rows[0]!.created === true };
  },
  async setTranscript(tx, callId, personId, body) {
    const text = body.slice(0, 200_000);
    if (text === '') return;
    await exec(
      tx,
      sql`insert into tool_voice.voice_transcript (workspace_id, call_id, person_id, body)
          values (${ws}, ${callId}::uuid, ${personId}::uuid, ${text})
          on conflict (workspace_id, call_id) do update set
            body = case when length(excluded.body) >= length(tool_voice.voice_transcript.body) then excluded.body else tool_voice.voice_transcript.body end,
            person_id = coalesce(tool_voice.voice_transcript.person_id, excluded.person_id), updated_at = now()`,
    );
  },
  async listCalls(tx, q) {
    if (!UUID_RE.test(q.personId)) return [];
    const r = await exec<{
      id: string;
      provider: string;
      external_id: string;
      person_id: string | null;
      phone: string;
      status: CallState;
      ended_reason: string | null;
      duration_secs: number | null;
      cost_micros: string | number | null;
      started_at: Date | string | null;
      ended_at: Date | string | null;
      created_at: Date | string;
      transcript: string | null;
    }>(
      tx,
      sql`select c.id, c.provider, c.external_id, c.person_id, c.phone, c.status, c.ended_reason, c.duration_secs,
                 c.cost_micros, c.started_at, c.ended_at, c.created_at, t.body as transcript
          from tool_voice.voice_call c left join tool_voice.voice_transcript t on t.call_id = c.id
          where c.person_id = ${q.personId}::uuid
          order by coalesce(c.started_at, c.created_at) desc limit ${q.limit}`,
    );
    return r.rows.map((x) => ({
      id: x.id,
      provider: x.provider,
      externalId: x.external_id,
      personId: x.person_id,
      phone: x.phone,
      status: x.status,
      endedReason: x.ended_reason,
      durationSecs: x.duration_secs,
      costMicros: x.cost_micros === null ? null : Number(x.cost_micros),
      startedAt: date(x.started_at),
      endedAt: date(x.ended_at),
      createdAt: new Date(x.created_at),
      transcript: x.transcript,
    }));
  },
  async listPending(tx, limit) {
    const r = await exec<{ value: unknown }>(
      tx,
      sql`select value from public.tool_kv
          where tool_id = ${TOOL_ID} and starts_with(key, ${PENDING_PREFIX})
          order by updated_at asc limit ${limit}`,
    );
    return r.rows.map((x) => x.value as PendingCall).filter((p) => p && typeof p.externalId === 'string' && typeof p.provider === 'string');
  },
  async clearPending(tx, provider, externalId) {
    const r = await exec<{ key: string }>(
      tx,
      sql`delete from public.tool_kv where tool_id = ${TOOL_ID} and key = ${pendingKey(provider, externalId)} returning key`,
    );
    return r.rows.length > 0;
  },
  async receiptBody(tx, receiptId) {
    if (!UUID_RE.test(receiptId)) return null;
    const r = await exec<{ body: Uint8Array | null }>(tx, sql`select body from public.webhook_receipt where id = ${receiptId}::uuid limit 1`);
    return r.rows[0]?.body ?? null;
  },
  async purgePerson(tx, personId) {
    if (!UUID_RE.test(personId)) return 0;
    const t = await exec<{ id: string }>(tx, sql`delete from tool_voice.voice_transcript where person_id = ${personId}::uuid returning id`);
    const c = await exec<{ phone: string }>(tx, sql`delete from tool_voice.voice_call where person_id = ${personId}::uuid returning phone`);
    // Open calls in the provider store carry the number: drop those of this person's numbers too.
    const phones = [...new Set(c.rows.map((x) => x.phone))];
    const phoneArray = phones.length ? sql`array[${sql.join(phones.map((p) => sql`${p}`), sql`, `)}]::text[]` : sql`array[]::text[]`;
    const k = await exec<{ key: string }>(
      tx,
      sql`delete from public.tool_kv
          where tool_id = ${TOOL_ID} and starts_with(key, ${PENDING_PREFIX})
            and (value ->> 'to') in (
              select value_canonical from public.contact_point where person_id = ${personId}::uuid and kind = 'phone'
              union all select unnest(${phoneArray}))
          returning key`,
    );
    return t.rows.length + c.rows.length + k.rows.length;
  },
};
