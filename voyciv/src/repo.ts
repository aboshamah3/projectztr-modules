// Database access of the VoyCiv tool (schema tool_voyciv). Tool code runs in-process on the
// caller's ztr_app transaction, so every statement is scoped by RLS to the workspace; inserts take
// workspace_id from `app.workspace_id`. Shared by launch, stops, sync, senders
// and panels.
import { sql } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import { launchRef, storeKeys } from './provider.js';

export type CampaignState = 'draft' | 'running' | 'paused' | 'stopped' | 'failed';
export type ProspectState =
  | 'pending'
  | 'handed_off'
  | 'excluded'
  | 'rejected'
  | 'active'
  | 'finished'
  | 'bounced'
  | 'unsubscribed'
  | 'failed'
  | 'removed';
export type SenderState = 'ok' | 'warming' | 'disconnected' | 'paused' | 'unknown';
export type EventType = 'sent' | 'opened' | 'clicked' | 'replied' | 'bounced' | 'unsubscribed' | 'failed';

export interface CampaignStats {
  sent?: number;
  opened?: number;
  clicked?: number;
  replied?: number;
  bounced?: number;
  unsubscribed?: number;
}

export interface CampaignRow {
  id: string;
  campaignId: string;
  upstreamId: string | null;
  autoSendLimitId: string | null;
  /** Core's `campaign_launch` this campaign sends for (migration 0004; null until linked). */
  launchId: string | null;
  name: string;
  state: CampaignState;
  dailyCap: number;
  senderIds: string[];
  stats: CampaignStats;
  autoPausedReason: string | null;
  syncedAt: Date | null;
  createdAt: Date;
}

export interface ProspectRow {
  id: string;
  campaignId: string;
  personId: string;
  enrolmentId: string | null;
  upstreamId: string | null;
  state: ProspectState;
  reason: string | null;
  removedAt: Date | null;
  removeAttempts: number;
  removeError: string | null;
  updatedAt: Date;
}

export interface SenderRow {
  id: string;
  upstreamId: string;
  address: string;
  state: SenderState;
  dailyLimit: number;
  dns: unknown;
  checkedAt: Date | null;
}

export interface EventRow {
  upstreamEventId: string;
  type: EventType;
  at: Date;
  campaignId: string | null;
  enrolmentId: string | null;
  stepIndex: number | null;
}

export interface InstallInfo {
  providerId: string | null;
  state: string | null;
  settings: Record<string, unknown>;
}

/** A text[] parameter (drizzle would expand a JS array into a parameter list). */
const textArray = (a: readonly string[]) => sql`array(select jsonb_array_elements_text(${JSON.stringify(a)}::jsonb))`;

const date = (v: Date | string | null): Date | null => (v === null ? null : new Date(v));

type CampaignDb = {
  id: string;
  campaign_id: string;
  upstream_id: string | null;
  auto_send_limit_id: string | null;
  launch_id: string | null;
  name: string;
  state: CampaignState;
  daily_cap: number;
  sender_ids: string[];
  stats: CampaignStats | null;
  auto_paused_reason: string | null;
  synced_at: Date | string | null;
  created_at: Date | string;
};
const campaignOf = (r: CampaignDb): CampaignRow => ({
  id: r.id,
  campaignId: r.campaign_id,
  upstreamId: r.upstream_id,
  autoSendLimitId: r.auto_send_limit_id,
  launchId: r.launch_id,
  name: r.name,
  state: r.state,
  dailyCap: r.daily_cap,
  senderIds: r.sender_ids ?? [],
  stats: r.stats ?? {},
  autoPausedReason: r.auto_paused_reason,
  syncedAt: date(r.synced_at),
  createdAt: new Date(r.created_at),
});
const CAMPAIGN_COLS = sql`id, campaign_id, upstream_id, auto_send_limit_id, launch_id, name, state, daily_cap, sender_ids, stats, auto_paused_reason, synced_at, created_at`;

type ProspectDb = {
  id: string;
  campaign_id: string;
  person_id: string;
  enrolment_id: string | null;
  upstream_id: string | null;
  state: ProspectState;
  reason: string | null;
  removed_at: Date | string | null;
  remove_attempts: number;
  remove_error: string | null;
  updated_at: Date | string;
};
const prospectOf = (r: ProspectDb): ProspectRow => ({
  id: r.id,
  campaignId: r.campaign_id,
  personId: r.person_id,
  enrolmentId: r.enrolment_id,
  upstreamId: r.upstream_id,
  state: r.state,
  reason: r.reason,
  removedAt: date(r.removed_at),
  removeAttempts: r.remove_attempts,
  removeError: r.remove_error,
  updatedAt: new Date(r.updated_at),
});
const PROSPECT_COLS = sql`id, campaign_id, person_id, enrolment_id, upstream_id, state, reason, removed_at, remove_attempts, remove_error, updated_at`;

