// Read sources of the VoyCiv panels and the settings action. The panels themselves are
// declared in tool.json `ui`; every action a panel calls is declared there too. Panel text
// says "VoyCiv" only.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, defineAction, type ActionCtx, type ActionDef } from '@ztr/sdk';
import { repo, type CampaignRow, type CampaignState, type ProspectRow, type ProspectState } from './repo.js';
import { sendersListAction } from './actions/senders.js';
import { removalAlerts } from './stops.js';

const TOOL_ID = 'voyciv';
/** A sync older than this, while a sequence is running, is shown in Today. */
export const SYNC_LATE_MS = 15 * 60_000;

const CAMPAIGN_STATES = ['draft', 'running', 'paused', 'stopped', 'failed'] as const;

const total = (counts: Partial<Record<ProspectState, number>>) => Object.values(counts).reduce((a, b) => a + (b ?? 0), 0);
const sum = (rows: CampaignRow[], k: 'sent' | 'opened' | 'clicked' | 'replied' | 'bounced' | 'unsubscribed') =>
  rows.reduce((a, c) => a + (c.stats[k] ?? 0), 0);
const iso = (d: Date | null) => (d ? d.toISOString() : null);
/** Bounced share of sent, in percent with one decimal; 0 before anything is sent. */
const bounceRate = (bounced: number, sent: number) => (sent > 0 ? Math.round((bounced / sent) * 1000) / 10 : 0);

/** Names of people, read in a savepoint so an unreadable person never breaks a panel. */
async function names(ctx: ActionCtx, personIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (personIds.length === 0) return out;
  try {
    await ctx.tx.transaction(async () => {
      const r = await ctx.tx.execute<{ id: string; display_name: string | null }>(
        sql`select id::text as id, display_name from public.person
             where id::text = any(array(select jsonb_array_elements_text(${JSON.stringify(personIds)}::jsonb)))`,
      );
      for (const row of r.rows) if (row.display_name) out.set(row.id, row.display_name);
    });
  } catch {
    // Names are a nicety; the rows still show.
  }
  return out;
}

const nextStepOf = (state: ProspectState, lastSent: number | undefined): string => {
  if (state !== 'active' && state !== 'handed_off' && state !== 'pending') return '–';
  return `Step ${(lastSent ?? -1) + 2}`;
};

/** Highest sent step index per enrolment, for the enrolments given. */
async function lastSentSteps(ctx: ActionCtx, enrolmentIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (enrolmentIds.length === 0) return out;
  const r = await ctx.tx.execute<{ enrolment_id: string; step: number }>(sql`
    select enrolment_id::text as enrolment_id, max(step_index)::int as step from tool_voyciv.voyciv_event
     where type = 'sent' and step_index is not null
       and enrolment_id::text = any(array(select jsonb_array_elements_text(${JSON.stringify(enrolmentIds)}::jsonb)))
     group by enrolment_id`);
  for (const x of r.rows) out.set(x.enrolment_id, x.step);
  return out;
}

const read = <I extends z.ZodType, O extends z.ZodType>(c: {
  id: string;
  title: string;
  description: string;
  permissions: string[];
  input: I;
  output: O;
  handler(ctx: ActionCtx, input: z.infer<I>): Promise<z.input<O>>;
}): ActionDef<z.infer<I>, z.input<O>> =>
  defineAction<z.infer<I>, z.input<O>>({
    id: c.id,
    version: 1,
    title: c.title,
    description: c.description,
    input: c.input as never,
    output: c.output as never,
    effects: ['read'],
    permissions: c.permissions,
    idempotent: true,
    handler: c.handler,
  });

// ---- Sequences page -----------------------------------------------------------------------------

export const campaignsListAction = read({
  id: 'voyciv.campaigns.list',
  title: 'Sequences',
  description: 'Lists VoyCiv sequences with state, people, sent, replied, bounce rate and last sync.',
  permissions: ['journeys:read'],
  input: z.object({ campaignId: z.uuid().optional(), states: z.array(z.enum(CAMPAIGN_STATES)).max(5).optional(), limit: z.number().int().min(1).max(500).optional() }).strict(),
  output: z.object({
    items: z.array(
      z.object({
        id: z.string(),
        campaignId: z.string(),
        name: z.string(),
        state: z.enum(CAMPAIGN_STATES),
        people: z.number(),
        sent: z.number(),
        replied: z.number(),
        bounceRate: z.number(),
        syncedAt: z.string().nullable(),
        pausedReason: z.string().nullable(),
      }),
    ),
  }),
  async handler(ctx, input) {
    const rows = await repo.campaigns(ctx.tx, { campaignId: input.campaignId, states: input.states as CampaignState[] | undefined, limit: input.limit });
    const items = [];
    for (const c of rows) {
      const sent = c.stats.sent ?? 0;
      items.push({
        id: c.id,
        campaignId: c.campaignId,
        name: c.name,
        state: c.state,
        people: total(await repo.prospectCounts(ctx.tx, c.id)),
        sent,
        replied: c.stats.replied ?? 0,
        bounceRate: bounceRate(c.stats.bounced ?? 0, sent),
        syncedAt: iso(c.syncedAt),
        pausedReason: c.autoPausedReason,
      });
    }
    return { items };
  },
});

