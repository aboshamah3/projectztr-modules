// Database access of the booking tool. Tool code runs in-process on a ztr_app transaction with
// `app.workspace_id` set, so RLS scopes every statement (tool tables and the core tables read
// here: person, contact_point, webhook_receipt).
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import type { ParsedBooking } from './common.js';

export interface BookingRow {
  id: string;
  provider: string;
  externalId: string;
  personId: string | null;
  status: 'booked' | 'cancelled';
  startsAt: Date;
  endsAt: Date;
  attendeeEmail: string | null;
  attendeeName: string | null;
  title: string | null;
  campaignsEnded: number;
  stageMoved: boolean;
  /** The deal this booking is for (moved, or assigned by hand); null when none is known. */
  dealId: string | null;
  /** True while the person has several open deals and nobody has picked the one this is for. */
  needsDeal: boolean;
  createdAt: Date;
}

export interface BookingRepo {
  /** True when the person exists in this workspace and is not erased. */
  personExists(tx: Tx, personId: string): Promise<boolean>;
  /** The provider chosen for this tool in this workspace (`tool_install.provider_id`), if any. */
  activeProvider(tx: Tx): Promise<string | null>;
  /** The person holding this email address in this workspace, if any. */
  personByEmail(tx: Tx, email: string): Promise<string | null>;
  /** Inserts the booking; null when (provider, externalId) is already booked here (duplicate). */
  insertBooking(tx: Tx, provider: string, b: Omit<ParsedBooking, 'personId'> & { personId: string | null }, at: Date): Promise<string | null>;
  /** Marks a booking cancelled; false when it is unknown or already cancelled. */
  /** Cancels a booked booking; returns its id and person, or null when nothing was booked. */
  cancelBooking(tx: Tx, provider: string, externalId: string, at: Date): Promise<{ id: string; personId: string | null } | null>;
  markOutcome(tx: Tx, id: string, o: { campaignsEnded: number; stageMoved: boolean }): Promise<void>;
  /** Sets the booking's deal (or none) and whether it still needs one picked. */
  setDeal(tx: Tx, id: string, o: { dealId: string | null; needsDeal: boolean; stageMoved?: boolean }): Promise<void>;
  get(tx: Tx, id: string): Promise<BookingRow | null>;
  /** Stores a booking link handed out for a person (and deal, when known). */
  insertLink(tx: Tx, l: { personId: string; dealId: string | null; provider: string }, at: Date, expiresAt: Date): Promise<void>;
  /**
   * The most recent link handed out for the person and a deal that has not expired at `now`. A link
   * handed out without a deal (the inbox's Insert booking link) names no deal, so it never shadows one.
   */
  latestLink(tx: Tx, personId: string, now: Date): Promise<{ dealId: string | null } | null>;
  list(tx: Tx, q: { personId?: string; dealId?: string; needsDeal?: boolean; limit: number }): Promise<BookingRow[]>;
  countSince(tx: Tx, since: Date): Promise<number>;
  /** The raw body of a stored webhook receipt. */
  receiptBody(tx: Tx, receiptId: string): Promise<Uint8Array | null>;
  purgePerson(tx: Tx, personId: string): Promise<number>;
}

type Rows<T> = { rows: T[]; rowCount?: number | null };
const exec = <T>(tx: Tx, text: SQL) => tx.execute(text) as unknown as Promise<Rows<T>>;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type BookingDb = {
  id: string;
  provider: string;
  external_id: string;
  person_id: string | null;
  status: 'booked' | 'cancelled';
  starts_at: Date | string;
  ends_at: Date | string;
  attendee_email: string | null;
  attendee_name: string | null;
  title: string | null;
  campaigns_ended: number;
  stage_moved: boolean;
  deal_id: string | null;
  needs_deal: boolean;
  created_at: Date | string;
};
const toRow = (x: BookingDb): BookingRow => ({
  id: x.id,
  provider: x.provider,
  externalId: x.external_id,
  personId: x.person_id,
  status: x.status,
  startsAt: new Date(x.starts_at),
  endsAt: new Date(x.ends_at),
  attendeeEmail: x.attendee_email,
  attendeeName: x.attendee_name,
  title: x.title,
  campaignsEnded: Number(x.campaigns_ended),
  stageMoved: x.stage_moved,
  dealId: x.deal_id ?? null,
  needsDeal: x.needs_deal === true,
  createdAt: new Date(x.created_at),
});

const COLS = sql`id, provider, external_id, person_id, status, starts_at, ends_at, attendee_email, attendee_name, title, campaigns_ended, stage_moved, deal_id, needs_deal, created_at`;

