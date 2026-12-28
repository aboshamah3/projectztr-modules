// Stops: every event that ends outreach to a person removes them from the VoyCiv sequence.
// Each subscriber only reads the tool's tables and enqueues `voyciv.remove` for the affected
// enrolments (subscribers run inside the outbox relay, so they never call the upstream). The job
// calls `removeProspect`, sets `voyciv_prospect.removed_at` and cancels the remaining delegated
// dispatches (core `sequence.cancel_delegated`, via ./host.ts).
//
// Failure handling: a failed removal is recorded on the prospect row (`remove_attempts`,
// `remove_error`) and retried with backoff for 24 hours. From the third failure on the row is a
// Today alert "VoyCiv could not stop outreach to {name}" with a Retry (`voyciv.prospects.stop`),
// read through `removalAlerts`. While a removal of a campaign has been failing for more than 10
// minutes the campaign is paused upstream (`auto_paused_reason = 'removal_failing'`); it stays
// paused after the removal succeeds, and only a person resumes it (the resume action checks the auto-send limit).
//
// A launch whose answer was lost has no rows here, only core's marks (`tool_kv`, `handover:…`). Every stop first
// records the campaign and people of open marks (`repo.recordHandovers`), so the rest works as for any other launch,
// and sets `stoppedAt` on the marks once VoyCiv took the person out or paused the campaign.
//
// The same queue also carries pauses (`op: 'pause'`): core's `campaign.paused` pauses that core campaign's
// running VoyCiv campaigns upstream (job field `coreCampaignId`; `campaignId` is a VoyCiv campaign), and a pause that could not reach the upstream inline is retried here.
import { z } from 'zod';
import { sql } from 'drizzle-orm';
import { defineAction, restrictOnly, type ActionCtx, type EventHandler, type ProviderCtx, type SequenceRun } from '@ztr/sdk';
import type { Tx } from '@ztr/db';
import { MESSAGES } from './client.js';
import { host, isZtr, stepsUnknown } from './host.js';
import { storeKeys } from './provider.js';
import { repo, type CampaignRow, type ProspectRow } from './repo.js';

/**
 * The core topics that end outreach to a person. Not `enrollment.completed`: the last email is out, so nothing is left
 * to stop, and VoyCiv no longer lists a removed person, so a bounce or an opt-out after it would be lost.
 * A person leaves the CRM only through an erasure,
 * which does not go through a subscriber: the tool's `purgePerson` hook (`purgePersonUpstream`)
 * removes them upstream before their rows are deleted.
 */
export const STOP_TOPICS = [
  'permission.withdrawn',
  'suppression.added',
  'reply.received',
  'deal.won',
  'person.merged',
  'campaign.paused',
  'enrollment.exited',
] as const;
export type StopTopic = (typeof STOP_TOPICS)[number];

/** Queue of the removal job (also carries campaign pauses, `op: 'pause'`). */
export const REMOVE_QUEUE = 'voyciv.remove';

/** Removals keep being retried this long after their first failure. */
export const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** A removal failing this long pauses its campaign upstream. */
export const PAUSE_AFTER_MS = 10 * 60 * 1000;
/** From this many failed attempts on, a failing removal is shown in Today. */
export const ALERT_AFTER_ATTEMPTS = 3;
/** Retry delays by failed attempt (1st, 2nd, …); the last one repeats. */
export const BACKOFF_MS = [30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 1_800_000, 3_600_000] as const;

export const AUTO_PAUSED = {
  removalFailing: 'removal_failing',
  sentAfterStop: 'sent_after_stop',
  campaignPaused: 'campaign_paused',
  launchPaused: 'launch_paused',
  launchCancelled: 'launch_cancelled',
} as const;

/**
 * Core's launch events: a launch that VoyCiv sends for is paused, resumed or cancelled
 * in core (`campaigns.launches.pause|resume|cancel`), and VoyCiv does the same to its campaign
 * upstream. Payload: `{ launchId, campaignId, delegated, toolIds, autoSendLimitIds }`. `started`:
 * core's approval started the launch on VoyCiv; it adds `providerCampaignId`, `senderIds`, `dailyCap`, `name`.
 * `recipient_removed` (`{ launchId, campaignId, personId }`): somebody was taken out of a launch. While it runs,
 * `enrollment.exited` says the same; after a lost answer this is the only event.
 */
export const LAUNCH_TOPICS = ['campaign_launch.paused', 'campaign_launch.resumed', 'campaign_launch.cancelled', 'campaign_launch.recipient_removed', 'campaign_launch.started'] as const;
export type LaunchTopic = (typeof LAUNCH_TOPICS)[number];

/** Upstream calls from jobs go through core's router, which supplies the provider context. */
const ROUTED = {} as ProviderCtx;

const sequencer = (ctx: ActionCtx): Promise<SequenceRun> => ctx.capability('sequence.run@1');

const removeKey = (enrolmentId: string) => `${REMOVE_QUEUE}:${enrolmentId}`;

export function backoffMs(failedAttempts: number): number {
  const i = Math.max(1, failedAttempts) - 1;
  return BACKOFF_MS[Math.min(i, BACKOFF_MS.length - 1)]!;
}

