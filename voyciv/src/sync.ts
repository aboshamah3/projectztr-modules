// Sync: the `voyciv.sync` job (per workspace, every 2 minutes; core's tool job runner holds
// the lease, so one runner at a time) pulls `events` from the stored cursor, 500 per page, until a
// page comes back empty. Each page runs in its own committed transaction (`ctx.transaction` from
// the runner): events are recorded in `voyciv_event` (unique per workspace on the upstream event
// id, so a replay is a no-op), applied through core's host actions (./host.ts), and the cursor is
// saved with them. A crash mid-page rolls the whole page back; the next run reads it again and
// the event ids make the replay apply nothing twice.
//
// Mapping (the voyciv_event row is the person's timeline entry for every type):
// - `sent`         → `sequence.dispatch_update` accepted (core threads the sent copy in the inbox).
//                    For a prospect already removed, `onSentAfterStop` (./stops.ts) as well.
// - `bounced`      → dispatch `bounced` (hard): core marks the address invalid and suppresses it
//                    (reason `bounce`).
// - `unsubscribed` → `sequence.cancel_delegated` with `unsubscribed`: core records the permission
//                    withdrawal and suppresses the address; stops react to the events.
// - `failed`       → the next step's dispatch `failed`, then the remaining steps cancelled.
// - `replied`      → the replied step is marked sent first (a reply proves it), then
//                    `sequence.record_reply`: the reply lands in the inbox threaded on that step and
//                    core emits `reply.received`. The reply text is untrusted: it is passed on as
//                    data only, never logged, never put into a prompt or HTML here; classifying it
//                    is core's job (its `reply.received` subscriber, through `runStructured`).
// - `opened` / `clicked` → timeline only.
// Within a page, events apply in time order. Logs carry ids and codes only, never upstream text.
//
// Lost launches: `voyciv.campaigns.launch` makes the core launch in the transaction that hands it over. When the answer
// is lost, core has no launch, and nothing but the marks (`repo.lostLaunches`) says that VoyCiv may be writing to its
// people. So this job pauses its campaign, before the events and in transactions of its own; until then core
// launches to none of these people.
//
// Stats: after the events, each live campaign's `stats` is read and stored; counters never go
// down (a lower upstream value is ignored and logged without the upstream value).
import { type ActionCtx, type ProviderCtx, type SequenceEvent, type SequenceRun } from '@ztr/sdk';
import { host, isZtr, stepsUnknown } from './host.js';
import { onSentAfterStop } from './stops.js';
import { NEVER_STARTED } from './provider.js';
import { repo, type CampaignRow, type CampaignStats, type ProspectRow } from './repo.js';

/** Queue of the sync job. */
export const SYNC_QUEUE = 'voyciv.sync';
/** Events read per `events` call. */
export const SYNC_PAGE = 500;
/** Pages per run; the rest waits for the next run (two minutes later). */
export const SYNC_MAX_PAGES = 200;

/** Marks this old are not of a hand-over still under way: the database ends an approval that waits for 60 seconds. */
export const LOST_AFTER_MS = 15 * 60_000;

const SEQUENCER = 'sequence.run@1' as const;
/** The router builds the provider's context itself; this argument is ignored. */
const ROUTED = {} as ProviderCtx;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STAT_KEYS = ['sent', 'opened', 'clicked', 'replied', 'bounced', 'unsubscribed'] as const;
/** Ordering of event types with the same timestamp: a send before what follows from it. */
const TYPE_ORDER: Record<SequenceEvent['type'], number> = { sent: 0, opened: 1, clicked: 2, replied: 3, bounced: 4, unsubscribed: 5, failed: 6 };

/** The context core's job runner passes: an `ActionCtx` plus independently committed transactions. */
type JobCtx = ActionCtx & { transaction?<T>(fn: (ctx: ActionCtx) => Promise<T>): Promise<T> };

/** Runs `fn` in its own committed transaction when the runner offers one, else in `ctx`'s. */
const inTransaction = <T>(ctx: ActionCtx, fn: (c: ActionCtx) => Promise<T>): Promise<T> => {
  const j = ctx as JobCtx;
  return j.transaction ? j.transaction(fn) : fn(ctx);
};

export interface SyncLog {
  debug(msg: string): void;
  warn(msg: string): void;
}
const consoleLog: SyncLog = {
  debug: (m) => console.debug(`[voyciv.sync] ${m}`),
  warn: (m) => console.warn(`[voyciv.sync] ${m}`),
};

export interface SyncOptions {
  pageSize?: number;
  maxPages?: number;
  log?: SyncLog;
}

export interface SyncResult {
  pages: number;
  /** Events recorded for the first time. */
  recorded: number;
  /** Replays (already recorded). */
  duplicates: number;
  /** Campaigns whose stats were stored. */
  campaigns: number;
}

/** The `voyciv.sync` job body. */
export async function runSync(ctx: ActionCtx, _payload: unknown): Promise<void> {
  await syncOnce(ctx);
}

