// `voyciv.campaigns.launch` (outbound) and `voyciv.campaigns.pause` / `resume` (write).
//
// Since 1.4.0 launch is a deprecated thin wrapper over core's launches, keeping its
// input and output: a person's launch creates the launch (VoyCiv as the email sender), reviews it,
// refuses with `preview_changed` when the review differs from the preview the person saw, and
// submits it (`campaigns.launches.submit`, `approve: true` for a person who may decide approvals,
// otherwise core's launch ticket). Core's approval starts VoyCiv with the frozen copy. Anyone else
// gets this tool's ticket, which only a person can decide (then this runs again as that person).
// The text below describes the pre-launch path, still used to resume a legacy auto-send limit.
//
// Launch, without `autoSendLimitId`: the input carries the scope, the preview's auto-send limit hash and what
// the preview showed (`expected`: counts and three samples). The launch recomputes the preview
// with core and refuses (`conflict`, `preview_changed`) when anything differs, so what a person
// approved is what runs. Then:
// - a person (web app or CLI; also the person deciding an approval ticket) is the approval: the
//   launch opens the auto-send limit (core `auto_send_limits.open`, hash = the preview's) and runs;
// - any other principal gets `approval_required` with an approval id. Core raises it itself for
//   principals that need approval; an operator key (which core lets through) gets a ticket from
//   here, returned as `{ status: 'approval_required', approvalId }`. The ticket's preview holds the
//   samples, the counts and the scope. Deciding it as an API key / OAuth client is refused here
//   (core already refuses `ai_run`).
// With `autoSendLimitId` (an approved auto-send limit, e.g. to resume a partial launch): core must report the
// auto-send limit valid for these senders with exactly `limitHash`.
//
// Running: one campaign per auto-send limit (`voyciv_campaign.auto_send_limit_id` unique; reused on resume),
// created upstream with idempotency key = the auto-send limit id; list members not yet recorded go to
// core's `sequence.delegate` in batches of 100 (core re-checks the auto-send limit and runs the gate per
// person; enrolment ids, and so the upstream idempotency keys, are deterministic). Each batch runs
// under a savepoint: a failing batch is rolled back alone and the launch returns
// `{ status: 'partial' }` with the progress committed; calling launch again with the auto-send limit id
// resumes with the remaining people, so no prospect is added twice. Each excluded person's row
// stores the hand-off reason. Last, the campaign is started.
//
// PD2 review (campaign id not bound by the auto-send limit hash): the auto-send limit binds the campaign
// instead: a launch under an auto-send limit always reuses that auto-send limit's campaign (unique index), and
// the campaign is created with the auto-send limit id as its idempotency key.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionCtx, type ErrorCode, type SequenceStep } from '@ztr/sdk';
import { launchRef } from '../provider.js';
import { repo, type CampaignRow } from '../repo.js';
import {
  Expected,
  ROUTED,
  type LaunchSubmitted,
  Scope,
  assertSendersReady,
  beingDecided,
  canonicalJson,
  core,
  expectedOf,
  isPerson,
  isZtr,
  launches,
  personOnly,
  prospectStateOf,
  recordedPeople,
  requestApproval,
  listMembers,
  sequencer,
  tallies,
} from './launch-common.js';
import { computeLaunchPreview, computePreview, legacyPreview } from './preview.js';

export const BATCH = 100;

export const LaunchInput = Scope.extend({
  maxPeople: z.number().int().min(1).max(50_000),
  limitHash: z.string().min(1).max(200),
  name: z.string().min(1).max(200).optional(),
  expected: Expected.optional(),
  autoSendLimitId: z.uuid().optional(),
}).strict();
export type LaunchInput = z.infer<typeof LaunchInput>;

const Tally = z.array(z.object({ reason: z.string(), count: z.number() }));
export const LaunchOutput = z.discriminatedUnion('status', [
  z.object({ status: z.literal('approval_required'), approvalId: z.string(), expiresAt: z.string() }),
  z.object({
    status: z.enum(['launched', 'partial']),
    campaignId: z.string(),
    upstreamId: z.string(),
    autoSendLimitId: z.string(),
    handedOff: z.number(),
    excluded: Tally,
    remaining: z.number(),
    error: z.object({ code: z.string(), message: z.string() }).optional(),
  }),
]);
export type LaunchOutput = z.infer<typeof LaunchOutput>;