// ---- Campaign tab --------------------------------------------------------------------------------

const CampaignInput = z.object({ campaignId: z.uuid() }).strict();

export const campaignsStatsAction = read({
  id: 'voyciv.campaigns.stats',
  title: 'Sequence results',
  description: "A campaign's VoyCiv results: sent, opened, replied, bounced, unsubscribed.",
  permissions: ['journeys:read'],
  input: CampaignInput,
  output: z.object({
    sequences: z.number(),
    sent: z.number().optional(),
    opened: z.number().optional(),
    replied: z.number().optional(),
    bounced: z.number().optional(),
    unsubscribed: z.number().optional(),
  }),
  async handler(ctx, input) {
    const rows = await repo.campaigns(ctx.tx, { campaignId: input.campaignId });
    // No sequence on this campaign: no counters, so the tab says there is nothing yet.
    if (rows.length === 0) return { sequences: 0 };
    return {
      sequences: rows.length,
      sent: sum(rows, 'sent'),
      opened: sum(rows, 'opened'),
      replied: sum(rows, 'replied'),
      bounced: sum(rows, 'bounced'),
      unsubscribed: sum(rows, 'unsubscribed'),
    };
  },
});

export const campaignsFunnelAction = read({
  id: 'voyciv.campaigns.funnel',
  title: 'Sequence funnel',
  description: "A campaign's VoyCiv sequence, step by step: people reached and replies per step.",
  permissions: ['journeys:read'],
  input: CampaignInput,
  output: z.object({ steps: z.array(z.object({ step: z.number(), label: z.string(), sent: z.number(), replied: z.number() })) }),
  async handler(ctx, input) {
    const r = await ctx.tx.execute<{ step: number; sent: number; replied: number }>(sql`
      select e.step_index as step,
             count(distinct e.enrolment_id) filter (where e.type = 'sent')::int as sent,
             count(distinct e.enrolment_id) filter (where e.type = 'replied')::int as replied
        from tool_voyciv.voyciv_event e
        join tool_voyciv.voyciv_campaign c on c.id = e.campaign_id
       where c.campaign_id = ${input.campaignId}::uuid and e.step_index is not null
       group by e.step_index
       order by e.step_index`);
    return { steps: r.rows.map((x) => ({ step: x.step, label: `Step ${x.step + 1}`, sent: x.sent, replied: x.replied })) };
  },
});

const PROSPECT_LABEL: Record<ProspectState, string> = {
  pending: 'Waiting',
  handed_off: 'Queued',
  excluded: 'Left out',
  rejected: 'Not sent',
  active: 'In sequence',
  finished: 'Finished',
  bounced: 'Bounced',
  unsubscribed: 'Unsubscribed',
  failed: 'Failed',
  removed: 'Stopped',
};

export const campaignsPeopleAction = read({
  id: 'voyciv.campaigns.people',
  title: 'People in a sequence',
  description: 'The people in a VoyCiv sequence with their state and next step.',
  permissions: ['people:read'],
  input: z.object({ coreCampaignId: z.uuid().optional(), campaignId: z.uuid().optional(), limit: z.number().int().min(1).max(500).optional() }).strict().refine((x) => Boolean(x.coreCampaignId) !== Boolean(x.campaignId), { message: 'give either coreCampaignId or campaignId' }),
  output: z.object({
    items: z.array(z.object({ personId: z.string(), enrolmentId: z.string().nullable(), person: z.string(), sequence: z.string(), state: z.string(), nextStep: z.string() })),
  }),
  async handler(ctx, input) {
    const campaigns = input.campaignId
      ? [await repo.campaign(ctx.tx, input.campaignId)].filter((c): c is CampaignRow => c !== null)
      : await repo.campaigns(ctx.tx, { campaignId: input.coreCampaignId });
    const limit = input.limit ?? 200;
    const prospects: (ProspectRow & { sequence: string })[] = [];
    for (const c of campaigns) {
      if (prospects.length >= limit) break;
      for (const p of await repo.prospects(ctx.tx, c.id, { limit: limit - prospects.length })) prospects.push({ ...p, sequence: c.name });
    }
    const [who, last] = await Promise.all([
      names(ctx, [...new Set(prospects.map((p) => p.personId))]),
      lastSentSteps(ctx, prospects.flatMap((p) => (p.enrolmentId ? [p.enrolmentId] : []))),
    ]);
    return {
      items: prospects.map((p) => ({
        personId: p.personId,
        enrolmentId: p.enrolmentId,
        person: who.get(p.personId) ?? 'Unnamed person',
        sequence: p.sequence,
        state: PROSPECT_LABEL[p.state] ?? p.state,
        nextStep: nextStepOf(p.state, p.enrolmentId ? last.get(p.enrolmentId) : undefined),
      })),
    };
  },
});