/**
 * Core's marks (apps/core/src/sequence/handover.ts): VoyCiv may have a person of a launch, and core has no other
 * record of it because the answer was lost. One `tool_kv` row per person and launch; without `stoppedAt` VoyCiv may
 * still write to them. The lookups follow core's: the primary key serves them, and `offset 0` keeps it that way.
 */
const MARK = 'handover:';
const openMark = sql`tool_id = 'voyciv' and not (value ? 'stoppedAt')`;
const anyMark = sql`key between ${`${MARK}00000000-`} and ${`${MARK}ffffffff-ffff-ffff-ffff-ffffffffffff:ffffffff-ffff-ffff-ffff-ffffffffffff`} and starts_with(key, ${MARK})`;
const marksOfPerson = (personId: string) => sql`
  select value from public.tool_kv
   where ${openMark} and starts_with(key, ${`${MARK}${personId}:`})
     and key between ${`${MARK}${personId}:00000000-0000-0000-0000-000000000000`} and ${`${MARK}${personId}:ffffffff-ffff-ffff-ffff-ffffffffffff`}`;
const marksOfLaunch = (launchId: string) => sql`
  select k.key, k.value from public.campaign_launch_recipient r
   cross join lateral (
     select key, value from public.tool_kv where ${openMark} and key = ${MARK}::text || r.person_id || ':' || r.launch_id offset 0
   ) k
   where r.launch_id = ${launchId}::uuid`;

/** Nobody VoyCiv has under this enrolment is known to core: no step was handed over. */
const noSteps = sql`not exists (select 1 from public.dispatch d where d.enrollment_id = p.enrolment_id and d.provider = 'sequence.run@1')`;