const stale = (reason: string, message: string) => new ZtrError('conflict', message, { reason });

type Hours = { start: number; end: number } | 'any';

/**
 * The sending window: Monday to Friday, the hours of VoyCiv's sending rule in core, in the rule's time zone, else the
 * workspace's. The same window as core hands over with a launch it starts itself (`launchWindow`, core's sequence/delegate.ts).
 */
async function sendingWindow(ctx: ActionCtx): Promise<{ tz: string; days: number[]; start: string; end: string }> {
  const rule = await ctx.run<{ id: string }, { effectiveHours: Hours; effectiveTimezone: string }>('tools.sending_rules.get', { id: 'voyciv' });
  const { start, end } = rule.effectiveHours === 'any' ? { start: 0, end: 24 } : rule.effectiveHours;
  // The end of the day is 23:59: a time of day has no 24:00.
  const hh = (h: number) => (h === 24 ? '23:59' : `${String(h).padStart(2, '0')}:00`);
  // VoyCiv takes one range within a day. Core lets nobody set hours over midnight for it.
  const open = start < end ? { start: hh(start), end: hh(end) } : { start: '09:00', end: '17:00' };
  return { tz: rule.effectiveTimezone, days: [1, 2, 3, 4, 5], ...open };
}

/** Hands every not-yet-recorded list member to core in batches; see the file comment. */
export async function handOff(
  ctx: ActionCtx,
  c: { campaign: CampaignRow; upstreamId: string; autoSendLimitId: string; senderIds: string[]; listId: string; only?: string[] },
): Promise<{ remaining: number; error?: { code: string; message: string } }> {
  const tx = ctx.tx;
  const done = await recordedPeople(tx, c.campaign.id);
  const todo = (c.only ?? (await listMembers(tx, c.listId))).filter((p) => !done.has(p));
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    await tx.execute(sql`savepoint voyciv_handoff`);
    let results;
    try {
      ({ results } = await core.delegate(ctx, {
        campaignId: c.upstreamId,
        autoSendLimitId: c.autoSendLimitId,
        senderIds: c.senderIds,
        items: batch.map((personId) => ({ personId })),
      }));
    } catch (err) {
      await tx.execute(sql`rollback to savepoint voyciv_handoff`);
      if (!isZtr(err)) throw err;
      return { remaining: todo.length - i, error: { code: err.code, message: err.message } };
    }
    await tx.execute(sql`release savepoint voyciv_handoff`);
    for (const [k, r] of results.entries()) {
      const { state, reason } = prospectStateOf(r);
      await repo.upsertProspect(tx, { campaignId: c.campaign.id, personId: r.personId ?? batch[k]!, enrolmentId: r.enrolmentId, state, reason });
    }
  }
  return { remaining: 0 };
}

async function run(ctx: ActionCtx, input: LaunchInput, autoSendLimitId: string, steps: SequenceStep[] | null): Promise<LaunchOutput> {
  const tx = ctx.tx;
  let campaign =
    (await repo.campaignByAutoSendLimit(tx, autoSendLimitId)) ??
    (await repo.insertCampaign(tx, {
      campaignId: input.campaignId,
      autoSendLimitId,
      name: input.name ?? 'Sequence',
      dailyCap: input.dailyCap,
      senderIds: input.senderIds,
    }));
  const seq = await sequencer(ctx);
  let upstreamId = campaign.upstreamId;
  if (!upstreamId) {
    const s = steps ?? (await legacyPreview(ctx, { ...pick(input), maxPeople: input.maxPeople })).steps;
    ({ campaignId: upstreamId } = await seq.createCampaign(
      ROUTED,
      { name: campaign.name, steps: s, senderIds: input.senderIds, dailyCap: input.dailyCap, window: await sendingWindow(ctx) },
      { idempotencyKey: autoSendLimitId },
    ));
    await repo.updateCampaign(tx, campaign.id, { upstreamId });
    campaign = { ...campaign, upstreamId };
  }
  const h = await handOff(ctx, { campaign, upstreamId, autoSendLimitId, senderIds: input.senderIds, listId: input.listId });
  let error = h.error;
  if (!error && campaign.state !== 'running') {
    try {
      await seq.setState(ROUTED, upstreamId, 'running');
      await repo.updateCampaign(tx, campaign.id, { state: 'running', autoPausedReason: null });
      await ctx.emit('voyciv.campaign.launched', { campaignId: campaign.id, coreCampaignId: input.campaignId, autoSendLimitId });
    } catch (err) {
      if (!isZtr(err)) throw err;
      error = { code: err.code, message: err.message };
    }
  }
  const t = await tallies(tx, campaign.id);
  return {
    status: error ? 'partial' : 'launched',
    campaignId: campaign.id,
    upstreamId,
    autoSendLimitId,
    handedOff: t.handedOff,
    excluded: t.excluded,
    remaining: h.remaining,
    ...(error ? { error } : {}),
  };
}

