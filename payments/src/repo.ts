// Database access of the payments tool. Tool code runs in-process on a ztr_app transaction with
// `app.workspace_id` set, so RLS scopes every statement (tool tables and the core tables read
// here: person, webhook_receipt).
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import type { PaymentStatus } from './common.js';

export interface LinkRow {
  id: string;
  provider: string;
  externalId: string;
  personId: string | null;
  dealId: string | null;
  amountMinor: number;
  currency: string;
  description: string;
  url: string;
  status: 'open' | 'paid';
  sentAt: Date | null;
  dispatchId: string | null;
  paidAt: Date | null;
  wonDealId: string | null;
  createdAt: Date;
}

export interface NewLink {
  provider: string;
  externalId: string;
  personId: string;
  dealId: string | null;
  amountMinor: number;
  currency: string;
  description: string;
  url: string;
}

export interface NewInvoice {
  linkId: string;
  provider: string;
  externalId: string;
  status: PaymentStatus;
  amountMinor?: number;
  currency?: string;
}

export interface PaymentsRepo {
  /** True when the person exists in this workspace and is not erased. */
  personExists(tx: Tx, personId: string): Promise<boolean>;
  /** The provider chosen for this tool in this workspace (`tool_install.provider_id`), if any. */
  activeProvider(tx: Tx): Promise<string | null>;
  insertLink(tx: Tx, l: NewLink, at: Date): Promise<LinkRow>;
  getLink(tx: Tx, id: string): Promise<LinkRow | null>;
  linkByExternal(tx: Tx, provider: string, externalId: string): Promise<LinkRow | null>;
  markSent(tx: Tx, id: string, dispatchId: string, at: Date): Promise<void>;
  /**
   * Records a payment event once per (provider, externalId). A later event only moves the status
   * forward (pending → failed → paid; never away from paid), so a duplicate or an older event
   * delivered late changes nothing. Returns the status now stored and whether this call changed it.
   */
  recordInvoice(tx: Tx, i: NewInvoice, at: Date): Promise<{ changed: boolean; status: PaymentStatus }>;
  /** Marks the link paid; false when it already was (the caller then does nothing more). */
  markLinkPaid(tx: Tx, id: string, at: Date): Promise<boolean>;
  setWonDeal(tx: Tx, id: string, dealId: string | null): Promise<void>;
  list(tx: Tx, q: { personId?: string; dealId?: string; limit: number }): Promise<LinkRow[]>;
  stats(tx: Tx, since: Date): Promise<{ open: number; paid: number }>;
  /** The raw body of a stored webhook receipt. */
  receiptBody(tx: Tx, receiptId: string): Promise<Uint8Array | null>;
  purgePerson(tx: Tx, personId: string): Promise<number>;
}

type Rows<T> = { rows: T[]; rowCount?: number | null };
const exec = <T>(tx: Tx, text: SQL) => tx.execute(text) as unknown as Promise<Rows<T>>;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type LinkDb = {
  id: string;
  provider: string;
  external_id: string;
  person_id: string | null;
  deal_id: string | null;
  amount_minor: number | string;
  currency: string;
  description: string;
  url: string;
  status: 'open' | 'paid';
  sent_at: Date | string | null;
  dispatch_id: string | null;
  paid_at: Date | string | null;
  won_deal_id: string | null;
  created_at: Date | string;
};
const date = (v: Date | string | null) => (v === null ? null : new Date(v));
const toRow = (x: LinkDb): LinkRow => ({
  id: x.id,
  provider: x.provider,
  externalId: x.external_id,
  personId: x.person_id,
  dealId: x.deal_id,
  amountMinor: Number(x.amount_minor),
  currency: x.currency,
  description: x.description,
  url: x.url,
  status: x.status,
  sentAt: date(x.sent_at),
  dispatchId: x.dispatch_id,
  paidAt: date(x.paid_at),
  wonDealId: x.won_deal_id,
  createdAt: new Date(x.created_at),
});

const COLS = sql`id, provider, external_id, person_id, deal_id, amount_minor, currency, description, url, status, sent_at, dispatch_id, paid_at, won_deal_id, created_at`;

