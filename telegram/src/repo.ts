// Database access of the Telegram tool. Tool code runs in-process on a ztr_app transaction with
// `app.workspace_id` set, so RLS scopes every statement: the tool tables in tool_telegram and the
// core tables read or written here (contact_point: a person's Telegram chat id, kind `platform_id`,
// platform `telegram`; person; webhook_receipt for the raw webhook body; tool_kv: this tool's
// own provider store, where the transport's `preflight` reads which chats wrote first).
import { sql, type SQL } from 'drizzle-orm';
import { ZtrError } from '@ztr/sdk';
import type { Tx } from '@ztr/db';
import { TOOL_ID, PLATFORM, chatKey } from './common.js';

export interface ChatRow {
  chatRef: string;
  chatId: string;
  name: string;
  username: string | null;
  personId: string | null;
  firstInboundAt: Date;
  lastInboundAt: Date;
  blocked: boolean;
  lastMessage: string;
  messages: number;
}

export interface MessageRow {
  id: string;
  chatId: string;
  personId: string | null;
  direction: 'in';
  body: string;
  receivedAt: Date;
}

/** One chat as the Inbox lists it: newest message, link state and the contact point holding the chat id. */
export interface InboxThreadRow {
  id: string;
  chatId: string;
  name: string;
  username: string | null;
  personId: string | null;
  personName: string | null;
  blocked: boolean;
  lastInboundAt: Date;
  lastMessageAt: Date;
  lastDirection: 'in' | 'out';
  lastBody: string;
  chatContactPointId: string | null;
  chatOwnerId: string | null;
}

export interface ThreadMessageRow {
  id: string;
  direction: 'in' | 'out';
  body: string;
  at: Date;
  dispatchId: string | null;
}

/** Keyset position: newest-first lists continue strictly below (at, id). */
export interface Position {
  at: Date;
  id: string;
}

export interface InboundMessage {
  chatId: string;
  messageId: number;
  name: string;
  username: string | null;
  personId: string | null;
  body: string;
  at: Date;
}

export interface Summary {
  chats: number;
  blocked: number;
  linked: number;
  lastInboundAt: Date | null;
}

export interface TelegramRepo {
  /** The person whose Telegram contact point is this chat id, or null. */
  personByChat(tx: Tx, chatId: string): Promise<string | null>;
  /** Stores an inbound message once (per chat + message id) and marks the chat as one that wrote first. */
  recordInbound(tx: Tx, m: InboundMessage): Promise<{ duplicate: boolean; chatRef: string }>;
  /** The person blocked (true) or unblocked (false) the bot. Unknown chats are ignored. */
  setBlocked(tx: Tx, chatId: string, blocked: boolean): Promise<boolean>;
  /** Links a chat that wrote first to a person: adds their Telegram contact point (the one the gate sends to). */
  linkChat(tx: Tx, chatId: string, personId: string): Promise<{ contactPointId: string; created: boolean }>;
  summary(tx: Tx): Promise<Summary>;
  listThreads(tx: Tx, limit: number): Promise<ChatRow[]>;
  listMessages(tx: Tx, q: { personId: string; limit: number }): Promise<MessageRow[]>;
  receiptBody(tx: Tx, receiptId: string): Promise<Uint8Array | null>;
  /** Inbox threads, newest message first; `needsReply` keeps those whose newest message is inbound. */
  inboxThreads(tx: Tx, q: { needsReply: boolean; personId: string | null; after: Position | null; limit: number }): Promise<InboxThreadRow[]>;
  inboxThread(tx: Tx, id: string): Promise<InboxThreadRow | null>;
  /** A chat's messages (both directions), newest first, strictly below `before`. */
  threadMessages(tx: Tx, chatRef: string, q: { before: Position | null; limit: number }): Promise<ThreadMessageRow[]>;
  /** Stores a reply sent from the Inbox once per dispatch. */
  recordOutbound(tx: Tx, m: { chatRef: string; personId: string; dispatchId: string; body: string; at: Date }): Promise<void>;
  /** Live people whose Telegram contact point is this chat id. */
  chatOwners(tx: Tx, chatId: string): Promise<string[]>;
  personLive(tx: Tx, personId: string): Promise<boolean>;
  /** Links a chat to a person; writes the Telegram contact point on them when no one holds the chat id. */
  linkThread(tx: Tx, chatRef: string, personId: string): Promise<{ contactPointId: string | null; created: boolean }>;
  /** Unlinks a chat; removes the contact point only when the link created it. */
  unlinkThread(tx: Tx, chatRef: string): Promise<{ unlinked: boolean; contactPointRemoved: boolean }>;
  purgePerson(tx: Tx, personId: string): Promise<number>;
}