const pick = (i: LaunchInput) => ({ campaignId: i.campaignId, listId: i.listId, senderIds: i.senderIds, dailyCap: i.dailyCap });

export const LOST_LAUNCH = {
  paused: 'VoyCiv did not confirm this launch. It is paused there now, but some people may already have got the first email. Nothing was saved here. You can launch again in a few minutes.',
  notPaused: 'VoyCiv did not confirm this launch and may be writing to these people. It could not be paused yet and will be paused as soon as VoyCiv answers. Until then a new launch leaves these people out.',
} as const;

/**
 * Here the core launch is made in the same transaction, so a failure rolls it back and nobody can approve it again or
 * cancel it. When VoyCiv may have its people, its campaign is therefore paused now; no later start turns it on.
 * `voyciv.sync` makes sure of the pause and then frees the people for a new launch (./sync.ts).
 */
async function afterLostAnswer(ctx: ActionCtx, launchId: string, err: unknown): Promise<unknown> {
  const e = err as { code?: ErrorCode; details?: Record<string, unknown> | null };
  if (!isZtr(err) || e.details?.handedOver !== true) return err;
  const paused = await sequencer(ctx)
    .then((s) => s.setState(ROUTED, launchRef(launchId), 'paused'))
    .then(() => true, () => false);
  const plain = paused ? LOST_LAUNCH.paused : LOST_LAUNCH.notPaused;
  return new ZtrError(e.code!, plain, { ...e.details, plain });
}