// ---- Person tabs --------------------------------------------------------------------------------

const EVENT_TITLE: Record<string, string> = {
  sent: 'Sent',
  opened: 'Opened',
  clicked: 'Clicked a link',
  replied: 'Replied',
  bounced: 'Bounced',
  unsubscribed: 'Unsubscribed',
  failed: 'Could not send',
};

export const prospectTimelineAction = read({
  id: 'voyciv.prospects.timeline',
  title: 'Sequence timeline',
  description: "A person's VoyCiv sequence events, newest first, with where they stand now.",
  permissions: ['people:read'],
  input: z.object({ personId: z.uuid() }).strict(),
  output: z.object({
    state: z.string(),
    message: z.string(),
    items: z.array(z.object({ at: z.string(), title: z.string(), body: z.string() })),
  }),
  async handler(ctx, input) {
    const prospects = await repo.prospectsForPerson(ctx.tx, input.personId);
    if (prospects.length === 0) return { state: '', message: '', items: [] };
    const campaigns = new Map<string, CampaignRow | null>();
    for (const p of prospects) if (!campaigns.has(p.campaignId)) campaigns.set(p.campaignId, await repo.campaign(ctx.tx, p.campaignId));
    const enrolments = prospects.flatMap((p) => (p.enrolmentId ? [p.enrolmentId] : []));
    const events = await repo.eventsForEnrolments(ctx.tx, enrolments);
    const byEnrolment = new Map(prospects.filter((p) => p.enrolmentId).map((p) => [p.enrolmentId!, p]));
    const items = events.map((e) => {
      const p = e.enrolmentId ? byEnrolment.get(e.enrolmentId) : undefined;
      const c = p ? campaigns.get(p.campaignId) : null;
      return {
        at: e.at.toISOString(),
        title: `${EVENT_TITLE[e.type] ?? e.type}${e.stepIndex !== null ? ` (step ${e.stepIndex + 1})` : ''}`,
        body: c?.name ?? '',
      };
    });
    // The state shown is the person's most recent sequence row.
    const current = prospects[prospects.length - 1]!;
    const last = current.enrolmentId ? (await lastSentSteps(ctx, [current.enrolmentId])).get(current.enrolmentId) : undefined;
    const next = nextStepOf(current.state, last);
    const label = PROSPECT_LABEL[current.state] ?? current.state;
    return {
      state: current.state === 'active' ? 'active' : current.state === 'bounced' || current.state === 'failed' ? 'warning' : 'info',
      message: `${label}${next !== '–' ? `, next: ${next.toLowerCase()}` : ''} (${campaigns.get(current.campaignId)?.name ?? 'VoyCiv sequence'})`,
      items,
    };
  },
});

// ---- Today and setup ----------------------------------------------------------------------------