type Rows<T> = { rows: T[]; rowCount?: number | null };
const exec = <T>(tx: Tx, text: SQL) => tx.execute(text) as unknown as Promise<Rows<T>>;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ws = sql`current_setting('app.workspace_id')`;

/** Writes the chat's state into tool_kv from the chat row (first inbound time, blocked). */
async function syncKv(tx: Tx, chatId: string): Promise<void> {
  await exec(
    tx,
    sql`insert into public.tool_kv (workspace_id, tool_id, key, value)
        select ${ws}, ${TOOL_ID}, ${chatKey(chatId)},
               jsonb_build_object('initiatedAt', to_char(c.first_inbound_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                                  'blocked', c.blocked_at is not null)
        from tool_telegram.telegram_chat c where c.chat_id = ${chatId}
        on conflict (workspace_id, tool_id, key) do update set value = excluded.value, updated_at = now()`,
  );
}

/** Postgres 23503: another row (a consent record) still points at the contact point. */
function isForeignKeyViolation(err: unknown): boolean {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === '23503' || e?.cause?.code === '23503';
}

type ThreadDb = {
  id: string;
  chat_id: string;
  name: string;
  username: string | null;
  person_id: string | null;
  person_name: string | null;
  blocked: boolean;
  last_inbound_at: Date | string;
  last_at: Date | string;
  last_direction: 'in' | 'out' | null;
  last_body: string | null;
  cp_id: string | null;
  cp_owner: string | null;
};
const toThread = (x: ThreadDb): InboxThreadRow => ({
  id: x.id,
  chatId: x.chat_id,
  name: x.name,
  username: x.username,
  personId: x.person_id,
  personName: x.person_name,
  blocked: x.blocked === true,
  lastInboundAt: new Date(x.last_inbound_at),
  lastMessageAt: new Date(x.last_at),
  lastDirection: x.last_direction ?? 'in',
  lastBody: x.last_body ?? '',
  chatContactPointId: x.cp_id,
  chatOwnerId: x.cp_owner,
});

function threadQuery(where: SQL, order: SQL, limit: number): SQL {
  return sql`with t as (
      select c.id, c.chat_id, c.name, c.username, c.person_id, c.blocked_at is not null as blocked, c.last_inbound_at,
             lm.direction as last_direction, lm.body as last_body,
             greatest(c.last_inbound_at, coalesce(lm.received_at, c.last_inbound_at)) as last_at
      from tool_telegram.telegram_chat c
      left join lateral (
        select m.direction, m.body, m.received_at from tool_telegram.telegram_message m
        where m.chat_ref = c.id order by m.received_at desc, m.created_at desc, m.id desc limit 1
      ) lm on true
    )
    select t.id, t.chat_id, t.name, t.username, t.person_id, p.display_name as person_name, t.blocked, t.last_inbound_at,
           t.last_at, t.last_direction, t.last_body, cp.id as cp_id, cp.person_id as cp_owner
    from t
    left join public.person p on p.id = t.person_id
    left join public.contact_point cp on cp.kind = 'platform_id' and cp.platform = ${PLATFORM} and cp.value_canonical = t.chat_id
    where ${where}
    ${order} limit ${limit}`;
}