/** A message for the prospect row / logs: tool text only, never upstream text. */
function safeError(err: unknown): string {
  if (isZtr(err)) {
    switch (err.code) {
      case 'invalid_credentials':
        return MESSAGES.rejected;
      case 'throttled':
        return MESSAGES.throttled;
      case 'unavailable':
        return MESSAGES.unavailable;
      case 'quota_exhausted':
        return MESSAGES.credits;
      case 'forbidden':
        return MESSAGES.plan;
      default:
        return `VoyCiv could not remove the person (${err.code})`;
    }
  }
  return 'VoyCiv could not remove the person';
}

/** Runs `fn` in a savepoint: a failure undoes only its own writes (e.g. an approval ticket). */
async function savepoint<T>(ctx: ActionCtx, fn: () => Promise<T>): Promise<T> {
  return ctx.tx.transaction(async () => fn());
}

// ---- job payloads -------------------------------------------------------------------------------

// Every payload carries the workspace (core's job queue refuses one without it; the tool context
// also binds it to the workspace the job was enqueued from).
const RemovePayload = z.object({
  workspaceId: z.string().optional(),
  op: z.literal('remove').default('remove'),
  enrolmentId: z.uuid(),
  /**
   * The upstream campaign: lets the removal reach the upstream when the prospect row is gone (an
   * erasure deletes it in the same transaction that enqueues the removal).
   */
  upstreamCampaignId: z.string().min(1).max(200).optional(),
  reason: z.string().max(200).default('stop'),
  /** Call the upstream even when the prospect is already marked removed (a `sent` after a stop). */
  force: z.boolean().optional(),
  /** ISO time of the first failed attempt of this removal. */
  firstFailedAt: z.string().optional(),
  /** Failed attempts so far of a removal without a prospect row (it has no row to count them on). */
  attempt: z.number().int().min(0).optional(),
});
const PausePayload = z.object({
  workspaceId: z.string().optional(),
  op: z.literal('pause'),
  campaignId: z.uuid().optional(),
  /** The core campaign whose running VoyCiv campaigns to pause (`campaign.paused`). */
  coreCampaignId: z.uuid().optional(),
  /** The core launch whose running VoyCiv campaigns to pause (`campaign_launch.paused|cancelled`). */
  launchId: z.uuid().optional(),
  reason: z.string().max(200),
  attempt: z.number().int().min(0).default(0),
  firstFailedAt: z.string().optional(),
});
// A pause job queued before the 2.0 rename (kept for one release) names the core campaign and its
// reason by their old names: both are read under the current ones, so that pause still lands.
export const LEGACY_PAUSE_JOB = { field: 'journeyId', reason: 'journey_paused' } as const;
const upgradePauseJob = (v: unknown): unknown => {
  if (v === null || typeof v !== 'object' || (v as { op?: unknown }).op !== 'pause') return v;
  const { [LEGACY_PAUSE_JOB.field]: legacyCore, ...rest } = v as Record<string, unknown>;
  return {
    ...rest,
    ...(rest.coreCampaignId === undefined && legacyCore !== undefined ? { coreCampaignId: legacyCore } : {}),
    ...(rest.reason === LEGACY_PAUSE_JOB.reason ? { reason: AUTO_PAUSED.campaignPaused } : {}),
  };
};
/** Resumes the VoyCiv campaigns a launch pause paused (`campaign_launch.resumed`). */
const ResumePayload = z.object({
  workspaceId: z.string().optional(),
  op: z.literal('resume'),
  launchId: z.uuid(),
  attempt: z.number().int().min(0).default(0),
  firstFailedAt: z.string().optional(),
});
const JobPayload = z.preprocess(upgradePauseJob, z.union([PausePayload, ResumePayload, RemovePayload]));
export type RemoveJobPayload = z.input<typeof RemovePayload>;
export type PauseJobPayload = z.input<typeof PausePayload>;
export type ResumeJobPayload = z.input<typeof ResumePayload>;

// ---- subscribers --------------------------------------------------------------------------------

