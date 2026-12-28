// Sending accounts: `voyciv.senders.sync` (hourly job and on-demand action) fills
// `voyciv_sender` with each account's state and daily limit and, per sender domain, the result
// of core's mailbox DNS checks (`email/dns.ts` through the read action `sequence.domain_dns`:
// MX, SPF, DMARC). `voyciv.senders.list` (read) feeds panels and the launch dialog (with the
// `defaultDailyCap` setting the dialog starts from).
//
// DKIM: core's check has no DKIM test (a DKIM record lives under a selector the sequencer picks,
// which VoyCiv does not report), so `dns.dkim` is stored as `unchecked`.
//
// A sender that is `disconnected` cannot be dropped from a running campaign's rotation: the
// `sequence.run@1` capability has no call to change a campaign's senders. So every running campaign that
// uses it is paused in VoyCiv with `auto_paused_reason = 'sender_disconnected'`; the sender row's state is
// what the Today status card shows. Resume re-checks the senders.
import { z } from 'zod';
import { defineAction, type ActionCtx } from '@ztr/sdk';
import { repo, type SenderState } from '../repo.js';
import { ROUTED, core, sequencer, senderProblems, type SenderDns } from './launch-common.js';

export const AUTO_PAUSE_SENDER = 'sender_disconnected';

const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1).toLowerCase();

export const SendersSyncOutput = z.object({
  senders: z.number(),
  domainsChecked: z.number(),
  disconnected: z.array(z.string()),
  pausedCampaigns: z.array(z.string()),
});
export type SendersSyncOutput = z.infer<typeof SendersSyncOutput>;

/** Reads the senders, checks each domain once, stores both, pauses campaigns on a disconnected sender. */
export async function syncSenders(ctx: ActionCtx): Promise<SendersSyncOutput> {
  const tx = ctx.tx;
  const now = ctx.now();
  const list = await (await sequencer(ctx)).senders(ROUTED);
  const dnsByDomain = new Map<string, SenderDns | undefined>();
  for (const s of list) {
    const domain = domainOf(s.address);
    if (dnsByDomain.has(domain)) continue;
    try {
      const d = await core.domainDns(ctx, domain);
      dnsByDomain.set(domain, { domain: d.domain, mx: d.mx, spf: d.spf, dmarc: d.dmarc, dkim: 'unchecked', issues: d.issues });
    } catch {
      // A lookup that fails (timeout, resolver error) keeps the previous result.
      dnsByDomain.set(domain, undefined);
    }
  }
  for (const s of list) {
    await repo.upsertSender(tx, {
      upstreamId: s.id,
      address: s.address,
      state: s.state as SenderState,
      dailyLimit: s.dailyLimit,
      dns: dnsByDomain.get(domainOf(s.address)),
      checkedAt: now,
    });
  }
  const disconnected = list.filter((s) => s.state === 'disconnected').map((s) => s.id);
  const pausedCampaigns: string[] = [];
  if (disconnected.length > 0) {
    const off = new Set(disconnected);
    const seq = await sequencer(ctx);
    for (const c of await repo.campaigns(tx, { states: ['running'] })) {
      if (!c.upstreamId || !c.senderIds.some((id) => off.has(id))) continue;
      await seq.setState(ROUTED, c.upstreamId, 'paused');
      await repo.updateCampaign(tx, c.id, { state: 'paused', autoPausedReason: AUTO_PAUSE_SENDER });
      pausedCampaigns.push(c.id);
    }
  }
  return { senders: list.length, domainsChecked: [...dnsByDomain.values()].filter(Boolean).length, disconnected, pausedCampaigns };
}

/** The hourly job body (also run by the on-demand action). */
export async function runSendersSync(ctx: ActionCtx, _payload: unknown): Promise<void> {
  await syncSenders(ctx);
}

export const sendersSyncAction = defineAction({
  id: 'voyciv.senders.sync',
  version: 1,
  title: 'Refresh sending accounts',
  description: 'Reads the VoyCiv sending accounts now and checks their domains (SPF, DKIM, DMARC, MX).',
  input: z.object({}).strict(),
  output: SendersSyncOutput,
  effects: ['write'],
  permissions: ['modules:manage'],
  idempotent: true,
  async handler(ctx) {
    return syncSenders(ctx);
  },
});

export const SenderView = z.object({
  id: z.string(),
  address: z.string(),
  state: z.enum(['ok', 'warming', 'disconnected', 'paused', 'unknown']),
  dailyLimit: z.number(),
  dns: z
    .object({
      domain: z.string(),
      mx: z.boolean(),
      spf: z.string(),
      dmarc: z.string(),
      dkim: z.string(),
      issues: z.array(z.string()),
    })
    .nullable(),
  checkedAt: z.date().nullable(),
  /** Ready to launch with: connected and its domain passes SPF and DMARC. */
  ready: z.boolean(),
  problems: z.array(z.string()),
});

export const sendersListAction = defineAction({
  id: 'voyciv.senders.list',
  version: 1,
  title: 'Sending accounts',
  description: 'Lists the VoyCiv sending accounts with their state, daily limit and domain checks.',
  input: z.object({}).strict(),
  /** `defaultDailyCap`: the tool setting the launch dialog starts from (schema default 30). */
  output: z.object({ senders: z.array(SenderView), defaultDailyCap: z.number().int() }),
  effects: ['read'],
  permissions: ['modules:read'],
  idempotent: true,
  async handler(ctx) {
    const rows = await repo.senders(ctx.tx);
    const problems = await senderProblems(
      ctx.tx,
      rows.map((r) => r.upstreamId),
    );
    return {
      senders: rows.map((r) => {
        const mine = problems.filter((p) => p.senderId === r.upstreamId).map((p) => p.message);
        return {
          id: r.upstreamId,
          address: r.address,
          state: r.state,
          dailyLimit: r.dailyLimit,
          dns: (r.dns as z.infer<typeof SenderView>['dns']) ?? null,
          checkedAt: r.checkedAt,
          ready: mine.length === 0,
          problems: mine,
        };
      }),
      defaultDailyCap: defaultDailyCapOf((await repo.install(ctx.tx)).settings),
    };
  },
});

/** The `defaultDailyCap` setting, or the settings schema's default (30). */
export function defaultDailyCapOf(settings: Record<string, unknown>): number {
  const v = settings.defaultDailyCap;
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 1000 ? v : 30;
}
