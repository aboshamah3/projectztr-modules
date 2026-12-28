// Read-only reports over the core event log. Tool code runs on the action's ztr_app transaction,
// so RLS scopes every statement to the workspace; each statement also filters `workspace_id`
// explicitly so the event indexes are used.
//
// Funnel (a cohort funnel, counted in distinct people):
//   sourced   = people in the cohort: added in the window, seen as `person.created` or as a new person
//               row (imports and forms emit no `person.created`) (by campaign: `enrollment.created`)
//   contacted = cohort people with a `dispatch.accepted` event since the cohort start
//   replied   = ... `reply.received`
//   booked    = ... `booking.booked` (emitted by the booking tool, payload `personId`)
//   won       = ... `deal.won`
// A merged-away person counts as the person they were merged into, and is not sourced on their own.
import { sql } from 'drizzle-orm';
import type { Tx } from '@ztr/db';

export const STAGES = ['sourced', 'contacted', 'replied', 'booked', 'won'] as const;
export type Stage = (typeof STAGES)[number];

export interface FunnelCounts {
  sourced: number;
  contacted: number;
  replied: number;
  booked: number;
  won: number;
}
export interface BreakdownRow extends FunnelCounts {
  group: string;
  label: string;
}
/** `analytics.summary`: distinct people per stage event in a date window, and the won deals' value. */
export interface SummaryCounts {
  contacted: number;
  replied: number;
  booked: number;
  won: number;
  /** Value of the deals won in the window, per currency (`''` for deals saved without one). */
  wonValue: { currency: string; cents: number }[];
}
export interface Window {
  since: Date;
  until: Date;
}

export interface AnalyticsRepo {
  funnel(tx: Tx, workspaceId: string, w: Window, campaignId?: string): Promise<FunnelCounts>;
  breakdown(tx: Tx, workspaceId: string, w: Window, by: 'campaign' | 'source'): Promise<BreakdownRow[]>;
  summary(tx: Tx, workspaceId: string, w: Window): Promise<SummaryCounts>;
}

/** Event types that mark each later stage. */
export const STAGE_EVENTS: Record<Exclude<Stage, 'sourced'>, string[]> = {
  contacted: ['dispatch.accepted'],
  replied: ['reply.received'],
  booked: ['booking.booked'],
  won: ['deal.won'],
};
const LATER_TYPES = Object.values(STAGE_EVENTS).flat();

// Only well-formed person ids are read, so a malformed payload can never break a report.
const PID = sql`payload->>'personId'`;
const UUID_RE = sql`'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`;

/** `live(from_id, to_id)`: each merged-away person and whom they are now (merges can chain). */
const liveCte = (ws: string) => sql`hop as (
    select from_id::text as from_id, to_id::text as to_id from entity_redirect
    where workspace_id = ${ws} and entity_type = 'person' and undone_at is null
  ), live(from_id, to_id) as (
    select from_id, to_id from hop
    union
    select l.from_id, h.to_id from live l join hop h on h.from_id = l.to_id
  )`;
/** The person an event's `personId` stands for today. */
const NOW_PID = sql`coalesce((select l.to_id from live l where l.from_id = ${PID} and l.to_id not in (select from_id from hop)), ${PID})`;

/** The `reached(pid, type)` CTE: who had a later-stage event since the window start. */
const reachedCte = (ws: string, since: Date) => sql`reached as (
    select distinct ${NOW_PID} as pid, type
    from event
    where workspace_id = ${ws} and occurred_at >= ${since.toISOString()}::timestamptz
      and type in (${sql.join(LATER_TYPES.map((t) => sql`${t}`), sql`, `)})
      and ${PID} ~ ${UUID_RE}
  )`;

/** `added(pid)`: the people who came in during the window, however they came in. */
const addedCte = (ws: string, w: Window) => sql`added as (
    select pid from (
      select ${PID} as pid from event
      where workspace_id = ${ws} and type = 'person.created' and ${PID} ~ ${UUID_RE}
        and occurred_at >= ${w.since.toISOString()}::timestamptz and occurred_at < ${w.until.toISOString()}::timestamptz
      union
      select id::text from person
      where workspace_id = ${ws} and created_at >= ${w.since.toISOString()}::timestamptz and created_at < ${w.until.toISOString()}::timestamptz
    ) x
    where pid not in (select from_id from hop)
  )`;

/** The per-group counting select over `cohort(grp, pid)` and `reached`. */
const counting = sql`
  select c.grp as grp,
    count(distinct c.pid)::int as sourced,
    count(distinct c.pid) filter (where r.type in (${sql.join(STAGE_EVENTS.contacted.map((t) => sql`${t}`), sql`, `)}))::int as contacted,
    count(distinct c.pid) filter (where r.type in (${sql.join(STAGE_EVENTS.replied.map((t) => sql`${t}`), sql`, `)}))::int as replied,
    count(distinct c.pid) filter (where r.type in (${sql.join(STAGE_EVENTS.booked.map((t) => sql`${t}`), sql`, `)}))::int as booked,
    count(distinct c.pid) filter (where r.type in (${sql.join(STAGE_EVENTS.won.map((t) => sql`${t}`), sql`, `)}))::int as won
  from cohort c left join reached r on r.pid = c.pid
  group by c.grp`;

