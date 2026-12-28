// `voyciv.campaigns.preview` (read; deprecated since 1.4.0, use `campaigns.launches.create` and
// `campaigns.launches.review` with VoyCiv as the email sender): who a launch would reach, who is
// excluded and why (core's own screening when the launch is created), three samples of the exact
// copy, the pace and the hash a launch must carry. A thin wrapper over core's launches: the draft
// launch it reviews is rolled back, so it sends nothing and keeps nothing.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionCtx } from '@ztr/sdk';
import {
  Expected,
  Scope,
  buildLaunch,
  campaignPace,
  core,
  isZtr,
  senderProblems,
  sendersDailyLimit,
  type DelegatePreview,
  type LaunchDraft,
  type SenderProblem,
} from './launch-common.js';

export const PreviewInput = Scope.extend({
  /** The auto-send limit's maximum people; absent: everyone eligible now. */
  maxPeople: z.number().int().min(1).max(50_000).optional(),
}).strict();
export type PreviewInput = z.infer<typeof PreviewInput>;

export const PreviewOutput = Expected.extend({
  sendsPerDay: z.number().int().min(0),
  estimatedDays: z.number().int().min(0),
  limitHash: z.string(),
  maxPeople: z.number().int(),
  total: z.number().int(),
  unsupported: z.array(z.object({ stepId: z.string(), reason: z.string() })),
  senderProblems: z.array(
    z.object({ senderId: z.string(), address: z.string().nullable(), problem: z.string(), message: z.string() }),
  ),
});
export type PreviewOutput = z.infer<typeof PreviewOutput>;

/** New emails a day: the daily cap, bounded by the senders' combined daily limit when known. */
export function pace(dailyCap: number, sendersLimit: number, eligible: number, steps: { waitDays: number }[]): { sendsPerDay: number; estimatedDays: number } {
  const sendsPerDay = sendersLimit > 0 ? Math.min(dailyCap, sendersLimit) : dailyCap;
  if (eligible === 0 || steps.length === 0) return { sendsPerDay, estimatedDays: 0 };
  // Every eligible person gets every step; the last starts after the waits of all steps.
  const emails = eligible * steps.length;
  const waits = steps.reduce((n, s) => n + s.waitDays, 0);
  return { sendsPerDay, estimatedDays: Math.ceil(emails / Math.max(1, sendsPerDay)) + waits };
}

/** The old pre-launch preview through core's `sequence.delegate_preview` (legacy auto-send limits only). */
export async function legacyPreview(ctx: ActionCtx, input: PreviewInput): Promise<DelegatePreview> {
  return core.delegatePreview(ctx, {
    campaignId: input.campaignId,
    listId: input.listId,
    senderIds: input.senderIds,
    dailyCap: input.dailyCap,
    ...(input.maxPeople !== undefined ? { maxPeople: input.maxPeople } : {}),
    samples: 3,
  });
}

/**
 * The preview in the old shape, built on core's launches: a draft launch of the
 * campaign to the list with VoyCiv as the email sender, trimmed to `maxPeople`, then reviewed
 * (`campaigns.launches.create`, `remove_recipient`, `review`, `messages`). `limitHash` is the
 * review's content hash, which binds the campaign version, the senders, the daily cap and every
 * recipient's frozen copy, not the launch id: the same scope reviewed again gives the same hash.
 * The caller decides whether the draft stays (launch) or is rolled back (preview).
 */
export async function computeLaunchPreview(ctx: ActionCtx, input: PreviewInput): Promise<{ out: PreviewOutput; launch: LaunchDraft; problems: SenderProblem[] }> {
  const launch = await buildLaunch(ctx, input);
  const r = launch.review;
  const problems = await senderProblems(ctx.tx, input.senderIds);
  const steps = await campaignPace(ctx.tx, input.campaignId);
  const { sendsPerDay, estimatedDays } = pace(input.dailyCap, await sendersDailyLimit(ctx.tx, input.senderIds), r.recipients, steps);
  // One reason per excluded person (the first of core's reasons), so `total` counts people: review's
  // own `excluded` counts each reason, and a person excluded for two reasons would count twice.
  const ex = await ctx.tx.execute<{ reason: string; n: number }>(sql`
    select case when state = 'removed' then 'auto_send_limit_exhausted'
                else coalesce(nullif(split_part(excluded_reason, ',', 1), ''), 'excluded') end as reason,
           count(*)::int as n
      from public.campaign_launch_recipient
     where launch_id = ${launch.launchId}::uuid and state <> 'included'
     group by 1`);
  const excluded = ex.rows
    .map((x) => ({ reason: x.reason, count: Number(x.n) }))
    .sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0));
  const out: PreviewOutput = {
    eligible: r.recipients,
    excluded,
    samples: launch.samples,
    sendsPerDay,
    estimatedDays,
    limitHash: r.contentHash,
    maxPeople: input.maxPeople ?? r.recipients,
    total: r.recipients + excluded.reduce((n, x) => n + x.count, 0),
    unsupported: [],
    senderProblems: problems,
  };
  return { out, launch, problems };
}

/**
 * As `computeLaunchPreview`, inside a savepoint that is always rolled back: nothing is kept. A
 * caller whose writes need approval (a non-operator key, an OAuth client) would get a ticket for
 * the draft launch, which the rollback deletes: that caller is refused instead, with no approval id.
 */
export async function computePreview(ctx: ActionCtx, input: PreviewInput): Promise<{ out: PreviewOutput; problems: SenderProblem[] }> {
  await ctx.tx.execute(sql`savepoint voyciv_preview`);
  try {
    const { out, problems } = await computeLaunchPreview(ctx, input);
    return { out, problems };
  } catch (err) {
    if (isZtr(err) && err.code === 'approval_required') {
      throw new ZtrError('forbidden', 'this preview drafts a core launch, which needs approval for this caller; preview cannot keep that ticket', {
        reason: 'preview_needs_operator',
        hint: 'use campaigns.launches.create and campaigns.launches.review; each returns an approval id for this key',
      });
    }
    throw err;
  } finally {
    await ctx.tx.execute(sql`rollback to savepoint voyciv_preview`);
  }
}

export const previewAction = defineAction({
  id: 'voyciv.campaigns.preview',
  version: 1,
  title: 'Preview a sequence launch',
  description:
    'Deprecated: use campaigns.launches.create (VoyCiv as the email sender) and campaigns.launches.review. Shows who a sequence would reach, who is excluded and why (one reason per person), three rendered samples, the expected pace and the limitHash to launch with. Sends nothing, keeps nothing. A caller whose writes need approval (non-operator key, OAuth client) is refused with forbidden (preview_needs_operator): use campaigns.launches.create and campaigns.launches.review, each of which returns an approval id.',
  input: PreviewInput,
  output: PreviewOutput,
  effects: ['read'],
  permissions: ['journeys:read'],
  idempotent: true,
  async handler(ctx, input) {
    return (await computePreview(ctx, input)).out;
  },
});