export const repo = {
  async install(tx: Tx): Promise<InstallInfo> {
    const r = await tx.execute<{ provider_id: string | null; state: string | null; settings: { values?: Record<string, unknown> | null } | null }>(
      sql`select provider_id, state, settings from public.tool_install where tool_id = 'voyciv' limit 1`,
    );
    const row = r.rows[0];
    return { providerId: row?.provider_id ?? null, state: row?.state ?? null, settings: (row?.settings?.values ?? {}) as Record<string, unknown> };
  },

  // ---- campaigns ----------------------------------------------------------------------------

  async insertCampaign(
    tx: Tx,
    c: { campaignId: string; autoSendLimitId: string | null; name: string; dailyCap: number; senderIds: string[]; upstreamId?: string | null; state?: CampaignState },
  ): Promise<CampaignRow> {
    const r = await tx.execute<CampaignDb>(sql`
      insert into tool_voyciv.voyciv_campaign (workspace_id, campaign_id, auto_send_limit_id, name, daily_cap, sender_ids, upstream_id, state)
      values (current_setting('app.workspace_id'), ${c.campaignId}::uuid, ${c.autoSendLimitId}::uuid, ${c.name}, ${c.dailyCap},
              ${textArray(c.senderIds)}, ${c.upstreamId ?? null}, ${c.state ?? 'draft'})
      returning ${CAMPAIGN_COLS}`);
    return campaignOf(r.rows[0]!);
  },

  async campaign(tx: Tx, id: string): Promise<CampaignRow | null> {
    const r = await tx.execute<CampaignDb>(sql`select ${CAMPAIGN_COLS} from tool_voyciv.voyciv_campaign where id = ${id}::uuid`);
    return r.rows[0] ? campaignOf(r.rows[0]) : null;
  },

  async campaignByUpstream(tx: Tx, upstreamId: string): Promise<CampaignRow | null> {
    const r = await tx.execute<CampaignDb>(sql`select ${CAMPAIGN_COLS} from tool_voyciv.voyciv_campaign where upstream_id = ${upstreamId}`);
    return r.rows[0] ? campaignOf(r.rows[0]) : null;
  },

  /** The campaign launched under `autoSendLimitId` (one per auto-send limit, unique index). */
  async campaignByAutoSendLimit(tx: Tx, autoSendLimitId: string): Promise<CampaignRow | null> {
    const r = await tx.execute<CampaignDb>(sql`select ${CAMPAIGN_COLS} from tool_voyciv.voyciv_campaign where auto_send_limit_id = ${autoSendLimitId}::uuid`);
    return r.rows[0] ? campaignOf(r.rows[0]) : null;
  },

  async campaigns(tx: Tx, q: { campaignId?: string; states?: CampaignState[]; limit?: number } = {}): Promise<CampaignRow[]> {
    const states = q.states ? sql`state = any(${textArray(q.states)})` : sql`true`;
    const r = await tx.execute<CampaignDb>(sql`
      select ${CAMPAIGN_COLS} from tool_voyciv.voyciv_campaign
       where (${q.campaignId ?? null}::uuid is null or campaign_id = ${q.campaignId ?? null}::uuid)
         and ${states}
       order by created_at desc, id
       limit ${q.limit ?? 200}`);
    return r.rows.map(campaignOf);
  },

  /**
   * The campaigns sending for a core launch: linked by `launch_id`, or (not yet linked) running
   * under one of the launch's auto-send limits, which are linked here.
   */
  async campaignsForLaunch(tx: Tx, launchId: string, autoSendLimitIds: readonly string[] = []): Promise<CampaignRow[]> {
    if (autoSendLimitIds.length > 0) {
      await tx.execute(sql`
        update tool_voyciv.voyciv_campaign set launch_id = ${launchId}::uuid, updated_at = now()
         where launch_id is null and auto_send_limit_id = any(${textArray(autoSendLimitIds)}::uuid[])`);
    }
    const r = await tx.execute<CampaignDb>(sql`
      select ${CAMPAIGN_COLS} from tool_voyciv.voyciv_campaign where launch_id = ${launchId}::uuid order by created_at, id`);
    return r.rows.map(campaignOf);
  },

  /**
   * Records the campaigns of launches with open marks that name `personId`, `launchId` or a launch of the core
   * campaign `campaignId`, so that stops find them like any other. A campaign with open marks counts as running,
   * also when it was paused before: a second yes may have started it again and lost its answer too.
   */
  async recordHandovers(tx: Tx, q: { personId: string } | { launchId: string } | { campaignId: string }): Promise<void> {
    const found =
      'personId' in q
        ? sql`select distinct value->>'launchId' as id from (${marksOfPerson(q.personId)}) m`
        : 'launchId' in q
          ? sql`select ${q.launchId}::text as id where exists (${marksOfLaunch(q.launchId)})`
          : sql`select l.id::text as id from public.campaign_launch l
                 where l.campaign_id = ${q.campaignId}::uuid
                   and exists (
                     select 1 from public.campaign_launch_recipient r
                      cross join lateral (
                        select 1 from public.tool_kv where ${openMark} and key = ${MARK}::text || r.person_id || ':' || r.launch_id offset 0
                      ) k
                      where r.launch_id = l.id)`;
    for (const { id } of (await tx.execute<{ id: string }>(sql`${found} order by 1`)).rows) await this.recordHandover(tx, id);
  },

  /** The campaign of one launch and the people of its open marks; its VoyCiv id, when the provider noted one. */
  async recordHandover(tx: Tx, launchId: string): Promise<void> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`voyciv:launch:${launchId}`}, 0))`);
    const mine = sql`launch_id = ${launchId}::uuid`;
    await tx.execute(sql`
      insert into tool_voyciv.voyciv_campaign (workspace_id, campaign_id, launch_id, name, daily_cap, sender_ids, upstream_id, state)
      select current_setting('app.workspace_id'), l.campaign_id, l.id, left(c.name, 200), greatest(1, coalesce(l.max_per_day, 1)),
             array(select a.id from jsonb_array_elements(l.senders) s, jsonb_array_elements_text(s->'accountIds') a(id) where s->>'toolId' = 'voyciv'),
             (select value->>'campaignId' from public.tool_kv where tool_id = 'voyciv' and key = ${storeKeys.create(launchRef(launchId))}),
             'running'
        from public.campaign_launch l join public.campaign c on c.id = l.campaign_id
       where l.id = ${launchId}::uuid and not exists (select 1 from tool_voyciv.voyciv_campaign where ${mine})
      on conflict do nothing`);
    await tx.execute(sql`
      update tool_voyciv.voyciv_campaign set state = 'running', auto_paused_reason = null, updated_at = now() where ${mine} and state <> 'running'`);
    await tx.execute(sql`
      insert into tool_voyciv.voyciv_prospect (workspace_id, campaign_id, person_id, enrolment_id, state)
      select current_setting('app.workspace_id'), c.id, (m.value->>'personId')::uuid, (m.value->>'enrolmentId')::uuid, 'handed_off'
        from (${marksOfLaunch(launchId)}) m
        cross join (select id from tool_voyciv.voyciv_campaign where ${mine} order by created_at, id limit 1) c
      on conflict (workspace_id, campaign_id, person_id) do nothing`);
  },

  /** The enrolment of this person's open mark of this launch, or null. */
  async markedEnrolment(tx: Tx, launchId: string, personId: string): Promise<string | null> {
    const r = await tx.execute<{ id: string }>(sql`
      select value->>'enrolmentId' as id from public.tool_kv where ${openMark} and key = ${storeKeys.mark(personId, launchId)}`);
    return r.rows[0]?.id ?? null;
  },

  /**
   * Open marks of a person whose launch core rolled back (`voyciv.campaigns.launch` makes it in the same
   * transaction): there is no campaign to record, only somebody VoyCiv may have.
   */
  async marksWithoutLaunch(tx: Tx, personId: string): Promise<{ enrolmentId: string; launchId: string }[]> {
    const r = await tx.execute<{ enrolment_id: string; launch_id: string }>(sql`
      select m.value->>'enrolmentId' as enrolment_id, m.value->>'launchId' as launch_id from (${marksOfPerson(personId)}) m
       where not exists (select 1 from public.campaign_launch l where l.id::text = m.value->>'launchId')`);
    return r.rows.map((x) => ({ enrolmentId: x.enrolment_id, launchId: x.launch_id }));
  },

  /**
   * Launches with open marks that core does not have: rolled back with a hand-over whose answer was lost, so nobody can
   * approve or cancel them. One that is still being handed over looks the same, so its marks must be from before
   * `before`, or its campaign must have been told to pause, which happens only after the hand-over failed.
   */
  async lostLaunches(tx: Tx, before: Date): Promise<string[]> {
    const r = await tx.execute<{ id: string }>(sql`
      select m.id from (select value->>'launchId' as id, min(value->>'at') as at from public.tool_kv where ${openMark} and ${anyMark} group by 1) m
       where not exists (select 1 from public.campaign_launch l where l.id::text = m.id)
         and (m.at < ${before.toISOString()}
              or exists (select 1 from public.tool_kv h where h.tool_id = 'voyciv' and h.key = ${storeKeys.halted(launchRef(''))}::text || m.id))
       order by m.at, m.id`);
    return r.rows.map((x) => x.id);
  },

  /** `stopMarks` for one of `lostLaunches`, which has no recipients to find the marks by. */
  async stopLostMarks(tx: Tx, launchId: string, at: Date): Promise<void> {
    await tx.execute(sql`
      update public.tool_kv set value = value || jsonb_build_object('stoppedAt', ${at.toISOString()}::text), updated_at = now()
       where ${openMark} and ${anyMark} and value->>'launchId' = ${launchId}`);
  },

  /** VoyCiv confirmed that it no longer writes to these people of the launch (default: everybody of it). */
  async stopMarks(tx: Tx, launchId: string, at: Date, personId?: string): Promise<void> {
    const keys = personId ? sql`select ${storeKeys.mark(personId, launchId)}::text as key` : sql`select m.key from (${marksOfLaunch(launchId)}) m`;
    const r = await tx.execute(sql`
      with stopped as materialized (${keys})
      update public.tool_kv set value = value || jsonb_build_object('stoppedAt', ${at.toISOString()}::text), updated_at = now()
       where ${openMark} and key in (select key from stopped)`);
    if ((r.rowCount ?? 0) === 0) return;
    await tx.execute(sql`
      insert into public.tool_kv (workspace_id, tool_id, key, value)
      values (current_setting('app.workspace_id'), 'voyciv', ${storeKeys.stopped(launchId)}, 'true'::jsonb)
      on conflict (workspace_id, tool_id, key) do nothing`);
  },

  /**
   * What to call a campaign at the provider: its VoyCiv id, else (recorded from marks before anybody knew the id)
   * its launch, which the provider looks up. Null for one that was never created there.
   */
  async upstreamOf(tx: Tx, c: CampaignRow): Promise<string | null> {
    if (c.upstreamId || !c.launchId) return c.upstreamId;
    const id = await this.launchUpstream(tx, c.launchId);
    if (id !== launchRef(c.launchId)) await this.updateCampaign(tx, c.id, { upstreamId: id });
    return id;
  },

  /** The VoyCiv id of a launch's campaign as the provider noted it, else `launchRef`. */
  async launchUpstream(tx: Tx, launchId: string): Promise<string> {
    const r = await tx.execute<{ id: string | null }>(sql`
      select value->>'campaignId' as id from public.tool_kv where tool_id = 'voyciv' and key = ${storeKeys.create(launchRef(launchId))}`);
    return r.rows[0]?.id ?? launchRef(launchId);
  },

  /** Enrolments taken out of the campaign whose steps core still holds as handed over: they were taken out while the launch started. */
  async removedWithSteps(tx: Tx, campaignId: string): Promise<string[]> {
    const r = await tx.execute<{ id: string }>(sql`
      select p.enrolment_id as id from tool_voyciv.voyciv_prospect p
       where p.campaign_id = ${campaignId}::uuid and p.removed_at is not null
         and exists (select 1 from public.dispatch d where d.enrollment_id = p.enrolment_id and d.provider = 'sequence.run@1' and d.state = 'delegated')`);
    return r.rows.map((x) => x.id);
  },

  /**
   * Records a launch core started on VoyCiv (`campaign_launch.started`): the campaign row
   * (linked to the launch, its limit and the upstream campaign) and one `handed_off` prospect per
   * person core handed to it, read from core's delegated dispatches of that upstream campaign (as
   * the tool reads `tool_install`). Idempotent: a known upstream campaign is returned as it is, except
   * one recorded from marks (`recordHandover`, it has no limit yet): that one is completed. Whoever was
   * taken out of it stays removed, and so does everybody this start did not hand over. With
   * `handedOff: 0` the campaign was not started at VoyCiv, so it is recorded as stopped.
   */
  async linkStartedLaunch(
    tx: Tx,
    l: { launchId: string; campaignId: string; upstreamId: string; autoSendLimitId: string | null; name: string; dailyCap: number; senderIds: string[]; handedOff?: number },
  ): Promise<CampaignRow> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`voyciv:launch:${l.launchId}`}, 0))`);
    const known =
      (await this.campaignByUpstream(tx, l.upstreamId)) ?? (await this.campaignsForLaunch(tx, l.launchId)).find((c) => c.upstreamId === null && c.autoSendLimitId === null);
    if (known && (known.autoSendLimitId !== null || l.autoSendLimitId === null)) return known;
    const state: CampaignState = l.handedOff === 0 ? 'stopped' : 'running';
    const r = known
      ? await tx.execute<CampaignDb>(sql`
      update tool_voyciv.voyciv_campaign set
        campaign_id = ${l.campaignId}::uuid, auto_send_limit_id = ${l.autoSendLimitId}::uuid, launch_id = ${l.launchId}::uuid, name = ${l.name.slice(0, 200)},
        daily_cap = ${Math.max(1, l.dailyCap)}, sender_ids = ${textArray(l.senderIds)}, upstream_id = ${l.upstreamId}, state = ${state},
        auto_paused_reason = null, updated_at = now()
       where id = ${known.id}::uuid
      returning ${CAMPAIGN_COLS}`)
      : await tx.execute<CampaignDb>(sql`
      insert into tool_voyciv.voyciv_campaign (workspace_id, campaign_id, auto_send_limit_id, launch_id, name, daily_cap, sender_ids, upstream_id, state)
      values (current_setting('app.workspace_id'), ${l.campaignId}::uuid, ${l.autoSendLimitId}::uuid, ${l.launchId}::uuid, ${l.name.slice(0, 200)},
              ${Math.max(1, l.dailyCap)}, ${textArray(l.senderIds)}, ${l.upstreamId}, ${state})
      returning ${CAMPAIGN_COLS}`);
    const c = campaignOf(r.rows[0]!);
    await tx.execute(sql`
      insert into tool_voyciv.voyciv_prospect (workspace_id, campaign_id, person_id, enrolment_id, state)
      select distinct on (d.person_id) current_setting('app.workspace_id'), ${c.id}::uuid, d.person_id, d.enrollment_id, 'handed_off'
        from public.dispatch d
       where d.provider = 'sequence.run@1' and d.sequencer_tool_id = 'voyciv'
         and left(d.delegate_ref, ${l.upstreamId.length + 1}) = ${`${l.upstreamId}:`}
       order by d.person_id, d.created_at
      on conflict (workspace_id, campaign_id, person_id) do nothing`);
    if (known) {
      await tx.execute(sql`
        update tool_voyciv.voyciv_prospect p set removed_at = now(), state = 'removed', remove_error = null, updated_at = now()
         where p.campaign_id = ${c.id}::uuid and p.removed_at is null and ${noSteps}`);
    }
    return c;
  },

  /**
   * A core launch's status (`campaign_launch.status`), or null. Read here like `tool_install`: a
   * job's tool principal holds no `journeys:read` for `campaigns.launches.get`.
   */
  async launchStatus(tx: Tx, launchId: string): Promise<string | null> {
    const r = await tx.execute<{ status: string }>(sql`select status from public.campaign_launch where id = ${launchId}::uuid limit 1`);
    return r.rows[0]?.status ?? null;
  },

  async updateCampaign(
    tx: Tx,
    id: string,
    p: { upstreamId?: string; state?: CampaignState; stats?: CampaignStats; autoPausedReason?: string | null; syncedAt?: Date },
  ): Promise<void> {
    await tx.execute(sql`
      update tool_voyciv.voyciv_campaign set
        upstream_id = coalesce(${p.upstreamId ?? null}, upstream_id),
        state = coalesce(${p.state ?? null}, state),
        stats = coalesce(${p.stats === undefined ? null : JSON.stringify(p.stats)}::jsonb, stats),
        auto_paused_reason = case when ${p.autoPausedReason !== undefined}::boolean then ${p.autoPausedReason ?? null} else auto_paused_reason end,
        synced_at = coalesce(${p.syncedAt ?? null}, synced_at),
        updated_at = now()
      where id = ${id}::uuid`);
  },

  // ---- prospects ----------------------------------------------------------------------------

  /** Inserts or updates the row of (campaign, person); returns it. */
  async upsertProspect(
    tx: Tx,
    p: { campaignId: string; personId: string; enrolmentId?: string | null; upstreamId?: string | null; state: ProspectState; reason?: string | null },
  ): Promise<ProspectRow> {
    const r = await tx.execute<ProspectDb>(sql`
      insert into tool_voyciv.voyciv_prospect (workspace_id, campaign_id, person_id, enrolment_id, upstream_id, state, reason)
      values (current_setting('app.workspace_id'), ${p.campaignId}::uuid, ${p.personId}::uuid, ${p.enrolmentId ?? null}::uuid,
              ${p.upstreamId ?? null}, ${p.state}, ${p.reason ?? null})
      on conflict (workspace_id, campaign_id, person_id) do update set
        enrolment_id = coalesce(excluded.enrolment_id, voyciv_prospect.enrolment_id),
        upstream_id = coalesce(excluded.upstream_id, voyciv_prospect.upstream_id),
        state = excluded.state,
        reason = excluded.reason,
        updated_at = now()
      returning ${PROSPECT_COLS}`);
    return prospectOf(r.rows[0]!);
  },

  async prospectByEnrolment(tx: Tx, enrolmentId: string): Promise<ProspectRow | null> {
    const r = await tx.execute<ProspectDb>(sql`select ${PROSPECT_COLS} from tool_voyciv.voyciv_prospect where enrolment_id = ${enrolmentId}::uuid limit 1`);
    return r.rows[0] ? prospectOf(r.rows[0]) : null;
  },

  async prospectsForPerson(tx: Tx, personId: string): Promise<ProspectRow[]> {
    const r = await tx.execute<ProspectDb>(sql`
      select ${PROSPECT_COLS} from tool_voyciv.voyciv_prospect where person_id = ${personId}::uuid order by created_at, id`);
    return r.rows.map(prospectOf);
  },

  async prospects(tx: Tx, campaignId: string, q: { states?: ProspectState[]; limit?: number; offset?: number } = {}): Promise<ProspectRow[]> {
    const states = q.states ? sql`state = any(${textArray(q.states)})` : sql`true`;
    const r = await tx.execute<ProspectDb>(sql`
      select ${PROSPECT_COLS} from tool_voyciv.voyciv_prospect
       where campaign_id = ${campaignId}::uuid and ${states}
       order by created_at, id
       limit ${q.limit ?? 500} offset ${q.offset ?? 0}`);
    return r.rows.map(prospectOf);
  },

  /** Counts per state for one campaign. */
  async prospectCounts(tx: Tx, campaignId: string): Promise<Partial<Record<ProspectState, number>>> {
    const r = await tx.execute<{ state: ProspectState; n: number }>(sql`
      select state, count(*)::int as n from tool_voyciv.voyciv_prospect where campaign_id = ${campaignId}::uuid group by state`);
    return Object.fromEntries(r.rows.map((x) => [x.state, x.n]));
  },

  async markRemoved(tx: Tx, prospectId: string, at: Date): Promise<void> {
    await tx.execute(sql`
      update tool_voyciv.voyciv_prospect
         set removed_at = coalesce(removed_at, ${at}), state = 'removed', remove_error = null, updated_at = now()
       where id = ${prospectId}::uuid`);
  },

  /** Records one failed removal attempt; returns the attempt count. `error` must hold no upstream text. */
  async recordRemoveFailure(tx: Tx, prospectId: string, error: string): Promise<number> {
    const r = await tx.execute<{ remove_attempts: number }>(sql`
      update tool_voyciv.voyciv_prospect
         set remove_attempts = remove_attempts + 1, remove_error = ${error.slice(0, 500)}, updated_at = now()
       where id = ${prospectId}::uuid
      returning remove_attempts`);
    return r.rows[0]?.remove_attempts ?? 0;
  },

  /** Prospects whose removal has failed at least once and is still pending. */
  async failingRemovals(tx: Tx, campaignId?: string): Promise<ProspectRow[]> {
    const r = await tx.execute<ProspectDb>(sql`
      select ${PROSPECT_COLS} from tool_voyciv.voyciv_prospect
       where removed_at is null and remove_attempts > 0
         and (${campaignId ?? null}::uuid is null or campaign_id = ${campaignId ?? null}::uuid)
       order by updated_at, id`);
    return r.rows.map(prospectOf);
  },

  // ---- senders ------------------------------------------------------------------------------

  async upsertSender(tx: Tx, s: { upstreamId: string; address: string; state: SenderState; dailyLimit: number; dns?: unknown; checkedAt: Date }): Promise<void> {
    await tx.execute(sql`
      insert into tool_voyciv.voyciv_sender (workspace_id, upstream_id, address, state, daily_limit, dns, checked_at)
      values (current_setting('app.workspace_id'), ${s.upstreamId}, ${s.address}, ${s.state}, ${s.dailyLimit},
              ${s.dns === undefined ? null : JSON.stringify(s.dns)}::jsonb, ${s.checkedAt})
      on conflict (workspace_id, upstream_id) do update set
        address = excluded.address, state = excluded.state, daily_limit = excluded.daily_limit,
        dns = coalesce(excluded.dns, voyciv_sender.dns), checked_at = excluded.checked_at, updated_at = now()`);
  },

  async senders(tx: Tx): Promise<SenderRow[]> {
    const r = await tx.execute<{
      id: string;
      upstream_id: string;
      address: string;
      state: SenderState;
      daily_limit: number;
      dns: unknown;
      checked_at: Date | string | null;
    }>(sql`select id, upstream_id, address, state, daily_limit, dns, checked_at from tool_voyciv.voyciv_sender order by address, id`);
    return r.rows.map((x) => ({
      id: x.id,
      upstreamId: x.upstream_id,
      address: x.address,
      state: x.state,
      dailyLimit: x.daily_limit,
      dns: x.dns,
      checkedAt: date(x.checked_at),
    }));
  },

  // ---- events and cursor --------------------------------------------------------------------

  /** Records an upstream event once; false when its id was already recorded (a replay). */
  async insertEventIfNew(tx: Tx, e: EventRow): Promise<boolean> {
    const r = await tx.execute(sql`
      insert into tool_voyciv.voyciv_event (workspace_id, upstream_event_id, type, at, campaign_id, enrolment_id, step_index)
      values (current_setting('app.workspace_id'), ${e.upstreamEventId}, ${e.type}, ${e.at}, ${e.campaignId}::uuid,
              ${e.enrolmentId}::uuid, ${e.stepIndex})
      on conflict (workspace_id, upstream_event_id) do nothing`);
    return (r.rowCount ?? 0) > 0;
  },

  async eventsForEnrolments(tx: Tx, enrolmentIds: string[], limit = 500): Promise<EventRow[]> {
    if (enrolmentIds.length === 0) return [];
    const r = await tx.execute<{
      upstream_event_id: string;
      type: EventType;
      at: Date | string;
      campaign_id: string | null;
      enrolment_id: string | null;
      step_index: number | null;
    }>(sql`
      select upstream_event_id, type, at, campaign_id, enrolment_id, step_index from tool_voyciv.voyciv_event
       where enrolment_id::text = any(${textArray(enrolmentIds)}) order by at desc, id limit ${limit}`);
    return r.rows.map((x) => ({
      upstreamEventId: x.upstream_event_id,
      type: x.type,
      at: new Date(x.at),
      campaignId: x.campaign_id,
      enrolmentId: x.enrolment_id,
      stepIndex: x.step_index,
    }));
  },

  async cursor(tx: Tx): Promise<{ cursor: string | null; updatedAt: Date | null }> {
    const r = await tx.execute<{ cursor: string | null; updated_at: Date | string }>(
      sql`select cursor, updated_at from tool_voyciv.voyciv_cursor where workspace_id = current_setting('app.workspace_id')`,
    );
    const row = r.rows[0];
    return { cursor: row?.cursor ?? null, updatedAt: row ? new Date(row.updated_at) : null };
  },

  async setCursor(tx: Tx, cursor: string): Promise<void> {
    await tx.execute(sql`
      insert into tool_voyciv.voyciv_cursor (workspace_id, cursor) values (current_setting('app.workspace_id'), ${cursor})
      on conflict (workspace_id) do update set cursor = excluded.cursor, updated_at = now()`);
  },

  // ---- privacy ------------------------------------------------------------------------------

  async exportPerson(tx: Tx, personId: string): Promise<{ prospects: Omit<ProspectRow, 'id'>[]; events: EventRow[] }> {
    const prospects = await repo.prospectsForPerson(tx, personId);
    const enrolments = prospects.map((p) => p.enrolmentId).filter((x): x is string => x !== null);
    return { prospects: prospects.map(({ id: _id, ...rest }) => rest), events: await repo.eventsForEnrolments(tx, enrolments, 10_000) };
  },

  /**
   * Erasure of the provider store entries of one enrolment (`ProviderCtx.store`, core's
   * `tool_kv`, keys from provider.ts `storeKeys`): deletes the address → enrolment key and
   * either deletes the enrolment → prospect key or keeps it without the address (`keepProspect`:
   * the upstream removal still needs the upstream prospect id). What the provider noted about a cut
   * hand-over (`pending`, no address in it) and about the removal (`out`) goes with the enrolment
   * → prospect key. Returns the number of keys changed.
   */
  async forgetStoreEntries(
    tx: Tx,
    keys: { ref: string; emailKey: (email: string) => string[]; out: string; pending: { key: string; externalRef: string } },
    keepProspect: boolean,
  ): Promise<number> {
    let n = 0;
    if (!keepProspect) {
      const out = await tx.execute(sql`delete from public.tool_kv where tool_id = 'voyciv' and key = ${keys.out}`);
      const pending = await tx.execute(sql`
        update public.tool_kv set value = value - ${keys.pending.externalRef}::text, updated_at = now()
         where tool_id = 'voyciv' and key = ${keys.pending.key} and value ? ${keys.pending.externalRef}::text`);
      n += (out.rowCount ?? 0) + (pending.rowCount ?? 0);
    }
    const r = await tx.execute<{ email: string | null }>(sql`
      select value->>'email' as email from public.tool_kv
       where tool_id = 'voyciv' and key = ${keys.ref}`);
    const row = r.rows[0];
    if (!row) return n;
    if (row.email) {
      const del = await tx.execute(sql`
        delete from public.tool_kv where tool_id = 'voyciv' and key = any(${textArray(keys.emailKey(row.email))})`);
      n += del.rowCount ?? 0;
    }
    if (keepProspect) {
      const up = await tx.execute(sql`
        update public.tool_kv set value = jsonb_build_object('prospectId', value->'prospectId'), updated_at = now()
         where tool_id = 'voyciv' and key = ${keys.ref} and value->>'email' is not null`);
      n += up.rowCount ?? 0;
    } else {
      const del = await tx.execute(sql`delete from public.tool_kv where tool_id = 'voyciv' and key = ${keys.ref}`);
      n += del.rowCount ?? 0;
    }
    return n;
  },

  /** Deletes the person's prospect and event rows; returns the deleted row count. */
  async purgePerson(tx: Tx, personId: string): Promise<number> {
    const ev = await tx.execute(sql`
      delete from tool_voyciv.voyciv_event e using tool_voyciv.voyciv_prospect p
       where p.person_id = ${personId}::uuid and p.enrolment_id is not null and e.enrolment_id = p.enrolment_id`);
    const pr = await tx.execute(sql`delete from tool_voyciv.voyciv_prospect where person_id = ${personId}::uuid`);
    return (ev.rowCount ?? 0) + (pr.rowCount ?? 0);
  },
};

export type Repo = typeof repo;