type Payload = Record<string, unknown>;
const str = (p: Payload, ...keys: string[]): string | null => {
  for (const k of keys) {
    const v = p[k];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return null;
};
const payloadOf = (e: { payload: unknown }): Payload =>
  e.payload !== null && typeof e.payload === 'object' ? (e.payload as Payload) : {};

/** Prospects that may still be (or become) live upstream. */
const stoppable = (p: ProspectRow): boolean =>
  p.removedAt === null && p.enrolmentId !== null && p.state !== 'excluded' && p.state !== 'rejected';

/** Enqueues on `voyciv.remove` with the context's workspace (core refuses a payload without it). */
function enqueueJob(ctx: ActionCtx, payload: RemoveJobPayload | PauseJobPayload | ResumeJobPayload, opts: { startAfter?: Date; singletonKey: string }): Promise<void> {
  return ctx.enqueue(REMOVE_QUEUE, { ...payload, workspaceId: ctx.workspaceId }, opts);
}

async function enqueueRemoval(ctx: ActionCtx, enrolmentId: string, reason: string, upstreamCampaignId?: string | null): Promise<void> {
  // No startAfter: the job is due at once, so the removal reaches the upstream within one job cycle.
  await enqueueJob(ctx, { op: 'remove', enrolmentId, reason, ...(upstreamCampaignId ? { upstreamCampaignId } : {}) }, { singletonKey: removeKey(enrolmentId) });
}

/** Removals for somebody VoyCiv may have from a launch core rolled back: by ids alone, as after an erasure. */
async function stopWithoutLaunch(ctx: ActionCtx, personId: string, reason: string, erase = false): Promise<number> {
  const marks = await repo.marksWithoutLaunch(ctx.tx, personId);
  for (const m of marks) {
    const upstreamId = await repo.launchUpstream(ctx.tx, m.launchId);
    if (erase) await repo.forgetStoreEntries(ctx.tx, enrolmentKeys(upstreamId, m.enrolmentId), true);
    await enqueueRemoval(ctx, m.enrolmentId, reason, upstreamId);
  }
  return marks.length;
}

/** Enqueues a removal for every stoppable enrolment of the given people and enrolments. */
async function stopFor(ctx: ActionCtx, reason: string, t: { personIds?: (string | null)[]; enrolmentIds?: (string | null)[] }): Promise<number> {
  const tx = ctx.tx;
  const found = new Map<string, ProspectRow>();
  let without = 0;
  for (const personId of t.personIds ?? []) {
    if (!personId || !UUID.test(personId)) continue;
    await repo.recordHandovers(tx, { personId });
    without += await stopWithoutLaunch(ctx, personId, reason);
    for (const p of await repo.prospectsForPerson(tx, personId)) if (stoppable(p)) found.set(p.enrolmentId!, p);
  }
  for (const enrolmentId of t.enrolmentIds ?? []) {
    if (!enrolmentId || !UUID.test(enrolmentId)) continue;
    const p = await repo.prospectByEnrolment(tx, enrolmentId);
    if (p && stoppable(p)) found.set(enrolmentId, p);
  }
  const upstream = new Map<string, string | null>();
  for (const [id, p] of found) {
    if (!upstream.has(p.campaignId)) {
      const c = await repo.campaign(tx, p.campaignId);
      upstream.set(p.campaignId, c && (await repo.upstreamOf(tx, c)));
    }
    await enqueueRemoval(ctx, id, reason, upstream.get(p.campaignId));
  }
  return found.size + without;
}

const strs = (p: Payload, key: string): string[] => (Array.isArray(p[key]) ? (p[key] as unknown[]).filter((x): x is string => typeof x === 'string') : []);

export const onPermissionWithdrawn: EventHandler = async (ctx, e) => {
  await stopFor(ctx, 'permission.withdrawn', { personIds: [str(payloadOf(e), 'personId')] });
};

/**
 * Core's `suppression.add` names the people whose contact point has the suppressed address
 * (`personIds`, and `personId` when there is one); each of them is stopped. Withdrawals by a
 * person arrive as `permission.withdrawn`.
 */
export const onSuppressionAdded: EventHandler = async (ctx, e) => {
  const p = payloadOf(e);
  await stopFor(ctx, 'suppression.added', {
    personIds: [str(p, 'personId'), ...strs(p, 'personIds')],
    enrolmentIds: [str(p, 'enrollmentId', 'enrolmentId')],
  });
};

/** A reply stops every sequence of the person, not only the enrolment it answered. */
export const onReplyReceived: EventHandler = async (ctx, e) => {
  const p = payloadOf(e);
  await stopFor(ctx, 'reply.received', { personIds: [str(p, 'personId')], enrolmentIds: [str(p, 'enrollmentId', 'enrolmentId')] });
};

export const onDealWon: EventHandler = async (ctx, e) => {
  await stopFor(ctx, 'deal.won', { personIds: [str(payloadOf(e), 'personId')] });
};

/** The merged-away person (`fromId`) and the enrolments the merge ended leave their sequences. */
export const onPersonMerged: EventHandler = async (ctx, e) => {
  const p = payloadOf(e);
  const ended = Array.isArray(p.endedEnrollments)
    ? p.endedEnrollments.map((x) => (x && typeof x === 'object' && typeof (x as Payload).id === 'string' ? ((x as Payload).id as string) : null))
    : [];
  await stopFor(ctx, 'person.merged', { personIds: [str(p, 'fromId')], enrolmentIds: ended });
};

/** An enrolment that core ended (unenrolled, goal, withdrawal, reply in the inbox, erasure, ...). */
export const onEnrollmentExited: EventHandler = async (ctx, e) => {
  await stopFor(ctx, 'enrollment.exited', { enrolmentIds: [str(payloadOf(e), 'enrollmentId', 'enrolmentId')] });
};

/** Pauses a paused core campaign's running VoyCiv campaigns upstream (people stay enrolled; resume is its own action). */
export const onCampaignPaused: EventHandler = async (ctx, e) => {
  const coreCampaignId = str(payloadOf(e), 'campaignId');
  if (!coreCampaignId || !UUID.test(coreCampaignId)) return;
  await repo.recordHandovers(ctx.tx, { campaignId: coreCampaignId });
  const running = await repo.campaigns(ctx.tx, { campaignId: coreCampaignId, states: ['running'] });
  if (running.length === 0) return;
  await enqueueJob(ctx, { op: 'pause', coreCampaignId, reason: AUTO_PAUSED.campaignPaused }, { singletonKey: `${REMOVE_QUEUE}:pause:${coreCampaignId}` });
};

/** The launch named by a `campaign_launch.*` event, when VoyCiv is one of its senders. */
function launchOf(e: { payload: unknown }): { launchId: string; autoSendLimitIds: string[] } | null {
  const p = payloadOf(e);
  const launchId = str(p, 'launchId');
  if (!launchId || !UUID.test(launchId)) return null;
  if (!strs(p, 'toolIds').includes('voyciv')) return null;
  return { launchId, autoSendLimitIds: strs(p, 'autoSendLimitIds').filter((id) => UUID.test(id)) };
}

/** A paused (or cancelled) launch pauses its running VoyCiv campaigns upstream, in the removal job. */
const onLaunchStopped =
  (reason: string): EventHandler =>
  async (ctx, e) => {
    const l = launchOf(e);
    if (!l) return;
    await repo.recordHandovers(ctx.tx, { launchId: l.launchId });
    const running = (await repo.campaignsForLaunch(ctx.tx, l.launchId, l.autoSendLimitIds)).filter((c) => c.state === 'running');
    if (running.length === 0) return;
    await enqueueJob(ctx, { op: 'pause', launchId: l.launchId, reason }, { singletonKey: `${REMOVE_QUEUE}:pause:launch:${l.launchId}:${reason}` });
  };

export const onLaunchPaused: EventHandler = onLaunchStopped(AUTO_PAUSED.launchPaused);
export const onLaunchCancelled: EventHandler = onLaunchStopped(AUTO_PAUSED.launchCancelled);

/** Somebody taken out of a launch whose answer was lost: VoyCiv may have them. Without a mark `enrollment.exited` covers it. */
export const onRecipientRemoved: EventHandler = async (ctx, e) => {
  const p = payloadOf(e);
  const launchId = str(p, 'launchId');
  const personId = str(p, 'personId');
  if (!launchId || !UUID.test(launchId) || !personId || !UUID.test(personId)) return;
  const enrolmentId = await repo.markedEnrolment(ctx.tx, launchId, personId);
  if (!enrolmentId) return;
  await repo.recordHandover(ctx.tx, launchId);
  await stopFor(ctx, 'campaign_launch.recipient_removed', { enrolmentIds: [enrolmentId] });
};

/** A resumed launch resumes the VoyCiv campaigns its pause paused (and only those), in the job. */
export const onLaunchResumed: EventHandler = async (ctx, e) => {
  const l = launchOf(e);
  if (!l) return;
  const paused = (await repo.campaignsForLaunch(ctx.tx, l.launchId, l.autoSendLimitIds)).filter(
    (c) => c.state === 'paused' && c.autoPausedReason === AUTO_PAUSED.launchPaused,
  );
  if (paused.length === 0) return;
  await enqueueJob(ctx, { op: 'resume', launchId: l.launchId }, { singletonKey: `${REMOVE_QUEUE}:resume:launch:${l.launchId}` });
};

/**
 * A launch core started on VoyCiv (`campaign_launch.started`): the approval itself handed
 * the reviewed copy to the provider; this records the campaign and its prospects so sync, stops and
 * the launch's pause/resume/cancel find them. Writes only the tool's own tables.
 */
export const onLaunchStarted: EventHandler = async (ctx, e) => {
  const p = payloadOf(e);
  const launchId = str(p, 'launchId');
  const campaignId = str(p, 'campaignId');
  const upstreamId = str(p, 'providerCampaignId');
  if (!launchId || !UUID.test(launchId) || !campaignId || !UUID.test(campaignId) || !upstreamId) return;
  if (!strs(p, 'toolIds').includes('voyciv')) return;
  const limit = strs(p, 'autoSendLimitIds').find((id) => UUID.test(id)) ?? null;
  const dailyCap = typeof p.dailyCap === 'number' && Number.isInteger(p.dailyCap) ? p.dailyCap : 1;
  const c = await repo.linkStartedLaunch(ctx.tx, {
    launchId,
    campaignId,
    upstreamId,
    autoSendLimitId: limit,
    name: str(p, 'name') ?? 'Launch',
    dailyCap,
    senderIds: strs(p, 'senderIds'),
    ...(typeof p.handedOff === 'number' ? { handedOff: p.handedOff } : {}),
  });
  // Somebody opted out while the approval was still handing people over: take them out again, and cancel their steps.
  for (const enrolmentId of await repo.removedWithSteps(ctx.tx, c.id)) {
    await enqueueJob(ctx, { op: 'remove', enrolmentId, reason: 'campaign_launch.started', force: true, upstreamCampaignId: upstreamId }, { singletonKey: `${removeKey(enrolmentId)}:again` });
  }
};

/** Launch subscribers (wired by index.ts). Pause and cancel only restrict, so they run while the tool is paused too. */
export const launchSubscribers: Record<LaunchTopic, EventHandler> = {
  'campaign_launch.started': (ctx, e) => onLaunchStarted(ctx, e),
  'campaign_launch.paused': restrictOnly((ctx, e) => onLaunchPaused(ctx, e)),
  'campaign_launch.cancelled': restrictOnly((ctx, e) => onLaunchCancelled(ctx, e)),
  'campaign_launch.recipient_removed': restrictOnly((ctx, e) => onRecipientRemoved(ctx, e)),
  'campaign_launch.resumed': (ctx, e) => onLaunchResumed(ctx, e),
};

/** Subscribers by topic (wired by index.ts). */
// Every stop subscriber is restrict-only: core runs it while the tool is paused too, so a stop
// received meanwhile still removes the prospect upstream (the removal job retries until it lands).
export const stopSubscribers: Record<StopTopic, EventHandler> = {
  'permission.withdrawn': restrictOnly((ctx, e) => onPermissionWithdrawn(ctx, e)),
  'suppression.added': restrictOnly((ctx, e) => onSuppressionAdded(ctx, e)),
  'reply.received': restrictOnly((ctx, e) => onReplyReceived(ctx, e)),
  'deal.won': restrictOnly((ctx, e) => onDealWon(ctx, e)),
  'person.merged': restrictOnly((ctx, e) => onPersonMerged(ctx, e)),
  'campaign.paused': restrictOnly((ctx, e) => onCampaignPaused(ctx, e)),
  'enrollment.exited': restrictOnly((ctx, e) => onEnrollmentExited(ctx, e)),
};

// ---- the job ------------------------------------------------------------------------------------

export interface RemoveOutcome {
  enrolmentId: string;
  /** removed: upstream removal done (or nothing upstream); retrying: failed, retry enqueued; gave_up: past 24 h. */
  status: 'removed' | 'retrying' | 'gave_up' | 'not_found';
  attempts?: number;
  cancelled?: number;
}

/** Pauses one campaign upstream and records it; false when the upstream could not be reached, or refused. */
async function pauseCampaign(ctx: ActionCtx, c: CampaignRow, reason: string): Promise<boolean> {
  const upstreamId = await repo.upstreamOf(ctx.tx, c);
  if (upstreamId) {
    try {
      await (await sequencer(ctx)).setState(ROUTED, upstreamId, 'paused');
    } catch {
      return false;
    }
  }
  await repo.updateCampaign(ctx.tx, c.id, { state: 'paused', autoPausedReason: reason });
  if (c.launchId) await repo.stopMarks(ctx.tx, c.launchId, ctx.now());
  return true;
}

/** While a removal has been failing for more than 10 minutes, its campaign is paused upstream. */
async function pauseIfFailingTooLong(ctx: ActionCtx, c: CampaignRow, firstFailedAt: Date): Promise<void> {
  if (ctx.now().getTime() - firstFailedAt.getTime() <= PAUSE_AFTER_MS) return;
  if (c.state !== 'running') return;
  await pauseCampaign(ctx, c, AUTO_PAUSED.removalFailing);
}

async function cancelRemaining(ctx: ActionCtx, enrolmentId: string, reason: string): Promise<number> {
  const out = await host.cancelDelegated(ctx, { enrolmentId, reason: `voyciv: ${reason}`.slice(0, 200) });
  return out.cancelled;
}

/** One removal attempt; records the failure and enqueues the retry itself (never throws for upstream failures). */
export async function removeOnce(ctx: ActionCtx, input: RemoveJobPayload): Promise<RemoveOutcome> {
  const job = RemovePayload.parse(input);
  const tx = ctx.tx;
  const prospect = await repo.prospectByEnrolment(tx, job.enrolmentId);
  if (!prospect) {
    // The rows are gone (erasure): remove upstream by the ids the job carries, then forget the store keys.
    if (!job.upstreamCampaignId) return { enrolmentId: job.enrolmentId, status: 'not_found' };
    return removeOrphan(ctx, job as RemoveJob & { upstreamCampaignId: string });
  }
  const campaign = await repo.campaign(tx, prospect.campaignId);
  const upstreamId = campaign && (await repo.upstreamOf(tx, campaign));

  const alreadyRemoved = prospect.removedAt !== null;
  if (campaign && upstreamId && (!alreadyRemoved || job.force)) {
    try {
      await (await sequencer(ctx)).removeProspect(ROUTED, upstreamId, job.enrolmentId);
    } catch (err) {
      const now = ctx.now();
      const attempts = await repo.recordRemoveFailure(tx, prospect.id, safeError(err));
      const firstFailedAt = job.firstFailedAt ? new Date(job.firstFailedAt) : now;
      await pauseIfFailingTooLong(ctx, campaign, firstFailedAt);
      const elapsed = now.getTime() - firstFailedAt.getTime();
      if (elapsed >= RETRY_WINDOW_MS) return { enrolmentId: job.enrolmentId, status: 'gave_up', attempts };
      let due = now.getTime() + backoffMs(attempts);
      // Land one retry just past the 10-minute mark, so the pause rule is applied on time.
      const pauseAt = firstFailedAt.getTime() + PAUSE_AFTER_MS + 1_000;
      if (campaign.state === 'running' && now.getTime() < pauseAt && due > pauseAt) due = pauseAt;
      due = Math.min(due, firstFailedAt.getTime() + RETRY_WINDOW_MS);
      await enqueueJob(
        ctx,
        { op: 'remove', enrolmentId: job.enrolmentId, reason: job.reason, force: job.force, firstFailedAt: firstFailedAt.toISOString(), upstreamCampaignId: upstreamId },
        { startAfter: new Date(due), singletonKey: `${removeKey(job.enrolmentId)}:retry${attempts}` },
      );
      return { enrolmentId: job.enrolmentId, status: 'retrying', attempts };
    }
  }

  const now = ctx.now();
  await repo.markRemoved(tx, prospect.id, now);
  if (campaign?.launchId) await repo.stopMarks(tx, campaign.launchId, now, prospect.personId);
  const cancelled = await cancelOrRetry(ctx, job, now, upstreamId);
  if (!alreadyRemoved) {
    await ctx.emit('voyciv.prospect.removed', { campaignId: prospect.campaignId, enrolmentId: job.enrolmentId, personId: prospect.personId, reason: job.reason });
  }
  return { enrolmentId: job.enrolmentId, status: 'removed', cancelled };
}

type RemoveJob = z.output<typeof RemovePayload>;

/**
 * Cancels the steps core still holds as delegated. In a savepoint: a refusal (e.g. the approval
 * exemption is missing) must not undo the recorded removal. A failure is retried with backoff
 * for 24 hours from its first failure, but not when core has no such steps (`stepsUnknown`).
 */
async function cancelOrRetry(ctx: ActionCtx, job: RemoveJob, now: Date, upstreamCampaignId: string | null): Promise<number> {
  try {
    return await savepoint(ctx, () => cancelRemaining(ctx, job.enrolmentId, job.reason));
  } catch (err) {
    if (stepsUnknown(err)) return 0;
    const firstFailedAt = job.firstFailedAt ? new Date(job.firstFailedAt) : now;
    if (now.getTime() - firstFailedAt.getTime() < RETRY_WINDOW_MS) {
      await enqueueJob(
        ctx,
        {
          op: 'remove',
          enrolmentId: job.enrolmentId,
          reason: job.reason,
          firstFailedAt: firstFailedAt.toISOString(),
          ...(upstreamCampaignId ? { upstreamCampaignId } : {}),
        },
        { startAfter: new Date(now.getTime() + backoffMs(1)), singletonKey: `${removeKey(job.enrolmentId)}:cancel` },
      );
    }
    if (!isZtr(err)) throw err;
    return 0;
  }
}

/** Store keys of one enrolment (provider.ts `storeKeys`); the address key in both spellings the provider uses. */
const enrolmentKeys = (upstreamCampaignId: string, enrolmentId: string) => ({
  ref: storeKeys.ref(upstreamCampaignId, enrolmentId),
  emailKey: (email: string) => [...new Set([storeKeys.email(upstreamCampaignId, email), storeKeys.email(upstreamCampaignId, email.trim().toLowerCase())])],
  out: storeKeys.out(enrolmentId),
  pending: { key: storeKeys.pending(upstreamCampaignId), externalRef: enrolmentId },
});

/** Removal of an enrolment whose prospect row was erased: upstream, then core's delegated steps, then the store keys. */
async function removeOrphan(ctx: ActionCtx, job: RemoveJob & { upstreamCampaignId: string }): Promise<RemoveOutcome> {
  const now = ctx.now();
  try {
    await (await sequencer(ctx)).removeProspect(ROUTED, job.upstreamCampaignId, job.enrolmentId);
  } catch {
    const firstFailedAt = job.firstFailedAt ? new Date(job.firstFailedAt) : now;
    const attempt = (job.attempt ?? 0) + 1;
    if (now.getTime() - firstFailedAt.getTime() >= RETRY_WINDOW_MS) return { enrolmentId: job.enrolmentId, status: 'gave_up', attempts: attempt };
    const due = Math.min(now.getTime() + backoffMs(attempt), firstFailedAt.getTime() + RETRY_WINDOW_MS);
    await enqueueJob(
      ctx,
      { op: 'remove', enrolmentId: job.enrolmentId, reason: job.reason, upstreamCampaignId: job.upstreamCampaignId, attempt, firstFailedAt: firstFailedAt.toISOString() },
      { startAfter: new Date(due), singletonKey: `${removeKey(job.enrolmentId)}:orphan${attempt}` },
    );
    return { enrolmentId: job.enrolmentId, status: 'retrying', attempts: attempt };
  }
  const cancelled = await cancelOrRetry(ctx, job, now, job.upstreamCampaignId);
  await repo.forgetStoreEntries(ctx.tx, enrolmentKeys(job.upstreamCampaignId, job.enrolmentId), false);
  return { enrolmentId: job.enrolmentId, status: 'removed', cancelled };
}

/**
 * Erasure (`purgePerson`, called by core's erasure inside its transaction, before the tool's
 * rows are deleted): every enrolment of the person that may still be live upstream gets a removal
 * job carrying the upstream campaign id, and core's delegated steps are cancelled now. The
 * person's address leaves the provider store at once; the enrolment → upstream prospect key stays
 * (without the address) only until the removal job has run. Returns the number of jobs enqueued.
 */
export async function purgePersonUpstream(ctx: ActionCtx, personId: string): Promise<number> {
  const tx = ctx.tx;
  await repo.recordHandovers(tx, { personId });
  let n = await stopWithoutLaunch(ctx, personId, 'privacy.erasure', true);
  for (const p of await repo.prospectsForPerson(tx, personId)) {
    if (!p.enrolmentId) continue;
    const c = await repo.campaign(tx, p.campaignId);
    const upstreamId = c && (await repo.upstreamOf(tx, c));
    const live = stoppable(p);
    if (live) {
      try {
        await savepoint(ctx, () => cancelRemaining(ctx, p.enrolmentId!, 'privacy.erasure'));
      } catch (err) {
        if (!isZtr(err)) throw err;
        // The removal job cancels them again.
      }
    }
    if (!upstreamId) continue;
    await repo.forgetStoreEntries(tx, enrolmentKeys(upstreamId, p.enrolmentId), live);
    if (live) {
      await enqueueJob(
        ctx,
        { op: 'remove', enrolmentId: p.enrolmentId, reason: 'privacy.erasure', upstreamCampaignId: upstreamId },
        { singletonKey: `${removeKey(p.enrolmentId)}:erasure` },
      );
      n++;
    }
  }
  return n;
}

async function pauseJob(ctx: ActionCtx, job: z.output<typeof PausePayload>): Promise<void> {
  const tx = ctx.tx;
  const targets: CampaignRow[] = [];
  if (job.campaignId) {
    const c = await repo.campaign(tx, job.campaignId);
    if (c && c.state === 'running') targets.push(c);
  }
  if (job.coreCampaignId) targets.push(...(await repo.campaigns(tx, { campaignId: job.coreCampaignId, states: ['running'] })));
  if (job.launchId) targets.push(...(await repo.campaignsForLaunch(tx, job.launchId)).filter((c) => c.state === 'running'));
  let failed = false;
  for (const c of targets) if (!(await pauseCampaign(ctx, c, job.reason))) failed = true;
  if (!failed) return;
  const now = ctx.now();
  const firstFailedAt = job.firstFailedAt ? new Date(job.firstFailedAt) : now;
  if (now.getTime() - firstFailedAt.getTime() >= RETRY_WINDOW_MS) return;
  const attempt = job.attempt + 1;
  await enqueueJob(
    ctx,
    { ...job, attempt, firstFailedAt: firstFailedAt.toISOString() },
    { startAfter: new Date(now.getTime() + backoffMs(attempt)), singletonKey: `${REMOVE_QUEUE}:pause:${job.campaignId ?? job.coreCampaignId ?? job.launchId}:retry${attempt}` },
  );
}

/**
 * Resumes the campaigns a launch pause paused, while the launch runs again in core (its status is
 * read from core's `campaign_launch`, as the tool reads `tool_install`) and their auto-send limit is still valid. A campaign that paused
 * itself for another reason (a failing removal, a send after a stop) stays paused for a person.
 */
async function resumeJob(ctx: ActionCtx, job: z.output<typeof ResumePayload>): Promise<void> {
  const tx = ctx.tx;
  if ((await repo.launchStatus(tx, job.launchId)) !== 'running') return;
  let failed = false;
  for (const c of await repo.campaignsForLaunch(tx, job.launchId)) {
    if (c.state !== 'paused' || c.autoPausedReason !== AUTO_PAUSED.launchPaused || !c.upstreamId) continue;
    if (c.autoSendLimitId) {
      const chk = await ctx.run<{ autoSendLimitId: string; senderIds: string[] }, { valid: boolean }>('sequence.auto_send_limit_check', {
        autoSendLimitId: c.autoSendLimitId,
        senderIds: c.senderIds,
      });
      if (!chk.valid) continue;
    }
    try {
      await (await sequencer(ctx)).setState(ROUTED, c.upstreamId, 'running');
    } catch {
      failed = true;
      continue;
    }
    await repo.updateCampaign(tx, c.id, { state: 'running', autoPausedReason: null });
  }
  if (!failed) return;
  const now = ctx.now();
  const firstFailedAt = job.firstFailedAt ? new Date(job.firstFailedAt) : now;
  if (now.getTime() - firstFailedAt.getTime() >= RETRY_WINDOW_MS) return;
  const attempt = job.attempt + 1;
  await enqueueJob(
    ctx,
    { ...job, attempt, firstFailedAt: firstFailedAt.toISOString() },
    { startAfter: new Date(now.getTime() + backoffMs(attempt)), singletonKey: `${REMOVE_QUEUE}:resume:launch:${job.launchId}:retry${attempt}` },
  );
}

/** The `voyciv.remove` job body: payload `{ enrolmentId, reason }` (or `{ op: 'pause', … }`). */
export async function runRemoveJob(ctx: ActionCtx, payload: unknown): Promise<void> {
  const job = JobPayload.parse(payload);
  if (job.op === 'pause') return pauseJob(ctx, job);
  if (job.op === 'resume') return resumeJob(ctx, job);
  await removeOnce(ctx, job);
}

// ---- a send after a stop ------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function campaignOf(tx: Tx, campaignId: string): Promise<CampaignRow | null> {
  if (UUID.test(campaignId)) {
    const c = await repo.campaign(tx, campaignId);
    if (c) return c;
  }
  return repo.campaignByUpstream(tx, campaignId);
}