export const sqlRepo: TelegramRepo = {
  async personByChat(tx, chatId) {
    const r = await exec<{ person_id: string }>(
      tx,
      sql`select cp.person_id from public.contact_point cp
          join public.person p on p.id = cp.person_id and p.erased_at is null
          where cp.kind = 'platform_id' and cp.platform = ${PLATFORM} and cp.value_canonical = ${chatId}
          order by cp.created_at asc limit 1`,
    );
    return r.rows[0]?.person_id ?? null;
  },
  async recordInbound(tx, m) {
    const at = m.at.toISOString();
    const c = await exec<{ id: string }>(
      tx,
      sql`insert into tool_telegram.telegram_chat (workspace_id, chat_id, name, username, person_id, first_inbound_at, last_inbound_at)
          values (${ws}, ${m.chatId}, ${m.name.slice(0, 300)}, ${m.username}, ${m.personId}::uuid, ${at}::timestamptz, ${at}::timestamptz)
          on conflict (workspace_id, chat_id) do update set
            name = excluded.name,
            username = excluded.username,
            first_inbound_at = least(tool_telegram.telegram_chat.first_inbound_at, excluded.first_inbound_at),
            last_inbound_at = greatest(tool_telegram.telegram_chat.last_inbound_at, excluded.last_inbound_at),
            person_id = coalesce(excluded.person_id, tool_telegram.telegram_chat.person_id),
            blocked_at = null,
            updated_at = now()
          returning id`,
    );
    const chatRef = c.rows[0]!.id;
    const ins = await exec<{ id: string }>(
      tx,
      sql`insert into tool_telegram.telegram_message (workspace_id, chat_ref, person_id, message_id, body, received_at)
          values (${ws}, ${chatRef}::uuid, ${m.personId}::uuid, ${m.messageId}, ${m.body.slice(0, 10_000)}, ${at}::timestamptz)
          on conflict (workspace_id, chat_ref, message_id) do nothing
          returning id`,
    );
    await syncKv(tx, m.chatId);
    return { duplicate: ins.rows.length === 0, chatRef };
  },
  async setBlocked(tx, chatId, blocked) {
    const r = await exec<{ id: string }>(
      tx,
      sql`update tool_telegram.telegram_chat set blocked_at = ${blocked ? sql`coalesce(blocked_at, now())` : sql`null`}, updated_at = now()
          where chat_id = ${chatId} returning id`,
    );
    if (r.rows.length === 0) return false;
    await syncKv(tx, chatId);
    return true;
  },
  async linkChat(tx, chatId, personId) {
    if (!UUID_RE.test(personId)) throw new ZtrError('not_found', 'person not found');
    const chat = await exec<{ id: string }>(tx, sql`select id from tool_telegram.telegram_chat where chat_id = ${chatId} limit 1`);
    if (!chat.rows[0]) throw new ZtrError('not_found', 'this chat has not written to the bot', { reason: 'not_initiated' });
    // An erased person is gone: a chat is never linked (back) to them.
    const p = await exec<{ id: string }>(tx, sql`select id from public.person where id = ${personId}::uuid and erased_at is null limit 1`);
    if (!p.rows[0]) throw new ZtrError('not_found', 'person not found');
    const ins = await exec<{ id: string }>(
      tx,
      sql`insert into public.contact_point (workspace_id, person_id, kind, platform, value_raw, value_canonical)
          values (${ws}, ${personId}::uuid, 'platform_id', ${PLATFORM}, ${chatId}, ${chatId})
          on conflict (workspace_id, kind, platform, value_canonical) do nothing
          returning id`,
    );
    let contactPointId = ins.rows[0]?.id;
    const created = contactPointId !== undefined;
    if (!contactPointId) {
      const ex = await exec<{ id: string; person_id: string }>(
        tx,
        sql`select id, person_id from public.contact_point
            where kind = 'platform_id' and platform = ${PLATFORM} and value_canonical = ${chatId} limit 1`,
      );
      const row = ex.rows[0]!;
      if (row.person_id !== personId) throw new ZtrError('conflict', 'this Telegram chat belongs to another person', { personId: row.person_id });
      contactPointId = row.id;
    }
    await exec(tx, sql`update tool_telegram.telegram_chat set person_id = ${personId}::uuid, updated_at = now() where id = ${chat.rows[0].id}::uuid`);
    await exec(
      tx,
      sql`update tool_telegram.telegram_message set person_id = ${personId}::uuid where chat_ref = ${chat.rows[0].id}::uuid and person_id is null`,
    );
    return { contactPointId, created };
  },
  async summary(tx) {
    const r = await exec<{ chats: string | number; blocked: string | number; linked: string | number; last: Date | string | null }>(
      tx,
      sql`select count(*) as chats, count(*) filter (where blocked_at is not null) as blocked,
                 count(*) filter (where person_id is not null) as linked, max(last_inbound_at) as last
          from tool_telegram.telegram_chat`,
    );
    const x = r.rows[0]!;
    return { chats: Number(x.chats), blocked: Number(x.blocked), linked: Number(x.linked), lastInboundAt: x.last ? new Date(x.last) : null };
  },
  async listThreads(tx, limit) {
    const r = await exec<{
      id: string;
      chat_id: string;
      name: string;
      username: string | null;
      person_id: string | null;
      first_inbound_at: Date | string;
      last_inbound_at: Date | string;
      blocked: boolean;
      last_message: string | null;
      messages: string | number;
    }>(
      tx,
      sql`select c.id, c.chat_id, c.name, c.username, c.person_id, c.first_inbound_at, c.last_inbound_at,
                 c.blocked_at is not null as blocked,
                 (select m.body from tool_telegram.telegram_message m where m.chat_ref = c.id order by m.received_at desc limit 1) as last_message,
                 (select count(*) from tool_telegram.telegram_message m where m.chat_ref = c.id) as messages
          from tool_telegram.telegram_chat c
          order by c.last_inbound_at desc limit ${limit}`,
    );
    return r.rows.map((x) => ({
      chatRef: x.id,
      chatId: x.chat_id,
      name: x.name,
      username: x.username,
      personId: x.person_id,
      firstInboundAt: new Date(x.first_inbound_at),
      lastInboundAt: new Date(x.last_inbound_at),
      blocked: x.blocked === true,
      lastMessage: x.last_message ?? '',
      messages: Number(x.messages),
    }));
  },
  async listMessages(tx, q) {
    if (!UUID_RE.test(q.personId)) return [];
    const r = await exec<{ id: string; chat_id: string; person_id: string | null; body: string; received_at: Date | string }>(
      tx,
      sql`select m.id, c.chat_id, m.person_id, m.body, m.received_at
          from tool_telegram.telegram_message m join tool_telegram.telegram_chat c on c.id = m.chat_ref
          where m.person_id = ${q.personId}::uuid and m.direction = 'in'
          order by m.received_at desc limit ${q.limit}`,
    );
    return r.rows.map((x) => ({
      id: x.id,
      chatId: x.chat_id,
      personId: x.person_id,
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
  async threadMessages(tx, chatRef, q) {
    if (!UUID_RE.test(chatRef)) return [];
    const r = await exec<{ id: string; direction: 'in' | 'out'; body: string; received_at: Date | string; dispatch_id: string | null }>(
      tx,
      sql`select id, direction, body, received_at, dispatch_id from tool_telegram.telegram_message
          where chat_ref = ${chatRef}::uuid
          ${q.before ? sql`and (received_at, id) < (${q.before.at.toISOString()}::timestamptz, ${q.before.id}::uuid)` : sql``}
          order by received_at desc, id desc limit ${q.limit}`,
    );
    return r.rows.map((x) => ({ id: x.id, direction: x.direction, body: x.body, at: new Date(x.received_at), dispatchId: x.dispatch_id }));
  },
  async recordOutbound(tx, m) {
    await exec(
      tx,
      sql`insert into tool_telegram.telegram_message (workspace_id, chat_ref, person_id, message_id, direction, body, received_at, dispatch_id)
          values (${ws}, ${m.chatRef}::uuid, ${m.personId}::uuid, null, 'out', ${m.body.slice(0, 10_000)}, ${m.at.toISOString()}::timestamptz, ${m.dispatchId}::uuid)
          on conflict (workspace_id, dispatch_id) do nothing`,
    );
  },
  async chatOwners(tx, chatId) {
    const r = await exec<{ person_id: string }>(
      tx,
      sql`select distinct cp.person_id from public.contact_point cp
          join public.person p on p.id = cp.person_id and p.erased_at is null
          where cp.kind = 'platform_id' and cp.platform = ${PLATFORM} and cp.value_canonical = ${chatId}`,
    );
    return r.rows.map((x) => x.person_id);
  },
  async personLive(tx, personId) {
    if (!UUID_RE.test(personId)) return false;
    const r = await exec<{ id: string }>(tx, sql`select id from public.person where id = ${personId}::uuid and erased_at is null limit 1`);
    return r.rows.length > 0;
  },
  async linkThread(tx, chatRef, personId) {
    const c = await exec<{ chat_id: string; person_id: string | null; link_contact_point_id: string | null; link_created_contact_point: boolean }>(
      tx,
      sql`select chat_id, person_id, link_contact_point_id, link_created_contact_point from tool_telegram.telegram_chat where id = ${chatRef}::uuid limit 1`,
    );
    const row = c.rows[0];
    if (!row) throw new ZtrError('not_found', 'thread not found');
    // Moving a link to another person first undoes the old link (and the contact point it created).
    if (row.person_id !== null && row.person_id !== personId) await sqlRepo.unlinkThread(tx, chatRef);
    const keepOwn = row.person_id === personId && row.link_created_contact_point;
    const ins = await exec<{ id: string }>(
      tx,
      sql`insert into public.contact_point (workspace_id, person_id, kind, platform, value_raw, value_canonical)
          values (${ws}, ${personId}::uuid, 'platform_id', ${PLATFORM}, ${row.chat_id}, ${row.chat_id})
          on conflict (workspace_id, kind, platform, value_canonical) do nothing
          returning id`,
    );
    let contactPointId: string | null = ins.rows[0]?.id ?? null;
    let created = contactPointId !== null;
    if (!created) {
      const ex = await exec<{ id: string; person_id: string }>(
        tx,
        sql`select id, person_id from public.contact_point
            where kind = 'platform_id' and platform = ${PLATFORM} and value_canonical = ${row.chat_id} limit 1`,
      );
      // Another person holds the chat: the link is made (the user confirmed it) without touching their contact point.
      contactPointId = ex.rows[0]?.person_id === personId ? ex.rows[0]!.id : null;
      created = keepOwn && contactPointId !== null && contactPointId === row.link_contact_point_id;
    }
    await exec(
      tx,
      sql`update tool_telegram.telegram_chat
          set person_id = ${personId}::uuid, link_contact_point_id = ${contactPointId}::uuid, link_created_contact_point = ${created}, updated_at = now()
          where id = ${chatRef}::uuid`,
    );
    await exec(tx, sql`update tool_telegram.telegram_message set person_id = ${personId}::uuid where chat_ref = ${chatRef}::uuid`);
    return { contactPointId, created };
  },
  async unlinkThread(tx, chatRef) {
    const c = await exec<{ person_id: string | null; link_contact_point_id: string | null; link_created_contact_point: boolean }>(
      tx,
      sql`select person_id, link_contact_point_id, link_created_contact_point from tool_telegram.telegram_chat where id = ${chatRef}::uuid limit 1`,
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
      sql`update tool_telegram.telegram_chat
          set person_id = null, link_contact_point_id = null, link_created_contact_point = false, updated_at = now()
          where id = ${chatRef}::uuid`,
    );
    await exec(tx, sql`update tool_telegram.telegram_message set person_id = null where chat_ref = ${chatRef}::uuid`);
    return { unlinked: true, contactPointRemoved };
  },
  async purgePerson(tx, personId) {
    if (!UUID_RE.test(personId)) return 0;
    const msgs = await exec<{ id: string }>(tx, sql`delete from tool_telegram.telegram_message where person_id = ${personId}::uuid returning id`);
    const chats = await exec<{ chat_id: string }>(
      tx,
      sql`delete from tool_telegram.telegram_chat where person_id = ${personId}::uuid returning chat_id`,
    );
    for (const c of chats.rows) {
      await exec(tx, sql`delete from public.tool_kv where tool_id = ${TOOL_ID} and key = ${chatKey(c.chat_id)}`);
    }
    return chats.rows.length + msgs.rows.length;
  },
};