export const launchAction = defineAction({
  id: 'voyciv.campaigns.launch',
  version: 1,
  title: 'Launch a sequence',
  description:
    "Deprecated: use campaigns.launches.create, review and submit with VoyCiv as the email sender. Launches the previewed sequence through core's launches: pass the preview's limitHash, maxPeople and expected (counts and samples). A person must approve the launch; anyone else gets approval_required with the approval id.",
  input: LaunchInput,
  output: LaunchOutput,
  effects: ['outbound'],
  permissions: ['journeys:write'],
  idempotent: true,
  async handler(ctx, input): Promise<LaunchOutput> {
    await assertSendersReady(ctx.tx, input.senderIds);
    if (input.autoSendLimitId) {
      const chk = await core.autoSendLimitCheck(ctx, { autoSendLimitId: input.autoSendLimitId, senderIds: input.senderIds });
      if (!chk.valid) throw stale(chk.reason ?? 'approval_stale', `the launch auto-send limit is not valid any more (${chk.reason ?? 'approval_stale'})`);
      const env = await core.autoSendLimit(ctx, input.autoSendLimitId);
      if (chk.hash !== input.limitHash || !env || env.campaignId !== input.campaignId || env.listId !== input.listId) {
        throw stale('approval_stale', 'the launch auto-send limit does not cover this campaign, list, senders or limits');
      }
      // The upstream paces delegated sends itself (core cannot), so the pace and size the person
      // approved must be exactly the ones the campaign is created with.
      if (env.maxPerDay !== input.dailyCap || env.maxTotal !== input.maxPeople) {
        throw stale('approval_stale', 'the daily limit or the number of people differs from what was approved');
      }
      // A launch core started: nothing to hand off here, report it as it stands.
      const started = await repo.campaignByAutoSendLimit(ctx.tx, input.autoSendLimitId);
      if (started?.launchId && started.upstreamId) {
        const t = await tallies(ctx.tx, started.id);
        return { status: 'launched', campaignId: started.id, upstreamId: started.upstreamId, autoSendLimitId: input.autoSendLimitId, handedOff: t.handedOff, excluded: t.excluded, remaining: 0 };
      }
      return run(ctx, input, input.autoSendLimitId, null);
    }

    if (!input.expected) throw new ZtrError('invalid_input', 'pass "expected" (the preview\'s eligible, excluded and samples) to request a launch');
    const changed = (out: { limitHash: string } & Expected) =>
      out.limitHash !== input.limitHash || canonicalJson(expectedOf(out)) !== canonicalJson(input.expected);
    if (!isPerson(ctx)) {
      // Not a person: the same tool-level ticket as before; deciding it re-runs this as the person.
      if (await beingDecided(ctx, launchAction, input)) throw personOnly('A launch');
      const { out } = await computePreview(ctx, { ...pick(input), maxPeople: input.maxPeople });
      if (changed(out)) throw stale('preview_changed', 'the audience, the content or the limits changed since this preview; preview again and approve the new one');
      return requestApproval(ctx, launchAction, input, {
        scope: { ...pick(input), maxPeople: input.maxPeople, name: input.name ?? null, limitHash: input.limitHash },
        counts: { eligible: out.eligible, excluded: out.excluded, total: out.total },
        samples: out.samples,
        sendsPerDay: out.sendsPerDay,
        estimatedDays: out.estimatedDays,
      });
    }
    // A person: core's launch, reviewed again here (a throw rolls the draft back), then submitted.
    const { out, launch } = await computeLaunchPreview(ctx, { ...pick(input), maxPeople: input.maxPeople });
    if (changed(out)) throw stale('preview_changed', 'the audience, the content or the limits changed since this preview; preview again and approve the new one');
    let submitted: LaunchSubmitted;
    try {
      submitted = await launches.submit(ctx, { launchId: launch.launchId, contentHash: out.limitHash, ...(mayApproveLaunch(ctx) ? { approve: true } : {}) });
    } catch (err) {
      // A person who may not decide approvals gets core's launch ticket (the draft stays for it).
      if (isZtr(err) && err.code === 'approval_required') {
        const d = ((err as { details?: { approvalId?: string; expiresAt?: Date | string } }).details ?? {});
        const expiresAt = d.expiresAt instanceof Date ? d.expiresAt.toISOString() : String(d.expiresAt ?? '');
        return { status: 'approval_required', approvalId: String(d.approvalId ?? ''), expiresAt };
      }
      throw await afterLostAnswer(ctx, launch.launchId, err);
    }
    const d = submitted.delegated;
    if (!d) throw new ZtrError('conflict', 'core did not hand this launch to VoyCiv', { reason: 'not_delegated', launchId: launch.launchId });
    const campaign = d.providerCampaignId
      ? await repo.linkStartedLaunch(ctx.tx, {
          launchId: launch.launchId,
          campaignId: input.campaignId,
          upstreamId: d.providerCampaignId,
          autoSendLimitId: submitted.autoSendLimitId,
          name: input.name ?? 'Sequence',
          dailyCap: input.dailyCap,
          senderIds: input.senderIds,
        })
      : null;
    if (campaign) await ctx.emit('voyciv.campaign.launched', { campaignId: campaign.id, coreCampaignId: input.campaignId, autoSendLimitId: submitted.autoSendLimitId });
    const excluded = new Map(out.excluded.map((x) => [x.reason, x.count]));
    for (const x of d.skipped) excluded.set(x.reason, (excluded.get(x.reason) ?? 0) + 1);
    return {
      status: 'launched',
      campaignId: campaign?.id ?? launch.launchId,
      upstreamId: d.providerCampaignId,
      autoSendLimitId: submitted.autoSendLimitId,
      handedOff: d.handedOff,
      excluded: [...excluded].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : 1)),
      remaining: 0,
    };
  },
});

/** A person in the web app or CLI who may decide approvals: core's `mayApproveLaunch`. */
const mayApproveLaunch = (ctx: ActionCtx) =>
  ctx.principal.kind === 'user' && (ctx.principal.via === 'web' || ctx.principal.via === 'cli') && ctx.principal.permissions.has('approvals:decide');