/**
 * Called by sync for a `sent` event of a prospect whose `removed_at` is set: raises the
 * `sent_after_stop` Today status and pauses the campaign. `campaignId` is the tool's campaign id
 * or the upstream one. The send is not accepted as a valid dispatch (sync does not apply it); the
 * removal is sent again.
 */
export async function onSentAfterStop(ctx: ActionCtx, campaignId: string, enrolmentId: string): Promise<void> {
  const tx = ctx.tx;
  const campaign = await campaignOf(tx, campaignId);
  if (!campaign) return;
  const prospect = await repo.prospectByEnrolment(tx, enrolmentId);
  if (prospect) {
    await repo.upsertProspect(tx, { campaignId: prospect.campaignId, personId: prospect.personId, state: 'removed', reason: AUTO_PAUSED.sentAfterStop });
  }
  const paused = await pauseCampaign(ctx, campaign, AUTO_PAUSED.sentAfterStop);
  if (!paused) {
    // The upstream did not answer: record the alert now and retry the pause in the job.
    await repo.updateCampaign(tx, campaign.id, { autoPausedReason: AUTO_PAUSED.sentAfterStop });
    await enqueueJob(ctx, { op: 'pause', campaignId: campaign.id, reason: AUTO_PAUSED.sentAfterStop }, { singletonKey: `${REMOVE_QUEUE}:pause:${campaign.id}` });
  }
  await ctx.emit('voyciv.sent_after_stop', { campaignId: campaign.id, enrolmentId, personId: prospect?.personId ?? null });
  await enqueueJob(
    ctx,
    { op: 'remove', enrolmentId, reason: AUTO_PAUSED.sentAfterStop, force: true, ...(campaign.upstreamId ? { upstreamCampaignId: campaign.upstreamId } : {}) },
    { singletonKey: `${removeKey(enrolmentId)}:again` },
  );
}