/** One sync run: event pages until empty (at most `maxPages`), then stats. */
export async function syncOnce(ctx: ActionCtx, o: SyncOptions = {}): Promise<SyncResult> {
  const log = o.log ?? consoleLog;
  const pageSize = o.pageSize ?? SYNC_PAGE;
  const maxPages = o.maxPages ?? SYNC_MAX_PAGES;
  const out: SyncResult = { pages: 0, recorded: 0, duplicates: 0, campaigns: 0 };
  await stopLostLaunches(ctx, log);
  for (let page = 0; page < maxPages; page++) {
    const n = await inTransaction(ctx, async (c) => {
      const seq = await c.capability(SEQUENCER);
      const { cursor } = await repo.cursor(c.tx);
      const res = await seq.events(ROUTED, { cursor, limit: pageSize });
      for (const e of ordered(res.events)) {
        if (await applyEvent(c, e, log)) out.recorded++;
        else out.duplicates++;
      }
      await repo.setCursor(c.tx, res.cursor);
      return res.events.length;
    });
    out.pages++;
    if (n === 0) break;
  }
  out.campaigns = await inTransaction(ctx, (c) => syncStats(c, log));
  return out;
}

async function stopLostLaunches(ctx: ActionCtx, log: SyncLog): Promise<void> {
  const lost = await inTransaction(ctx, (c) => repo.lostLaunches(c.tx, new Date(c.now().getTime() - LOST_AFTER_MS)));
  for (const launchId of lost) {
    await inTransaction(ctx, async (c) => {
      const seq = await c.capability(SEQUENCER);
      try {
        await seq.setState(ROUTED, await repo.launchUpstream(c.tx, launchId), 'paused');
      } catch (err) {
        const e = err as { code?: unknown; details?: { reason?: unknown } | null };
        // A campaign that never started or was deleted writes to nobody, and nobody can start it from here any more.
        if (e.code !== 'not_found' && e.details?.reason !== NEVER_STARTED) {
          log.warn(`launch ${launchId} is not in core and could not be paused (${typeof e.code === 'string' ? e.code : 'error'}); tried again in the next run`);
          return;
        }
      }
      await repo.stopLostMarks(c.tx, launchId, c.now());
    });
  }
}

function ordered(events: SequenceEvent[]): SequenceEvent[] {
  return events
    .map((e, i) => ({ e, i, t: Date.parse(e.at) }))
    .sort((a, b) => (a.t - b.t) || (TYPE_ORDER[a.e.type] - TYPE_ORDER[b.e.type]) || (a.i - b.i))
    .map((x) => x.e);
}

/** The highest step index already recorded as sent for an enrolment, or null. */
async function lastSentStep(ctx: ActionCtx, enrolmentId: string): Promise<number | null> {
  const rows = await repo.eventsForEnrolments(ctx.tx, [enrolmentId], 500);
  let max: number | null = null;
  for (const r of rows) if (r.type === 'sent' && r.stepIndex !== null && (max === null || r.stepIndex > max)) max = r.stepIndex;
  return max;
}

const isNotFound = (err: unknown) => isZtr(err) && err.code === 'not_found';

/**
 * A host call whose target core does not know (no delegated dispatch for that step, or none of the enrolment) records
 * nothing; the event stays on the timeline. Any other error fails the page, which is retried.
 */
async function tolerate(p: Promise<unknown>, log: SyncLog, what: string): Promise<void> {
  try {
    await p;
  } catch (err) {
    if (!isNotFound(err) && !stepsUnknown(err)) throw err;
    log.debug(`${what}: no matching delegated step in core`);
  }
}

