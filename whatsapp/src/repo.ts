// Database access of the WhatsApp tool. Tool code runs in-process on a ztr_app transaction with
// `app.workspace_id` set, so RLS scopes every statement: the tool tables in tool_whatsapp and the
// core tables read or written here (person/contact_point to match a sender, webhook_receipt for the
// raw webhook body, and tool_kv: this tool's own provider store, where the transports read the
// window start in `preflight`, which has no transaction of its own).
import { sql, type SQL } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import type { Tx } from '@ztr/db';
import { BUSINESS_NUMBER_KEY, TOOL_ID, WINDOW_MS, windowKey } from './common.js';

export type TemplateStatus = 'pending' | 'approved' | 'rejected' | 'paused' | 'disabled';
export type TemplateCategory = 'marketing' | 'utility' | 'authentication';

export interface TemplateRow {
  id: string;
  name: string;
  language: string;
  category: TemplateCategory;
  body: string;
  status: TemplateStatus;
  statusReason: string | null;
  updatedAt: Date;
}

export interface ThreadRow {
  contactId: string;
  phone: string;
  personId: string | null;
  lastInboundAt: Date;
  windowOpen: boolean;
  lastMessage: string;
  messages: number;
}

export interface MessageRow {
  id: string;
  personId: string | null;
  phone: string;
  provider: string;
  direction: 'in';
  body: string;
  receivedAt: Date;
}

/** One thread as the Inbox lists it: a contact (phone) with its newest message and link state. */
export interface InboxThreadRow {
  id: string;
  phone: string;
  personId: string | null;
  personName: string | null;
  lastInboundAt: Date;
  lastMessageAt: Date;
  lastDirection: 'in' | 'out';
  lastBody: string;
  /** The contact point holding this number (kind phone), and the person it belongs to. */
  phoneContactPointId: string | null;
  phoneOwnerId: string | null;
}

export interface ThreadMessageRow {
  id: string;
  direction: 'in' | 'out';
  body: string;
  at: Date;
  dispatchId: string | null;
  /** Why WhatsApp could not deliver it, when it said so. */
  undelivered: string | null;
}

/** Keyset position: newest-first lists continue strictly below (at, id). */
export interface Position {
  at: Date;
  id: string;
}

export interface InboundMessage {
  provider: string;
  externalId: string;
  phone: string;
  personId: string | null;
  body: string;
  at: Date;
}

export interface WhatsAppRepo {
  personByPhone(tx: Tx, phone: string): Promise<string | null>;
  personExists(tx: Tx, personId: string): Promise<boolean>;
  /** Stores an inbound message once (per provider + external id) and moves the contact's window start. */
  recordInbound(tx: Tx, m: InboundMessage): Promise<{ duplicate: boolean; contactId: string }>;
  setBusinessNumber(tx: Tx, phone: string): Promise<void>;
  businessNumber(tx: Tx): Promise<string | null>;
  upsertTemplate(tx: Tx, t: { name: string; language: string; category: TemplateCategory; body: string; status?: TemplateStatus }): Promise<TemplateRow>;
  setTemplateStatus(tx: Tx, name: string, language: string | null, status: TemplateStatus, reason: string | null): Promise<number>;
  template(tx: Tx, name: string, language: string): Promise<TemplateRow | null>;
  listTemplates(tx: Tx, limit: number): Promise<TemplateRow[]>;
  listThreads(tx: Tx, limit: number, now: Date): Promise<ThreadRow[]>;
  listMessages(tx: Tx, q: { personId: string; limit: number }): Promise<MessageRow[]>;
  receiptBody(tx: Tx, receiptId: string): Promise<Uint8Array | null>;
  templateById(tx: Tx, id: string): Promise<TemplateRow | null>;
  /** Inbox threads, newest message first; `needsReply` keeps those whose newest message is inbound. */
  inboxThreads(tx: Tx, q: { needsReply: boolean; personId: string | null; after: Position | null; limit: number }): Promise<InboxThreadRow[]>;
  inboxThread(tx: Tx, id: string): Promise<InboxThreadRow | null>;
  /** A thread's messages (both directions), newest first, strictly below `before`. */
  threadMessages(tx: Tx, contactId: string, q: { before: Position | null; limit: number }): Promise<ThreadMessageRow[]>;
  /** Stores a reply sent from the Inbox once per dispatch. */
  recordOutbound(tx: Tx, m: { contactId: string; personId: string; dispatchId: string; body: string; at: Date }): Promise<void>;
  /** The dispatch (and its person) core sent as this provider message id. */
  sentMessage(tx: Tx, externalId: string): Promise<{ dispatchId: string; personId: string | null } | null>;
  /** Records an accepted message that WhatsApp could not deliver; false when it was recorded before. */
  recordUndelivered(tx: Tx, m: { provider: string; externalId: string; personId: string | null; dispatchId: string | null; code: number | null; reason: string }): Promise<boolean>;
  /** Live people whose phone contact point is this number. */
  phoneOwners(tx: Tx, phone: string): Promise<string[]>;
  personLive(tx: Tx, personId: string): Promise<boolean>;
  /** Links a thread to a person; writes the phone contact point on them when no one holds the number. */
  linkThread(tx: Tx, contactId: string, personId: string): Promise<{ contactPointId: string | null; created: boolean }>;
  /** Unlinks a thread; removes the contact point only when the link created it. */
  unlinkThread(tx: Tx, contactId: string): Promise<{ unlinked: boolean; contactPointRemoved: boolean }>;
  purgePerson(tx: Tx, personId: string): Promise<number>;
}