export const sqlRepo: PaymentsRepo = {
  async personExists(tx, personId) {
    if (!UUID_RE.test(personId)) return false;
    const r = await exec<{ id: string }>(tx, sql`select id from public.person where id = ${personId}::uuid and erased_at is null limit 1`);
    return r.rows.length > 0;
  },
  async activeProvider(tx) {
    const r = await exec<{ provider_id: string | null }>(tx, sql`select provider_id from public.tool_install where tool_id = 'payments' limit 1`);
    return r.rows[0]?.provider_id ?? null;
  },
  async insertLink(tx, l, at) {
    const r = await exec<LinkDb>(
      tx,
      sql`insert into tool_payments.payment_link
            (workspace_id, provider, external_id, person_id, deal_id, amount_minor, currency, description, url, created_at, updated_at)
          values (current_setting('app.workspace_id'), ${l.provider}, ${l.externalId}, ${l.personId}::uuid, ${l.dealId}::uuid,
            ${l.amountMinor}, ${l.currency}, ${l.description}, ${l.url}, ${at}::timestamptz, ${at}::timestamptz)
          returning ${COLS}`,
    );
    return toRow(r.rows[0]!);
  },
  async getLink(tx, id) {
    if (!UUID_RE.test(id)) return null;
    const r = await exec<LinkDb>(tx, sql`select ${COLS} from tool_payments.payment_link where id = ${id}::uuid limit 1`);
    return r.rows[0] ? toRow(r.rows[0]) : null;
  },
  async linkByExternal(tx, provider, externalId) {
    const r = await exec<LinkDb>(
      tx,
      sql`select ${COLS} from tool_payments.payment_link where provider = ${provider} and external_id = ${externalId} limit 1`,
    );
    return r.rows[0] ? toRow(r.rows[0]) : null;
  },
  async markSent(tx, id, dispatchId, at) {
    await exec(
      tx,
      sql`update tool_payments.payment_link set sent_at = coalesce(sent_at, ${at}::timestamptz), dispatch_id = ${dispatchId}, updated_at = ${at}::timestamptz
          where id = ${id}::uuid`,
    );
  },
  async recordInvoice(tx, i, at) {
    // Status rank: pending 0, failed 1, paid 2. The upsert only moves forward.
    const rank = (s: SQL) => sql`(case ${s} when 'paid' then 2 when 'failed' then 1 else 0 end)`;
    const r = await exec<{ status: PaymentStatus }>(
      tx,
      sql`insert into tool_payments.invoice as inv
            (workspace_id, link_id, provider, external_id, status, amount_minor, currency, paid_at, created_at, updated_at)
          values (current_setting('app.workspace_id'), ${i.linkId}::uuid, ${i.provider}, ${i.externalId}, ${i.status},
            ${i.amountMinor ?? null}, ${i.currency ?? null}, ${i.status === 'paid' ? at : null}::timestamptz, ${at}::timestamptz, ${at}::timestamptz)
          on conflict (workspace_id, provider, external_id) do update
            set status = excluded.status, paid_at = excluded.paid_at,
                amount_minor = coalesce(excluded.amount_minor, inv.amount_minor), currency = coalesce(excluded.currency, inv.currency),
                updated_at = excluded.updated_at
            where ${rank(sql`excluded.status`)} > ${rank(sql`inv.status`)}
          returning inv.status`,
    );
    if (r.rows[0]) return { changed: true, status: r.rows[0].status };
    const cur = await exec<{ status: PaymentStatus }>(
      tx,
      sql`select status from tool_payments.invoice where provider = ${i.provider} and external_id = ${i.externalId} limit 1`,
    );
    return { changed: false, status: cur.rows[0]?.status ?? i.status };
  },
  async markLinkPaid(tx, id, at) {
    const r = await exec<{ id: string }>(
      tx,
      sql`update tool_payments.payment_link set status = 'paid', paid_at = ${at}::timestamptz, updated_at = ${at}::timestamptz
          where id = ${id}::uuid and status <> 'paid' returning id`,
    );
    return r.rows.length > 0;
  },
  async setWonDeal(tx, id, dealId) {
    await exec(tx, sql`update tool_payments.payment_link set won_deal_id = ${dealId}::uuid where id = ${id}::uuid`);
  },
  async list(tx, q) {
    const limit = Math.max(1, Math.min(200, Math.floor(q.limit)));
    const conds: SQL[] = [];
    if (q.personId) conds.push(sql`person_id = ${q.personId}::uuid`);
    if (q.dealId) conds.push(sql`deal_id = ${q.dealId}::uuid`);
    const where = conds.length > 0 ? sql`where ${sql.join(conds, sql` and `)}` : sql``;
    const r = await exec<LinkDb>(tx, sql`select ${COLS} from tool_payments.payment_link ${where} order by created_at desc, id desc limit ${limit}`);
    return r.rows.map(toRow);
  },
  async stats(tx, since) {
    const r = await exec<{ open: number | string; paid: number | string }>(
      tx,
      sql`select count(*) filter (where status = 'open')::int as open,
                 count(*) filter (where status = 'paid' and paid_at >= ${since}::timestamptz)::int as paid
          from tool_payments.payment_link`,
    );
    return { open: Number(r.rows[0]?.open ?? 0), paid: Number(r.rows[0]?.paid ?? 0) };
  },
  async receiptBody(tx, receiptId) {
    if (!UUID_RE.test(receiptId)) return null;
    const r = await exec<{ body: Uint8Array | null }>(tx, sql`select body from public.webhook_receipt where id = ${receiptId}::uuid limit 1`);
    return r.rows[0]?.body ?? null;
  },
  async purgePerson(tx, personId) {
    const r = await exec<{ id: string }>(tx, sql`delete from tool_payments.payment_link where person_id = ${personId}::uuid returning id`);
    return r.rows.length;
  },
};