export const CampaignRef = z.object({ campaignId: z.uuid() }).strict();
export const CampaignStateOutput = z.object({ campaignId: z.string(), state: z.enum(['draft', 'running', 'paused', 'stopped', 'failed']) });

async function campaignOrThrow(ctx: ActionCtx, id: string): Promise<CampaignRow & { upstreamId: string }> {
  const c = await repo.campaign(ctx.tx, id);
  if (!c) throw new ZtrError('not_found', `sequence "${id}" not found`);
  if (!c.upstreamId) throw new ZtrError('conflict', 'this sequence was never created in VoyCiv; launch it first', { reason: 'not_launched' });
  return c as CampaignRow & { upstreamId: string };
}

export const pauseAction = defineAction({
  id: 'voyciv.campaigns.pause',
  version: 1,
  title: 'Pause a sequence',
  description: 'Pauses a running VoyCiv sequence. Nothing more is sent until it is resumed.',
  input: CampaignRef,
  output: CampaignStateOutput,
  effects: ['write'],
  permissions: ['journeys:write'],
  idempotent: true,
  async handler(ctx, input) {
    const c = await campaignOrThrow(ctx, input.campaignId);
    if (c.state === 'paused') return { campaignId: c.id, state: 'paused' as const };
    if (c.state !== 'running') throw new ZtrError('conflict', `the sequence is ${c.state}`, { reason: `campaign_${c.state}` });
    await (await sequencer(ctx)).setState(ROUTED, c.upstreamId, 'paused');
    await repo.updateCampaign(ctx.tx, c.id, { state: 'paused' });
    return { campaignId: c.id, state: 'paused' as const };
  },
});

export const resumeAction = defineAction({
  id: 'voyciv.campaigns.resume',
  version: 1,
  title: 'Resume a sequence',
  description: 'Resumes a paused VoyCiv sequence while its approved launch auto-send limit is still valid. A sequence core launched resumes only while that core launch is running (a paused launch is resumed with campaigns.launches.resume; here it is refused with conflict, reason launch_paused).',
  input: CampaignRef,
  output: CampaignStateOutput,
  effects: ['write'],
  permissions: ['journeys:write'],
  idempotent: true,
  async handler(ctx, input) {
    const c = await campaignOrThrow(ctx, input.campaignId);
    if (c.state === 'running') return { campaignId: c.id, state: 'running' as const };
    if (c.state !== 'paused') throw new ZtrError('conflict', `the sequence is ${c.state}`, { reason: `campaign_${c.state}` });
    // SR-8: a sequence that paused itself for safety (an opted-out person could not be removed
    // upstream, mail went out after a stop, a sender failed) is resumed only by a person.
    if (c.autoPausedReason && !isPerson(ctx)) {
      throw new ZtrError('forbidden', `this sequence paused itself (${c.autoPausedReason}); only a person can resume it, in the web app or the CLI`, {
        reason: 'auto_paused',
        autoPausedReason: c.autoPausedReason,
      });
    }
    // A campaign core launched sends only while core's launch runs: a launch paused (or ended) in
    // core is resumed there (`campaigns.launches.resume`), which resumes this campaign too.
    if (c.launchId) {
      const status = await repo.launchStatus(ctx.tx, c.launchId);
      if (status !== 'running') {
        throw new ZtrError('conflict', `the core launch of this sequence is ${status ?? 'missing'}; resume the launch in core, which resumes this sequence`, {
          reason: 'launch_paused',
          launchStatus: status,
          hint: 'campaigns.launches.resume',
        });
      }
    }
    if (!c.autoSendLimitId) throw stale('approval_stale', 'this sequence has no launch auto-send limit');
    const chk = await core.autoSendLimitCheck(ctx, { autoSendLimitId: c.autoSendLimitId, senderIds: c.senderIds });
    if (!chk.valid) {
      throw stale(chk.reason ?? 'approval_stale', `the launch auto-send limit is not valid any more (${chk.reason ?? 'approval_stale'}); launch it again for a new approval`);
    }
    await assertSendersReady(ctx.tx, c.senderIds);
    await (await sequencer(ctx)).setState(ROUTED, c.upstreamId, 'running');
    await repo.updateCampaign(ctx.tx, c.id, { state: 'running', autoPausedReason: null });
    return { campaignId: c.id, state: 'running' as const };
  },
});