type Rows<T> = { rows: T[]; rowCount?: number | null };
const exec = <T>(tx: Tx, text: SQL) => tx.execute(text) as unknown as Promise<Rows<T>>;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ws = sql`current_setting('app.workspace_id')`;

type TemplateDb = {
  id: string;
  name: string;
  language: string;
  category: TemplateCategory;
  body: string;
  status: TemplateStatus;
  status_reason: string | null;
  updated_at: Date | string;
};
const toTemplate = (r: TemplateDb): TemplateRow => ({
  id: r.id,
  name: r.name,
  language: r.language,
  category: r.category,
  body: r.body,
  status: r.status,
  statusReason: r.status_reason,
  updatedAt: new Date(r.updated_at),
});
const TEMPLATE_COLS = sql`id, name, language, category, body, status, status_reason, updated_at`;

/** Postgres 23503: another row (a consent record) still points at the contact point. */
function isForeignKeyViolation(err: unknown): boolean {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === '23503' || e?.cause?.code === '23503';
}

type ThreadDb = {
  id: string;
  phone: string;
  person_id: string | null;
  person_name: string | null;
  last_inbound_at: Date | string;
  last_at: Date | string;
  last_direction: 'in' | 'out' | null;
  last_body: string | null;
  cp_id: string | null;
  cp_owner: string | null;
};
const toThread = (x: ThreadDb): InboxThreadRow => ({
  id: x.id,
  phone: x.phone,
  personId: x.person_id,
  personName: x.person_name,
  lastInboundAt: new Date(x.last_inbound_at),
  lastMessageAt: new Date(x.last_at),
  lastDirection: x.last_direction ?? 'in',
  lastBody: x.last_body ?? '',
  phoneContactPointId: x.cp_id,
  phoneOwnerId: x.cp_owner,
});

/** Threads with their newest message, link state and the contact point holding the number. */
function threadQuery(where: SQL, order: SQL, limit: number): SQL {
  return sql`with t as (
      select c.id, c.phone, c.person_id, c.last_inbound_at,
             lm.direction as last_direction, lm.body as last_body,
             greatest(c.last_inbound_at, coalesce(lm.received_at, c.last_inbound_at)) as last_at
      from tool_whatsapp.whatsapp_contact c
      left join lateral (
        select m.direction, m.body, m.received_at from tool_whatsapp.whatsapp_message m
        where m.contact_id = c.id order by m.received_at desc, m.created_at desc, m.id desc limit 1
      ) lm on true
    )
    select t.id, t.phone, t.person_id, p.display_name as person_name, t.last_inbound_at, t.last_at,
           t.last_direction, t.last_body, cp.id as cp_id, cp.person_id as cp_owner
    from t
    left join public.person p on p.id = t.person_id
    left join public.contact_point cp on cp.kind = 'phone' and cp.platform is null and cp.value_canonical = t.phone
    where ${where}
    ${order} limit ${limit}`;
}