export const todayStatusAction = read({
  id: 'voyciv.today.status',
  title: 'VoyCiv alerts',
  description: 'Disconnected senders, failing removals, auto-paused sequences and a late sync.',
  permissions: ['journeys:read'],
  input: z.object({}).strict(),
  output: z.object({ state: z.string(), message: z.string(), alerts: z.array(z.object({ kind: z.string(), title: z.string(), retry: z.unknown().optional() })) }),
  async handler(ctx) {
    const alerts: { kind: string; title: string; retry?: unknown }[] = [];
    const senders = await repo.senders(ctx.tx);
    const off = senders.filter((s) => s.state === 'disconnected');
    if (off.length > 0) alerts.push({ kind: 'sender_disconnected', title: `${off.length === 1 ? `Sending account ${off[0]!.address} is` : `${off.length} sending accounts are`} disconnected` });
    for (const a of await removalAlerts(ctx)) alerts.push({ kind: a.kind, title: a.title, retry: a.retry });
    const campaigns = await repo.campaigns(ctx.tx, { limit: 500 });
    for (const c of campaigns.filter((x) => x.state === 'paused' && x.autoPausedReason)) {
      alerts.push({ kind: 'auto_paused', title: `VoyCiv paused "${c.name}" on its own (${c.autoPausedReason!.replaceAll('_', ' ')})` });
    }
    if (campaigns.some((c) => c.state === 'running')) {
      const { updatedAt } = await repo.cursor(ctx.tx);
      const behind = updatedAt === null ? null : ctx.now().getTime() - updatedAt.getTime();
      if (behind === null || behind > SYNC_LATE_MS) {
        alerts.push({ kind: 'sync_late', title: behind === null ? 'VoyCiv has not reported back yet' : `VoyCiv results are ${Math.round(behind / 60_000)} minutes behind` });
      }
    }
    if (alerts.length === 0) return { state: 'ok', message: 'VoyCiv is running normally', alerts };
    return {
      state: 'warning',
      message: alerts.length === 1 ? alerts[0]!.title : `${alerts[0]!.title}, and ${alerts.length - 1} more`,
      alerts,
    };
  },
});

export const setupStatusAction = read({
  id: 'voyciv.setup.status',
  title: 'VoyCiv status',
  description: 'Whether the VoyCiv key works, how many senders are ready and when the last sync ran.',
  permissions: ['modules:read'],
  input: z.object({}).strict(),
  output: z.object({
    state: z.string(),
    message: z.string(),
    keyValid: z.boolean(),
    sendersReady: z.number(),
    sendersTotal: z.number(),
    lastSync: z.string().nullable(),
  }),
  async handler(ctx) {
    const inst = await repo.install(ctx.tx);
    const keyValid = inst.state === 'active';
    let ready = 0;
    let all = 0;
    if (keyValid) {
      const { senders } = await sendersListAction.handler(ctx, {});
      all = senders.length;
      ready = senders.filter((s) => s.ready).length;
    }
    const { updatedAt } = await repo.cursor(ctx.tx);
    const lastSync = iso(updatedAt);
    const synced = updatedAt ? `last sync ${Math.max(0, Math.round((ctx.now().getTime() - updatedAt.getTime()) / 60_000))} min ago` : 'no sync yet';
    return {
      state: !keyValid ? 'needs_key' : all > 0 && ready === 0 ? 'warning' : 'ok',
      message: keyValid ? `Key works, ${ready} of ${all} sending accounts ready, ${synced}` : 'Add your VoyCiv key to start sending',
      keyValid,
      sendersReady: ready,
      sendersTotal: all,
      lastSync,
    };
  },
});

// ---- Settings -----------------------------------------------------------------------------------

export const SettingsInput = z
  .object({
    defaultDailyCap: z.number().int().min(1).max(1000).optional(),
    apiUrl: z.string().regex(/^https:\/\/[^/?#]+(\/[^?#]*)?$/).optional(),
  })
  .strict();
export const SettingsOutput = SettingsInput.extend({ state: z.string() });

export const settingsUpdateAction = defineAction({
  id: 'voyciv.settings.update',
  version: 1,
  title: 'VoyCiv settings',
  description: 'Saves the VoyCiv tool settings (daily limit per sending account, API address) through tools.configure. The sending hours are in tools.sending_rules.update.',
  input: SettingsInput,
  output: SettingsOutput,
  effects: ['admin'],
  permissions: ['modules:manage'],
  idempotent: true,
  async handler(ctx, input) {
    const inst = await repo.install(ctx.tx);
    if (!inst.providerId) throw new ZtrError('invalid_input', 'choose a provider with tools.configure first');
    const { sendingWindowStart: _start, sendingWindowEnd: _end, ...kept } = inst.settings;
    const settings = { ...kept, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) };
    // Stored until 1.4.6, now core's sending rule. `tools.configure` keeps what a save leaves out; null takes it out.
    const gone = Object.fromEntries(['sendingWindowStart', 'sendingWindowEnd'].filter((k) => k in inst.settings).map((k) => [k, null]));
    const view = await ctx.run<unknown, { state: string }>('tools.configure', { id: TOOL_ID, providerId: inst.providerId, settings: { ...settings, ...gone } });
    return { ...settings, state: view.state };
  },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const panelActions: ActionDef<any, any>[] = [
  campaignsListAction,
  campaignsStatsAction,
  campaignsFunnelAction,
  campaignsPeopleAction,
  prospectTimelineAction,
  todayStatusAction,
  setupStatusAction,
  settingsUpdateAction,
];