/** Records one event and applies it; false when it was a replay. */
async function applyEvent(ctx: ActionCtx, e: SequenceEvent, log: SyncLog): Promise<boolean> {
  const campaign = await repo.campaignByUpstream(ctx.tx, e.campaignId);
  const enrolmentId = UUID.test(e.externalRef) ? e.externalRef : null;
  const at = new Date(e.at);
  const knownAt = Number.isNaN(at.getTime()) ? ctx.now() : at;
  // The step a `sent` reports, or the step a later event refers to (none reported).
  let stepIndex = e.stepIndex ?? null;
  if (stepIndex === null && enrolmentId && e.type === 'sent') stepIndex = ((await lastSentStep(ctx, enrolmentId)) ?? -1) + 1;
  const isNew = await repo.insertEventIfNew(ctx.tx, {
    upstreamEventId: e.id,
    type: e.type,
    at: knownAt,
    campaignId: campaign?.id ?? null,
    enrolmentId,
    stepIndex,
  });
  if (!isNew) return false;
  if (!campaign || !enrolmentId) {
    log.debug(`event ${e.type} for an unknown campaign or enrolment recorded without effect`);
    return true;
  }
  const prospect = await repo.prospectByEnrolment(ctx.tx, enrolmentId);
  const base = { campaignId: e.campaignId, enrolmentId, at: knownAt.toISOString() };

  switch (e.type) {
    case 'sent': {
      const update = host.dispatchUpdate(ctx, {
        ...base,
        stepIndex: stepIndex ?? 0,
        state: 'accepted',
        ...(e.message?.messageId ? { messageId: e.message.messageId } : {}),
      });
      await tolerate(update, log, 'sent');
      if (prospect?.removedAt) await onSentAfterStop(ctx, campaign.id, enrolmentId);
      else await setProspect(ctx, campaign, prospect, 'active');
      return true;
    }
    case 'replied': {
      const step = e.stepIndex ?? (await lastSentStep(ctx, enrolmentId)) ?? 0;
      // A reply proves its step went out, even when the `sent` arrives later (it is then a no-op).
      await tolerate(host.dispatchUpdate(ctx, { ...base, stepIndex: step, state: 'accepted' }), log, 'replied');
      await tolerate(host.recordReply(ctx, { ...base, stepIndex: step, message: { ...(e.message ?? {}) } }), log, 'replied');
      await setProspect(ctx, campaign, prospect, 'finished', 'replied');
      return true;
    }
    case 'bounced': {
      const step = (await lastSentStep(ctx, enrolmentId)) ?? 0;
      await tolerate(host.dispatchUpdate(ctx, { ...base, stepIndex: step, state: 'bounced', hard: true, reason: 'bounce' }), log, 'bounced');
      await tolerate(host.cancelDelegated(ctx, { enrolmentId, reason: 'bounced' }), log, 'bounced');
      await setProspect(ctx, campaign, prospect, 'bounced', 'bounce');
      return true;
    }
    case 'unsubscribed': {
      await tolerate(host.cancelDelegated(ctx, { enrolmentId, reason: 'unsubscribed', unsubscribed: true }), log, 'unsubscribed');
      await setProspect(ctx, campaign, prospect, 'unsubscribed', 'unsubscribed');
      return true;
    }
    case 'failed': {
      const next = ((await lastSentStep(ctx, enrolmentId)) ?? -1) + 1;
      await tolerate(host.dispatchUpdate(ctx, { ...base, stepIndex: next, state: 'failed', reason: 'sequencer_failed' }), log, 'failed');
      await tolerate(host.cancelDelegated(ctx, { enrolmentId, reason: 'sequencer_failed' }), log, 'failed');
      await setProspect(ctx, campaign, prospect, 'failed', 'sequencer_failed');
      return true;
    }
    case 'opened':
    case 'clicked':
      return true;
  }
}

/** Moves the prospect row forward; a removed prospect keeps its state. */
async function setProspect(
  ctx: ActionCtx,
  campaign: CampaignRow,
  prospect: ProspectRow | null,
  state: 'active' | 'finished' | 'bounced' | 'unsubscribed' | 'failed',
  reason: string | null = null,
): Promise<void> {
  if (!prospect || prospect.removedAt || prospect.state === 'removed') return;
  if (state === 'active' && prospect.state !== 'pending' && prospect.state !== 'handed_off') return;
  await repo.upsertProspect(ctx.tx, { campaignId: campaign.id, personId: prospect.personId, state, reason });
}

/** Stores each live campaign's stats; counters never go down. Returns how many were stored. */
export async function syncStats(ctx: ActionCtx, log: SyncLog = consoleLog): Promise<number> {
  const campaigns = (await repo.campaigns(ctx.tx, { states: ['running', 'paused'] })).filter((c) => c.upstreamId);
  if (campaigns.length === 0) return 0;
  const seq: SequenceRun = await ctx.capability(SEQUENCER);
  let stored = 0;
  for (const c of campaigns) {
    let upstream: Awaited<ReturnType<SequenceRun['stats']>>;
    try {
      upstream = await seq.stats(ROUTED, c.upstreamId!);
    } catch (err) {
      log.warn(`stats for campaign ${c.id} not read (${isZtr(err) ? err.code : 'error'})`);
      continue;
    }
    await repo.updateCampaign(ctx.tx, c.id, { stats: mergeStats(c.id, c.stats, upstream, log), syncedAt: ctx.now() });
    stored++;
  }
  return stored;
}

/** Monotonic merge: a counter keeps its stored value when the upstream reports less. */
export function mergeStats(campaignId: string, stored: CampaignStats, upstream: Partial<Record<(typeof STAT_KEYS)[number], unknown>>, log: SyncLog = consoleLog): CampaignStats {
  const out: CampaignStats = { ...stored };
  for (const k of STAT_KEYS) {
    const v = upstream[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) continue;
    const n = Math.floor(v);
    const prev = stored[k] ?? 0;
    if (n < prev) {
      log.warn(`stats counter ${k} of campaign ${campaignId} went down upstream; kept the stored value`);
      continue;
    }
    out[k] = n;
  }
  return out;
}