async function setKv(tx: Tx, key: string, value: string, onlyIfNewer: boolean): Promise<void> {
  await exec(
    tx,
    sql`insert into public.tool_kv (workspace_id, tool_id, key, value)
        values (${ws}, ${TOOL_ID}, ${key}, to_jsonb(${value}::text))
        on conflict (workspace_id, tool_id, key) do update set value = excluded.value, updated_at = now()
        ${onlyIfNewer ? sql`where (public.tool_kv.value #>> '{}') < (excluded.value #>> '{}')` : sql``}`,
  );
}

export const sqlRepo: WhatsAppRepo = {
  async personByPhone(tx, phone) {
    const r = await exec<{ person_id: string }>(
      tx,
      sql`select person_id from public.contact_point
          where kind = 'phone' and platform is null and value_canonical = ${phone}
          order by created_at asc limit 1`,
    );
    return r.rows[0]?.person_id ?? null;
  },
  async personExists(tx, personId) {
    if (!UUID_RE.test(personId)) return false;
    const r = await exec<{ id: string }>(tx, sql`select id from public.person where id = ${personId}::uuid limit 1`);
    return r.rows.length > 0;
  },
  async recordInbound(tx, m) {
    const at = m.at.toISOString();
    const c = await exec<{ id: string }>(
      tx,
      sql`insert into tool_whatsapp.whatsapp_contact (workspace_id, phone, person_id, last_inbound_at)
          values (${ws}, ${m.phone}, ${m.personId}::uuid, ${at}::timestamptz)
          on conflict (workspace_id, phone) do update set
            last_inbound_at = greatest(tool_whatsapp.whatsapp_contact.last_inbound_at, excluded.last_inbound_at),
            person_id = coalesce(excluded.person_id, tool_whatsapp.whatsapp_contact.person_id),
            updated_at = now()
          returning id`,
    );
    const contactId = c.rows[0]!.id;
    const ins = await exec<{ id: string }>(
      tx,
      sql`insert into tool_whatsapp.whatsapp_message (workspace_id, contact_id, person_id, provider, external_id, body, received_at)
          values (${ws}, ${contactId}::uuid, ${m.personId}::uuid, ${m.provider}, ${m.externalId}, ${m.body.slice(0, 10_000)}, ${at}::timestamptz)
          on conflict (workspace_id, provider, external_id) do nothing
          returning id`,
    );
    // ISO strings in UTC sort as times, so "only if newer" keeps the latest window start.
    await setKv(tx, windowKey(m.phone), at, true);
    return { duplicate: ins.rows.length === 0, contactId };
  },
  async setBusinessNumber(tx, phone) {
    await setKv(tx, BUSINESS_NUMBER_KEY, phone, false);
  },
  async businessNumber(tx) {
    const r = await exec<{ v: string | null }>(
      tx,
      sql`select value #>> '{}' as v from public.tool_kv where tool_id = ${TOOL_ID} and key = ${BUSINESS_NUMBER_KEY} limit 1`,
    );
    return r.rows[0]?.v ?? null;
  },
  async upsertTemplate(tx, t) {
    const r = await exec<TemplateDb>(
      tx,
      sql`insert into tool_whatsapp.whatsapp_template (workspace_id, name, language, category, body, status)
          values (${ws}, ${t.name}, ${t.language}, ${t.category}, ${t.body}, ${t.status ?? 'pending'})
          on conflict (workspace_id, name, language) do update set
            category = excluded.category, body = excluded.body,
            status = ${t.status ? sql`excluded.status` : sql`tool_whatsapp.whatsapp_template.status`},
            updated_at = now()
          returning ${TEMPLATE_COLS}`,
    );
    return toTemplate(r.rows[0]!);
  },
  async setTemplateStatus(tx, name, language, status, reason) {
    const r = await exec<{ id: string }>(
      tx,
      sql`update tool_whatsapp.whatsapp_template set status = ${status}, status_reason = ${reason}, updated_at = now()
          where name = ${name} ${language ? sql`and language = ${language}` : sql``}
          returning id`,
    );
    return r.rows.length;
  },
  async template(tx, name, language) {
    const r = await exec<TemplateDb>(
      tx,
      sql`select ${TEMPLATE_COLS} from tool_whatsapp.whatsapp_template where name = ${name} and language = ${language} limit 1`,
    );
    return r.rows[0] ? toTemplate(r.rows[0]) : null;
  },
  async listTemplates(tx, limit) {
    const r = await exec<TemplateDb>(
      tx,
      sql`select ${TEMPLATE_COLS} from tool_whatsapp.whatsapp_template order by name asc, language asc limit ${limit}`,
    );
    return r.rows.map(toTemplate);
  },
  async listThreads(tx, limit, now) {
    const since = new Date(now.getTime() - WINDOW_MS).toISOString();
    const r = await exec<{
      id: string;
      phone: string;
      person_id: string | null;
      last_inbound_at: Date | string;
      open: boolean;
      last_message: string | null;
      messages: string | number;
    }>(
      tx,
      sql`select c.id, c.phone, c.person_id, c.last_inbound_at, c.last_inbound_at > ${since}::timestamptz as open,
                 (select m.body from tool_whatsapp.whatsapp_message m where m.contact_id = c.id order by m.received_at desc limit 1) as last_message,
                 (select count(*) from tool_whatsapp.whatsapp_message m where m.contact_id = c.id) as messages
          from tool_whatsapp.whatsapp_contact c
          order by c.last_inbound_at desc limit ${limit}`,
    );
    return r.rows.map((x) => ({
      contactId: x.id,
      phone: x.phone,
      personId: x.person_id,
      lastInboundAt: new Date(x.last_inbound_at),
      windowOpen: x.open === true,
      lastMessage: x.last_message ?? '',
      messages: Number(x.messages),
    }));
  },
  async listMessages(tx, q) {
    if (!UUID_RE.test(q.personId)) return [];
    const r = await exec<{ id: string; person_id: string | null; phone: string; provider: string; body: string; received_at: Date | string }>(
      tx,
      sql`select m.id, m.person_id, c.phone, m.provider, m.body, m.received_at
          from tool_whatsapp.whatsapp_message m join tool_whatsapp.whatsapp_contact c on c.id = m.contact_id
          where m.person_id = ${q.personId}::uuid and m.direction = 'in'
          order by m.received_at desc limit ${q.limit}`,
    );
    return r.rows.map((x) => ({
      id: x.id,
      personId: x.person_id,
      phone: x.phone,
      provider: x.provider,
      direction: 'in' as const,
      body: x.body,
      receivedAt: new Date(x.received_at),
    }));
  },
  async receiptBody(tx, receiptId) {
    if (!UUID_RE.test(receiptId)) return null;
    const r = await exec<{ body: Uint8Array | null }>(tx, sql`select body from public.webhook_receipt where id = ${receiptId}::uuid limit 1`);
    return r.rows[0]?.body ?? null;
  },
  async templateById(tx, id) {
    if (!UUID_RE.test(id)) return null;
    const r = await exec<TemplateDb>(tx, sql`select ${TEMPLATE_COLS} from tool_whatsapp.whatsapp_template where id = ${id}::uuid limit 1`);
    return r.rows[0] ? toTemplate(r.rows[0]) : null;
  },
  async inboxThreads(tx, q) {
    const where: SQL[] = [sql`true`];
    if (q.needsReply) where.push(sql`coalesce(t.last_direction, 'in') = 'in'`);
    if (q.personId !== null) {
      if (!UUID_RE.test(q.personId)) return [];
      where.push(sql`t.person_id = ${q.personId}::uuid`);
    }
    if (q.after) where.push(sql`(t.last_at, t.id) < (${q.after.at.toISOString()}::timestamptz, ${q.after.id}::uuid)`);
    const r = await exec<ThreadDb>(tx, threadQuery(sql.join(where, sql` and `), sql`order by t.last_at desc, t.id desc`, q.limit));
    return r.rows.map(toThread);
  },
  async inboxThread(tx, id) {
    if (!UUID_RE.test(id)) return null;
    const r = await exec<ThreadDb>(tx, threadQuery(sql`t.id = ${id}::uuid`, sql``, 1));
    return r.rows[0] ? toThread(r.rows[0]) : null;
  },
  async threadMessages(tx, contactId, q) {
    if (!UUID_RE.test(contactId)) return [];
    const r = await exec<{ id: string; direction: 'in' | 'out'; body: string; received_at: Date | string; dispatch_id: string | null; undelivered: string | null }>(
      tx,
      sql`select id, direction, body, received_at, dispatch_id,
                 (select u.reason from tool_whatsapp.whatsapp_undelivered u
                   where u.dispatch_id = whatsapp_message.dispatch_id order by u.created_at desc limit 1) as undelivered
          from tool_whatsapp.whatsapp_message
          where contact_id = ${contactId}::uuid
          ${q.before ? sql`and (received_at, id) < (${q.before.at.toISOString()}::timestamptz, ${q.before.id}::uuid)` : sql``}
          order by received_at desc, id desc limit ${q.limit}`,
    );
    return r.rows.map((x) => ({ id: x.id, direction: x.direction, body: x.body, at: new Date(x.received_at), dispatchId: x.dispatch_id, undelivered: x.undelivered }));
  },
  async recordOutbound(tx, m) {
    await exec(
      tx,
      sql`insert into tool_whatsapp.whatsapp_message (workspace_id, contact_id, person_id, provider, external_id, direction, body, received_at, dispatch_id)
          values (${ws}, ${m.contactId}::uuid, ${m.personId}::uuid, 'dispatch', ${m.dispatchId}, 'out', ${m.body.slice(0, 10_000)},
                  ${m.at.toISOString()}::timestamptz, ${m.dispatchId}::uuid)
          on conflict (workspace_id, provider, external_id) do nothing`,
    );
  },
  async sentMessage(tx, externalId) {
    const r = await exec<{ id: string; person_id: string | null }>(
      tx,
      sql`select id, person_id from public.dispatch where provider = ${`whatsapp:${TOOL_ID}`} and provider_ref = ${externalId} limit 1`,
    );
    return r.rows[0] ? { dispatchId: r.rows[0].id, personId: r.rows[0].person_id } : null;
  },
  async recordUndelivered(tx, m) {
    const r = await exec<{ id: string }>(
      tx,
      sql`insert into tool_whatsapp.whatsapp_undelivered (workspace_id, provider, external_id, person_id, dispatch_id, code, reason)
          values (${ws}, ${m.provider}, ${m.externalId}, ${m.personId}::uuid, ${m.dispatchId}::uuid, ${m.code}, ${m.reason.slice(0, 300)})
          on conflict (workspace_id, provider, external_id) do nothing
          returning id`,
    );
    return r.rows.length > 0;
  },
  async phoneOwners(tx, phone) {
    const r = await exec<{ person_id: string }>(
      tx,
      sql`select distinct cp.person_id from public.contact_point cp
          join public.person p on p.id = cp.person_id and p.erased_at is null
          where cp.kind = 'phone' and cp.platform is null and cp.value_canonical = ${phone}`,
    );
    return r.rows.map((x) => x.person_id);
  },
  async personLive(tx, personId) {
    if (!UUID_RE.test(personId)) return false;
    const r = await exec<{ id: string }>(tx, sql`select id from public.person where id = ${personId}::uuid and erased_at is null limit 1`);
    return r.rows.length > 0;
  },
  async linkThread(tx, contactId, personId) {
    const c = await exec<{ phone: string; person_id: string | null; link_contact_point_id: string | null; link_created_contact_point: boolean }>(
      tx,
      sql`select phone, person_id, link_contact_point_id, link_created_contact_point from tool_whatsapp.whatsapp_contact where id = ${contactId}::uuid limit 1`,
    );
    const row = c.rows[0];
    if (!row) throw new ZtrError('not_found', 'thread not found');
    // Moving a link to another person first undoes the old link (and the contact point it created).
    if (row.person_id !== null && row.person_id !== personId) await sqlRepo.unlinkThread(tx, contactId);
    const keepOwn = row.person_id === personId && row.link_created_contact_point;
    const ins = await exec<{ id: string }>(
      tx,
      sql`insert into public.contact_point (workspace_id, person_id, kind, value_raw, value_canonical)
          values (${ws}, ${personId}::uuid, 'phone', ${row.phone}, ${row.phone})
          on conflict (workspace_id, kind, platform, value_canonical) do nothing
          returning id`,
    );
    let contactPointId: string | null = ins.rows[0]?.id ?? null;
    let created = contactPointId !== null;
    if (!created) {
      const ex = await exec<{ id: string; person_id: string }>(
        tx,
        sql`select id, person_id from public.contact_point
            where kind = 'phone' and platform is null and value_canonical = ${row.phone} limit 1`,
      );
      // Another person holds the number: the link is made (the user confirmed it) without touching their contact point.
      contactPointId = ex.rows[0]?.person_id === personId ? ex.rows[0]!.id : null;
      created = keepOwn && contactPointId !== null && contactPointId === row.link_contact_point_id;
    }
    await exec(
      tx,
      sql`update tool_whatsapp.whatsapp_contact
          set person_id = ${personId}::uuid, link_contact_point_id = ${contactPointId}::uuid, link_created_contact_point = ${created}, updated_at = now()
          where id = ${contactId}::uuid`,
    );
    await exec(tx, sql`update tool_whatsapp.whatsapp_message set person_id = ${personId}::uuid where contact_id = ${contactId}::uuid`);
    return { contactPointId, created };
  },
  async unlinkThread(tx, contactId) {
    const c = await exec<{ person_id: string | null; link_contact_point_id: string | null; link_created_contact_point: boolean }>(
      tx,
      sql`select person_id, link_contact_point_id, link_created_contact_point from tool_whatsapp.whatsapp_contact where id = ${contactId}::uuid limit 1`,
    );
    const row = c.rows[0];
    if (!row) throw new ZtrError('not_found', 'thread not found');
    if (row.person_id === null) return { unlinked: false, contactPointRemoved: false };
    let contactPointRemoved = false;
    if (row.link_created_contact_point && row.link_contact_point_id) {
      // A contact point that consent records point at stays (they keep their history); the link goes either way.
      try {
        const d = await tx.transaction(async (sp) =>
          exec<{ id: string }>(
            sp as unknown as Tx,
            sql`delete from public.contact_point where id = ${row.link_contact_point_id}::uuid and person_id = ${row.person_id}::uuid returning id`,
          ),
        );
        contactPointRemoved = d.rows.length > 0;
      } catch (err) {
        if (!isForeignKeyViolation(err)) throw err;
      }
    }
    await exec(
      tx,
      sql`update tool_whatsapp.whatsapp_contact
          set person_id = null, link_contact_point_id = null, link_created_contact_point = false, updated_at = now()
          where id = ${contactId}::uuid`,
    );
    await exec(tx, sql`update tool_whatsapp.whatsapp_message set person_id = null where contact_id = ${contactId}::uuid`);
    return { unlinked: true, contactPointRemoved };
  },
  async purgePerson(tx, personId) {
    if (!UUID_RE.test(personId)) return 0;
    const contacts = await exec<{ phone: string }>(
      tx,
      sql`delete from tool_whatsapp.whatsapp_contact where person_id = ${personId}::uuid returning phone`,
    );
    for (const c of contacts.rows) {
      await exec(tx, sql`delete from public.tool_kv where tool_id = ${TOOL_ID} and key = ${windowKey(c.phone)}`);
    }
    const msgs = await exec<{ id: string }>(tx, sql`delete from tool_whatsapp.whatsapp_message where person_id = ${personId}::uuid returning id`);
    const failed = await exec<{ id: string }>(tx, sql`delete from tool_whatsapp.whatsapp_undelivered where person_id = ${personId}::uuid returning id`);
    return contacts.rows.length + msgs.rows.length + failed.rows.length;
  },
};