interface Raw extends Record<string, unknown> {
  grp: string | null;
  sourced: number;
  contacted: number;
  replied: number;
  booked: number;
  won: number;
}
const counts = (r: Raw | undefined): FunnelCounts => ({
  sourced: r?.sourced ?? 0,
  contacted: r?.contacted ?? 0,
  replied: r?.replied ?? 0,
  booked: r?.booked ?? 0,
  won: r?.won ?? 0,
});

const inList = (types: string[]) => sql.join(types.map((t) => sql`${t}`), sql`, `);

export const sqlRepo: AnalyticsRepo = {
  async summary(tx, ws, w) {
    const win = sql`occurred_at >= ${w.since.toISOString()}::timestamptz and occurred_at < ${w.until.toISOString()}::timestamptz`;
    const r = await tx.execute<{ contacted: number; replied: number; booked: number; won: number }>(sql`
      with recursive ${liveCte(ws)}, ev as (
        select type, ${NOW_PID} as pid from event
        where workspace_id = ${ws} and ${win} and type in (${inList(LATER_TYPES)}) and ${PID} ~ ${UUID_RE}
      )
      select
        count(distinct pid) filter (where type in (${inList(STAGE_EVENTS.contacted)}))::int as contacted,
        count(distinct pid) filter (where type in (${inList(STAGE_EVENTS.replied)}))::int as replied,
        count(distinct pid) filter (where type in (${inList(STAGE_EVENTS.booked)}))::int as booked,
        count(distinct pid) filter (where type in (${inList(STAGE_EVENTS.won)}))::int as won
      from ev`);
    // Each deal won in the window counts once (a deal reopened and won again is still one deal),
    // whether or not it has a person.
    const v = await tx.execute<{ currency: string; cents: string }>(sql`
      select coalesce(d.currency, '') as currency, sum(d.value_cents)::text as cents
      from deal d
      where d.workspace_id = ${ws} and d.value_cents is not null
        and d.id::text in (
          select payload->>'dealId' from event
          where workspace_id = ${ws} and ${win} and type in (${inList(STAGE_EVENTS.won)})
        )
      group by 1 order by 1`);
    const c = r.rows[0];
    return {
      contacted: c?.contacted ?? 0,
      replied: c?.replied ?? 0,
      booked: c?.booked ?? 0,
      won: c?.won ?? 0,
      wonValue: v.rows.map((x) => ({ currency: x.currency, cents: Number(x.cents) })),
    };
  },

  async funnel(tx, ws, w, campaignId) {
    const cohort = campaignId
      ? sql`cohort as (select 'all' as grp, ${NOW_PID} as pid from event
            where workspace_id = ${ws} and type = 'enrollment.created' and payload->>'campaignId' = ${campaignId}
              and occurred_at >= ${w.since.toISOString()}::timestamptz and occurred_at < ${w.until.toISOString()}::timestamptz
              and ${PID} ~ ${UUID_RE})`
      : sql`${addedCte(ws, w)}, cohort as (select 'all' as grp, pid from added)`;
    const r = await tx.execute<Raw>(sql`with recursive ${liveCte(ws)}, ${cohort}, ${reachedCte(ws, w.since)} ${counting}`);
    return counts(r.rows[0]);
  },

  async breakdown(tx, ws, w, by) {
    const win = sql`occurred_at >= ${w.since.toISOString()}::timestamptz and occurred_at < ${w.until.toISOString()}::timestamptz`;
    if (by === 'campaign') {
      const r = await tx.execute<Raw & { label: string | null }>(sql`
        with recursive ${liveCte(ws)}, cohort as (
          select payload->>'campaignId' as grp, ${NOW_PID} as pid from event
          where workspace_id = ${ws} and type = 'enrollment.created' and ${win}
            and payload->>'campaignId' is not null and ${PID} ~ ${UUID_RE}
        ), ${reachedCte(ws, w.since)}, tot as (${counting})
        select tot.*, j.name as label from tot left join campaign j on j.workspace_id = ${ws} and j.id::text = tot.grp
        order by tot.sourced desc, tot.grp`);
      return r.rows.map((x) => ({ group: x.grp ?? 'unknown', label: x.label ?? 'Deleted campaign', ...counts(x) }));
    }
    // By source: the source record behind the person's earliest field assertion.
    const r = await tx.execute<Raw>(sql`
      with recursive ${liveCte(ws)}, ${addedCte(ws, w)}, cohort as (
        select coalesce(s.src, 'unknown') as grp, c.pid as pid
        from added c
        left join lateral (
          select coalesce(sr.tool_id, sr.source) as src
          from field_assertion fa join source_record sr on sr.id = fa.source_record_id
          where fa.workspace_id = ${ws} and fa.entity_type = 'person' and fa.entity_id::text = c.pid
          order by fa.observed_at asc, fa.id asc limit 1
        ) s on true
      ), ${reachedCte(ws, w.since)}
      ${counting}
      order by 2 desc, 1`);
    return r.rows.map((x) => ({ group: x.grp ?? 'unknown', label: x.grp ?? 'unknown', ...counts(x) }));
  },
};
