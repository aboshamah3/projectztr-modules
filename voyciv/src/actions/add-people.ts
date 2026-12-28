// `voyciv.campaigns.add_people` (outbound): hands more people of the sequence's list to a
// launched VoyCiv sequence under its launch auto-send limit, capped by the auto-send limit's maximum people.
//
// Within the cap: the people go through core's `sequence.delegate` (auto-send limit re-checked, gate
// per person) like the launch, in batches of 100. Over the cap: a new auto-send limit is needed for
// exactly the extra people. A person (web app or CLI, or the person deciding the ticket) is that
// approval: the old auto-send limit is closed and a new one (same campaign version, list, senders and
// daily cap; maximum = the people of this call) is opened and bound to the sequence. Any other
// principal gets `approval_required` with an approval id (core's own ticket, or one from here for
// an operator key); deciding it as an API key / OAuth client is refused.
//
// Prospect dedupe (PD2 review): a retry with a different batch key does not re-add a person. The
// provider keeps a ledger per (campaign, externalRef = enrolment id) in its store and skips
// refs it already handed off, whatever the batch key; the upstream also merges prospects by email.
// People already recorded on the sequence are skipped here before any hand-off.
import { z } from 'zod';
import { ZtrError, defineAction, type Effect } from '@ztr/sdk';
import { repo } from '../repo.js';
import { beingDecided, core, isPerson, personOnly, recordedPeople, requestApproval, setCampaignAutoSendLimit, tallies } from './launch-common.js';
import { handOff } from './launch.js';

export const AddPeopleInput = z
  .object({
    campaignId: z.uuid(),
    personIds: z.array(z.uuid()).min(1).max(1000),
  })
  .strict();

export const AddPeopleOutput = z.discriminatedUnion('status', [
  z.object({ status: z.literal('approval_required'), approvalId: z.string(), expiresAt: z.string() }),
  z.object({
    status: z.enum(['added', 'partial']),
    campaignId: z.string(),
    autoSendLimitId: z.string(),
    /** People of this call that were handed off. */
    added: z.number(),
    handedOff: z.number(),
    excluded: z.array(z.object({ reason: z.string(), count: z.number() })),
    remaining: z.number(),
    error: z.object({ code: z.string(), message: z.string() }).optional(),
  }),
]);

/** Identity of the action, for its approval tickets (binding = id + version + input). */
const SELF = { id: 'voyciv.campaigns.add_people', version: 1, title: 'Add people to a running sequence', effects: ['outbound'] as Effect[] };

export const addPeopleAction = defineAction({
  id: SELF.id,
  version: SELF.version,
  title: SELF.title,
  description: "Hands more people to a running VoyCiv sequence, within its approved launch auto-send limit's limit.",
  input: AddPeopleInput,
  output: AddPeopleOutput,
  effects: SELF.effects,
  permissions: ['journeys:write'],
  idempotent: true,
  async handler(ctx, input) {
    const tx = ctx.tx;
    const campaign = await repo.campaign(tx, input.campaignId);
    if (!campaign) throw new ZtrError('not_found', `sequence "${input.campaignId}" not found`);
    if (!campaign.upstreamId || !campaign.autoSendLimitId) {
      throw new ZtrError('conflict', 'this sequence was never launched; launch it first', { reason: 'not_launched' });
    }
    // Adding a recipient after a launch's approval needs a new launch and a new approval.
    if (campaign.launchId) {
      throw new ZtrError('conflict', 'this sequence sends a launch approved in core; add people with a new launch (campaigns.launches.create) and its approval', {
        reason: 'launch_needs_new_approval',
        launchId: campaign.launchId,
      });
    }
    if (campaign.state !== 'running' && campaign.state !== 'paused') {
      throw new ZtrError('conflict', `the sequence is ${campaign.state}`, { reason: `campaign_${campaign.state}` });
    }
    const env = await core.autoSendLimit(ctx, campaign.autoSendLimitId);
    if (!env || !env.listId || env.campaignVersion === null) throw new ZtrError('conflict', 'the launch auto-send limit is gone', { reason: 'approval_stale' });
    const done = await recordedPeople(tx, campaign.id);
    const fresh = [...new Set(input.personIds)].filter((p) => !done.has(p));
    const before = (await tallies(tx, campaign.id)).handedOff;

    let autoSendLimitId = campaign.autoSendLimitId;
    const room = env.status === 'open' && env.maxTotal !== null ? Math.max(0, env.maxTotal - env.usedCount) : 0;
    if (fresh.length > room) {
      if (!isPerson(ctx)) {
        if (await beingDecided(ctx, SELF, input)) throw personOnly('Adding people beyond the approved maximum');
        return requestApproval(ctx, SELF, input, {
          scope: { campaignId: campaign.id, coreCampaignId: campaign.campaignId, listId: env.listId, senderIds: campaign.senderIds, dailyCap: campaign.dailyCap },
          counts: { people: fresh.length, approvedMaximum: env.maxTotal, used: env.usedCount },
          reason: 'max_people_exceeded',
        });
      }
      const scope = { campaignId: campaign.campaignId, listId: env.listId, senderIds: campaign.senderIds, dailyCap: campaign.dailyCap, maxPeople: fresh.length };
      const chk = await ctx.run<typeof scope, { valid: boolean; reason?: string; hash: string | null }>('sequence.auto_send_limit_check', scope);
      if (!chk.valid || !chk.hash) throw new ZtrError('conflict', `the campaign cannot take more people (${chk.reason ?? 'invalid'})`, { reason: chk.reason ?? 'approval_stale' });
      ({ autoSendLimitId } = await core.openAutoSendLimit(ctx, {
        campaignId: campaign.campaignId,
        campaignVersion: env.campaignVersion,
        templateHash: chk.hash,
        listId: env.listId,
        maxPerDay: campaign.dailyCap,
        maxTotal: fresh.length,
      }));
      if (env.status === 'open') await core.closeAutoSendLimit(ctx, env.id);
      await setCampaignAutoSendLimit(tx, campaign.id, autoSendLimitId);
    }

    const h = await handOff(ctx, {
      campaign,
      upstreamId: campaign.upstreamId,
      autoSendLimitId,
      senderIds: campaign.senderIds,
      listId: env.listId,
      only: fresh,
    });
    const t = await tallies(tx, campaign.id);
    return {
      status: h.error ? ('partial' as const) : ('added' as const),
      campaignId: campaign.id,
      autoSendLimitId,
      added: t.handedOff - before,
      handedOff: t.handedOff,
      excluded: t.excluded,
      remaining: h.remaining,
      ...(h.error ? { error: h.error } : {}),
    };
  },
});
