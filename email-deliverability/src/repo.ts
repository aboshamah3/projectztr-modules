// Database access of the tool (ztr_app transaction, RLS-scoped). Reads core tables
// (`public.channel_account`, `public.dispatch`, `public.delivery_event`) and owns `tool_email_deliverability.*`.
import { sql } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import { DEFAULT_MIN_SENDS, type Breach, type DayCounts } from './rules.js';

export interface MailboxRow {
  id: string;
  address: string;
  status: string;
  dailyCap: number;
  dns: { mx?: boolean; spf?: string; dmarc?: string } | null;
}
export interface DayRow extends DayCounts {
  mailboxId: string;
  day: string;
}
export interface GuardRow {
  id: string;
  mailboxId: string;
  reason: Breach;
  originalCap: number;
  halvedCap: number;
  sends: number;
  bounceRate: number;
  complaintRate: number;
  openedAt: Date;
}
export interface InstallInfo {
  providerId: string | null;
  minSends: number;
}

export interface DeliverabilityRepo {
  install(tx: Tx): Promise<InstallInfo>;
  mailboxes(tx: Tx): Promise<MailboxRow[]>;
  /** Counts from core's delivery events since `sinceDay` (UTC date), one row per mailbox and day. */
  aggregate(tx: Tx, sinceDay: string): Promise<DayRow[]>;
  upsertDays(tx: Tx, rows: DayRow[], now: Date): Promise<void>;
  days(tx: Tx, sinceDay: string): Promise<DayRow[]>;
  openGuards(tx: Tx): Promise<GuardRow[]>;
  openGuard(tx: Tx, g: Omit<GuardRow, 'id' | 'openedAt'>, now: Date): Promise<string>;
  resolveGuard(tx: Tx, id: string, now: Date): Promise<void>;
}

export const sqlRepo: DeliverabilityRepo = {
  async install(tx) {
    const r = await tx.execute<{ provider_id: string | null; settings: { values?: Record<string, unknown> | null } | null }>(
      sql`select provider_id, settings from public.tool_install where tool_id = 'email-deliverability' limit 1`,
    );
    const v = r.rows[0]?.settings?.values?.minSends;
    return {
      providerId: r.rows[0]?.provider_id ?? null,
      minSends: typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : DEFAULT_MIN_SENDS,
    };
  },

  async mailboxes(tx) {
    const r = await tx.execute<{ id: string; address: string; status: string; daily_cap: number; dns: MailboxRow['dns'] }>(
      sql`select id, address, status, daily_cap, health->'dns' as dns from public.channel_account order by address`,
    );
    return r.rows.map((x) => ({ id: x.id, address: x.address, status: x.status, dailyCap: x.daily_cap, dns: x.dns ?? null }));
  },

  async aggregate(tx, sinceDay) {
    const r = await tx.execute<{ mailbox_id: string; day: string; kind: string; n: number }>(sql`
      select d.channel_account_id as mailbox_id,
             to_char((e.occurred_at at time zone 'UTC')::date, 'YYYY-MM-DD') as day,
             e.kind, count(distinct e.dispatch_id)::int as n
        from public.delivery_event e
        join public.dispatch d on d.id = e.dispatch_id
       where e.kind in ('accepted', 'bounced', 'complained')
         and d.channel_account_id is not null
         and (e.occurred_at at time zone 'UTC')::date >= ${sinceDay}::date
       group by 1, 2, 3`);
    const by = new Map<string, DayRow>();
    for (const x of r.rows) {
      const k = `${x.mailbox_id}|${x.day}`;
      const row = by.get(k) ?? { mailboxId: x.mailbox_id, day: x.day, sent: 0, bounced: 0, complained: 0 };
      if (x.kind === 'accepted') row.sent = x.n;
      else if (x.kind === 'bounced') row.bounced = x.n;
      else row.complained = x.n;
      by.set(k, row);
    }
    return [...by.values()];
  },

  async upsertDays(tx, rows, now) {
    for (const x of rows) {
      await tx.execute(sql`
        insert into tool_email_deliverability.mailbox_day (workspace_id, mailbox_id, day, sent, bounced, complained, updated_at)
        values (current_setting('app.workspace_id'), ${x.mailboxId}::uuid, ${x.day}::date, ${x.sent}, ${x.bounced}, ${x.complained}, ${now})
        on conflict (workspace_id, mailbox_id, day)
        do update set sent = excluded.sent, bounced = excluded.bounced, complained = excluded.complained, updated_at = excluded.updated_at`);
    }
  },

  async days(tx, sinceDay) {
    const r = await tx.execute<{ mailbox_id: string; day: string; sent: number; bounced: number; complained: number }>(sql`
      select mailbox_id, to_char(day, 'YYYY-MM-DD') as day, sent, bounced, complained
        from tool_email_deliverability.mailbox_day where day >= ${sinceDay}::date order by day`);
    return r.rows.map((x) => ({ mailboxId: x.mailbox_id, day: x.day, sent: x.sent, bounced: x.bounced, complained: x.complained }));
  },

  async openGuards(tx) {
    const r = await tx.execute<{
      id: string; mailbox_id: string; reason: Breach; original_cap: number; halved_cap: number;
      sends: number; bounce_rate: string; complaint_rate: string; opened_at: Date | string;
    }>(sql`select id, mailbox_id, reason, original_cap, halved_cap, sends, bounce_rate, complaint_rate, opened_at
             from tool_email_deliverability.guard where resolved_at is null order by opened_at`);
    return r.rows.map((x) => ({
      id: x.id, mailboxId: x.mailbox_id, reason: x.reason, originalCap: x.original_cap, halvedCap: x.halved_cap,
      sends: x.sends, bounceRate: Number(x.bounce_rate), complaintRate: Number(x.complaint_rate), openedAt: new Date(x.opened_at),
    }));
  },

  async openGuard(tx, g, now) {
    const r = await tx.execute<{ id: string }>(sql`
      insert into tool_email_deliverability.guard
        (workspace_id, mailbox_id, reason, original_cap, halved_cap, sends, bounce_rate, complaint_rate, opened_at)
      values (current_setting('app.workspace_id'), ${g.mailboxId}::uuid, ${g.reason}, ${g.originalCap}, ${g.halvedCap},
              ${g.sends}, ${g.bounceRate}, ${g.complaintRate}, ${now})
      returning id`);
    const id = r.rows[0]!.id;
    await tx.execute(sql`insert into tool_email_deliverability.guard_event (workspace_id, guard_id, kind, at)
      values (current_setting('app.workspace_id'), ${id}::uuid, 'halved', ${now})`);
    return id;
  },

  async resolveGuard(tx, id, now) {
    await tx.execute(sql`update tool_email_deliverability.guard set resolved_at = ${now} where id = ${id}::uuid`);
    await tx.execute(sql`insert into tool_email_deliverability.guard_event (workspace_id, guard_id, kind, at)
      values (current_setting('app.workspace_id'), ${id}::uuid, 'resolved', ${now})`);
  },
};