export const sqlRepo: BookingRepo = {
  async personExists(tx, personId) {
    if (!UUID_RE.test(personId)) return false;
    const r = await exec<{ id: string }>(tx, sql`select id from public.person where id = ${personId}::uuid and erased_at is null limit 1`);
    return r.rows.length > 0;
  },
  async activeProvider(tx) {
    const r = await exec<{ provider_id: string | null }>(tx, sql`select provider_id from public.tool_install where tool_id = 'booking' limit 1`);
    return r.rows[0]?.provider_id ?? null;
  },
  async personByEmail(tx, email) {
    const r = await exec<{ person_id: string }>(
      tx,
      sql`select cp.person_id from public.contact_point cp join public.person p on p.id = cp.person_id
          where cp.kind = 'email' and cp.value_canonical = ${email.trim().toLowerCase()} and p.erased_at is null
          order by cp.created_at asc limit 1`,
    );
    return r.rows[0]?.person_id ?? null;
  },
  async insertBooking(tx, provider, b, at) {
    const r = await exec<{ id: string }>(
      tx,
      sql`insert into tool_booking.booking
            (workspace_id, provider, external_id, person_id, starts_at, ends_at, attendee_email, attendee_name, title, created_at, updated_at)
          values (current_setting('app.workspace_id'), ${provider}, ${b.externalId}, ${b.personId}::uuid, ${b.startsAt}::timestamptz,
            ${b.endsAt}::timestamptz, ${b.attendeeEmail ?? null}, ${b.attendeeName ?? null}, ${b.title ?? null}, ${at}::timestamptz, ${at}::timestamptz)
          on conflict (workspace_id, provider, external_id) do nothing
          returning id`,
    );
    const id = r.rows[0]?.id ?? null;
    if (id) {
      await exec(tx, sql`insert into tool_booking.booking_event (workspace_id, booking_id, kind, at)
                         values (current_setting('app.workspace_id'), ${id}::uuid, ${b.kind === 'rescheduled' ? 'rescheduled' : 'booked'}, ${at}::timestamptz)`);
    }
    return id;
  },
  async cancelBooking(tx, provider, externalId, at) {
    const r = await exec<{ id: string; person_id: string | null }>(
      tx,
      sql`update tool_booking.booking set status = 'cancelled', updated_at = ${at}::timestamptz
          where provider = ${provider} and external_id = ${externalId} and status = 'booked' returning id, person_id`,
    );
    const id = r.rows[0]?.id;
    if (!id) return null;
    await exec(tx, sql`insert into tool_booking.booking_event (workspace_id, booking_id, kind, at)
                       values (current_setting('app.workspace_id'), ${id}::uuid, 'cancelled', ${at}::timestamptz)`);
    return { id, personId: r.rows[0]!.person_id ?? null };
  },
  async markOutcome(tx, id, o) {
    await exec(tx, sql`update tool_booking.booking set campaigns_ended = ${o.campaignsEnded}, stage_moved = ${o.stageMoved} where id = ${id}::uuid`);
  },
  async setDeal(tx, id, o) {
    const moved = o.stageMoved === undefined ? sql`stage_moved` : sql`${o.stageMoved}`;
    await exec(tx, sql`update tool_booking.booking set deal_id = ${o.dealId}::uuid, needs_deal = ${o.needsDeal}, stage_moved = ${moved}, updated_at = now() where id = ${id}::uuid`);
  },
  async get(tx, id) {
    if (!UUID_RE.test(id)) return null;
    const r = await exec<BookingDb>(tx, sql`select ${COLS} from tool_booking.booking where id = ${id}::uuid limit 1`);
    return r.rows[0] ? toRow(r.rows[0]) : null;
  },
  async insertLink(tx, l, at, expiresAt) {
    await exec(
      tx,
      sql`insert into tool_booking.booking_link (workspace_id, person_id, deal_id, provider, created_at, expires_at)
          values (current_setting('app.workspace_id'), ${l.personId}::uuid, ${l.dealId}::uuid, ${l.provider}, ${at}::timestamptz, ${expiresAt}::timestamptz)`,
    );
  },
  async latestLink(tx, personId, now) {
    if (!UUID_RE.test(personId)) return null;
    const r = await exec<{ deal_id: string | null }>(
      tx,
      sql`select deal_id from tool_booking.booking_link where person_id = ${personId}::uuid and deal_id is not null and expires_at > ${now}::timestamptz
          order by created_at desc, id desc limit 1`,
    );
    return r.rows[0] ? { dealId: r.rows[0].deal_id ?? null } : null;
  },
  async list(tx, q) {
    const limit = Math.max(1, Math.min(200, Math.floor(q.limit)));
    const conds: SQL[] = [];
    if (q.personId) conds.push(sql`person_id = ${q.personId}::uuid`);
    if (q.dealId) conds.push(sql`deal_id = ${q.dealId}::uuid`);
    if (q.needsDeal !== undefined) conds.push(sql`needs_deal = ${q.needsDeal}`);
    const where = conds.length > 0 ? sql`where ${sql.join(conds, sql` and `)}` : sql``;
    const r = await exec<BookingDb>(tx, sql`select ${COLS} from tool_booking.booking ${where} order by starts_at desc, id desc limit ${limit}`);
    return r.rows.map(toRow);
  },
  async countSince(tx, since) {
    const r = await exec<{ n: number | string }>(tx, sql`select count(*)::int as n from tool_booking.booking where status = 'booked' and created_at >= ${since}::timestamptz`);
    return Number(r.rows[0]?.n ?? 0);
  },
  async receiptBody(tx, receiptId) {
    if (!UUID_RE.test(receiptId)) return null;
    const r = await exec<{ body: Uint8Array | null }>(tx, sql`select body from public.webhook_receipt where id = ${receiptId}::uuid limit 1`);
    return r.rows[0]?.body ?? null;
  },
  async purgePerson(tx, personId) {
    await exec(tx, sql`delete from tool_booking.booking_link where person_id = ${personId}::uuid`);
    const r = await exec<{ id: string }>(tx, sql`delete from tool_booking.booking where person_id = ${personId}::uuid returning id`);
    return r.rows.length;
  },
};