// ---- Today --------------------------------------------------------------------------------------

export interface RemovalAlert {
  kind: 'removal_failed';
  enrolmentId: string;
  personId: string;
  campaignId: string;
  attempts: number;
  title: string;
  retry: { actionId: 'voyciv.prospects.stop'; input: { enrolmentId: string } };
}

async function displayName(ctx: ActionCtx, personId: string): Promise<string | null> {
  try {
    return await savepoint(ctx, async () => {
      const r = await ctx.tx.execute<{ display_name: string | null }>(
        sql`select display_name from public.person where id = ${personId}::uuid limit 1`,
      );
      return r.rows[0]?.display_name ?? null;
    });
  } catch {
    return null;
  }
}

/** Failing removals to show in Today (third failure on), with their Retry action. For the panel. */
export async function removalAlerts(ctx: ActionCtx, campaignId?: string): Promise<RemovalAlert[]> {
  const rows = (await repo.failingRemovals(ctx.tx, campaignId)).filter((p) => p.removeAttempts >= ALERT_AFTER_ATTEMPTS && p.enrolmentId);
  const out: RemovalAlert[] = [];
  for (const p of rows) {
    const name = (await displayName(ctx, p.personId)) ?? 'this person';
    out.push({
      kind: 'removal_failed',
      enrolmentId: p.enrolmentId!,
      personId: p.personId,
      campaignId: p.campaignId,
      attempts: p.removeAttempts,
      title: `VoyCiv could not stop outreach to ${name}`,
      retry: { actionId: 'voyciv.prospects.stop', input: { enrolmentId: p.enrolmentId! } },
    });
  }
  return out;
}

// ---- the action ---------------------------------------------------------------------------------

export const StopInput = z
  .object({ enrolmentId: z.uuid().optional(), personId: z.uuid().optional() })
  .refine((x) => (x.enrolmentId ? 1 : 0) + (x.personId ? 1 : 0) === 1, { message: 'give either enrolmentId or personId' });
export const StopOutput = z.object({
  results: z.array(
    z.object({
      enrolmentId: z.string(),
      status: z.enum(['removed', 'retrying', 'gave_up', 'not_found']),
      attempts: z.number().optional(),
      cancelled: z.number().optional(),
    }),
  ),
});

export const stopAction = defineAction({
  id: 'voyciv.prospects.stop',
  version: 1,
  title: "Stop a person's sequence",
  description: 'Removes a person from their VoyCiv sequence now and cancels the steps not yet sent (also the Retry of a failed removal).',
  input: StopInput,
  output: StopOutput,
  effects: ['write'],
  permissions: ['people:write'],
  idempotent: true,
  async handler(ctx, input) {
    const tx = ctx.tx;
    if (input.personId) await repo.recordHandovers(tx, { personId: input.personId });
    const enrolmentIds = input.enrolmentId
      ? [input.enrolmentId]
      : (await repo.prospectsForPerson(tx, input.personId!)).filter(stoppable).map((p) => p.enrolmentId!);
    const results: RemoveOutcome[] = [];
    // A Retry starts a new 24-hour window from now.
    for (const enrolmentId of enrolmentIds) results.push(await removeOnce(ctx, { op: 'remove', enrolmentId, reason: 'manual' }));
    return { results };
  },
});
