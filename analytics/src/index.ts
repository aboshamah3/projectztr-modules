// Analytics and attribution tool (`analytics`). Provides no capability. Reports are read-only
// queries over the core event log, run through the actions declared here and shown as panels
// (stats, funnel, and per-campaign / per-source tables). No table of its own. `analytics.summary`
// feeds the web app's Insights tab and the Focus strip on Today (core renders those; this tool
// declares no today.insights panels any more).
import { z } from 'zod';
import { defineAction, defineTool, type ActionCtx, type ToolDef } from '@ztr/sdk';
import { PROVIDER_ID, UMAMI_ID, createProvider, createUmamiProvider } from './provider.js';
import { STAGES, sqlRepo, type AnalyticsRepo, type FunnelCounts, type Window } from './repo.js';

export { PROVIDER_ID, UMAMI_ID, createProvider, createUmamiProvider, umamiBase } from './provider.js';
export { STAGES, STAGE_EVENTS, sqlRepo, type AnalyticsRepo, type FunnelCounts, type SummaryCounts } from './repo.js';

export const TOOL_ID = 'analytics';

const Days = z.number().int().min(1).max(366).default(30);
const Counts = z.object({ sourced: z.number().int(), contacted: z.number().int(), replied: z.number().int(), booked: z.number().int(), won: z.number().int() });

export const StatsInput = z.object({ days: Days }).strict();
export const StatsOutput = Counts.extend({
  windowDays: z.number().int(),
  replyRate: z.string(),
  bookRate: z.string(),
  winRate: z.string(),
});
export const FunnelInput = z.object({ days: Days, campaignId: z.uuid().optional() }).strict();
export const FunnelOutput = z.object({
  windowDays: z.number().int(),
  steps: z.array(z.object({ key: z.enum(STAGES), label: z.string(), count: z.number().int() })),
});
export const BreakdownInput = z.object({ days: Days, by: z.enum(['campaign', 'source']) }).strict();
export const BreakdownOutput = z.object({
  windowDays: z.number().int(),
  rows: z.array(Counts.extend({ group: z.string(), label: z.string(), note: z.string().nullable() })),
});
/** Under each campaign row: a person enrolled in two campaigns counts once in each. */
export const CAMPAIGN_NOTE = 'A person in two campaigns is counted in both';

export const SummaryInput = z.object({ from: z.iso.date(), to: z.iso.date() }).strict();
export const SummaryOutput = z.object({
  contacted: z.number().int(),
  replied: z.number().int(),
  booked: z.number().int(),
  won: z.number().int(),
  wonValue: z.array(z.object({ currency: z.string(), cents: z.number().int() })),
  counted: z.literal('people'),
});
/** `from` and `to` are whole UTC days, both included; `to` before `from` is an empty window. */
export const dayWindow = (from: string, to: string): Window => ({
  since: new Date(`${from}T00:00:00Z`),
  until: new Date(new Date(`${to}T00:00:00Z`).getTime() + 86_400_000),
});

const LABELS: Record<(typeof STAGES)[number], string> = { sourced: 'Sourced', contacted: 'Contacted', replied: 'Replied', booked: 'Booked', won: 'Won' };

/** `num / den` as a percentage with one decimal; an em dash when there is nobody to divide by. */
export const rate = (num: number, den: number): string => (den > 0 ? `${((num / den) * 100).toFixed(1)}%` : '—');

const windowOf = (ctx: ActionCtx, days: number): Window => {
  const until = ctx.now();
  return { since: new Date(until.getTime() - days * 86_400_000), until };
};
const stepsOf = (c: FunnelCounts) => STAGES.map((key) => ({ key, label: LABELS[key], count: c[key] }));

export interface AnalyticsOptions {
  repo?: AnalyticsRepo;
}

export function createTool(o: AnalyticsOptions = {}): ToolDef {
  const repo = o.repo ?? sqlRepo;

  const stats = defineAction({
    id: 'analytics.stats',
    version: 1,
    title: 'Outreach numbers',
    description:
      'Counts, in distinct people, how many were sourced in the last N days and how many of them were contacted, replied, booked a meeting and won, with the reply, booking and win rates. Read from the event log.',
    input: StatsInput,
    output: StatsOutput,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    async handler(ctx, input) {
      const c = await repo.funnel(ctx.tx, ctx.workspaceId, windowOf(ctx, input.days));
      return { ...c, windowDays: input.days, replyRate: rate(c.replied, c.contacted), bookRate: rate(c.booked, c.replied), winRate: rate(c.won, c.booked) };
    },
  });

  const funnel = defineAction({
    id: 'analytics.funnel',
    version: 1,
    title: 'Funnel',
    description:
      'The funnel sourced, contacted, replied, booked, won for the last N days (distinct people). Pass a campaign id to count only people enrolled in that campaign in the window.',
    input: FunnelInput,
    output: FunnelOutput,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    async handler(ctx, input) {
      const c = await repo.funnel(ctx.tx, ctx.workspaceId, windowOf(ctx, input.days), input.campaignId);
      return { windowDays: input.days, steps: stepsOf(c) };
    },
  });

  const breakdown = defineAction({
    id: 'analytics.breakdown',
    version: 1,
    title: 'Funnel by campaign or source',
    description:
      'The same funnel counts grouped by campaign (people enrolled in the window) or by source (where the person came from: the tool that sourced them, or csv, form, manual).',
    input: BreakdownInput,
    output: BreakdownOutput,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.breakdown(ctx.tx, ctx.workspaceId, windowOf(ctx, input.days), input.by);
      const note = input.by === 'campaign' ? CAMPAIGN_NOTE : null;
      return { windowDays: input.days, rows: rows.map((r) => ({ ...r, note })) };
    },
  });

  const summary = defineAction({
    id: 'analytics.summary',
    version: 1,
    title: 'Insights summary',
    description:
      'For a date range (from and to, whole UTC days, both included): how many distinct people were contacted, replied, booked a meeting and had a deal won in it, and the value of the deals won per currency. Counted in people, not messages; an empty range returns zeros.',
    input: SummaryInput,
    output: SummaryOutput,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    async handler(ctx, input) {
      const w = dayWindow(input.from, input.to);
      if (w.until <= w.since) return { contacted: 0, replied: 0, booked: 0, won: 0, wonValue: [], counted: 'people' as const };
      return { ...(await repo.summary(ctx.tx, ctx.workspaceId, w)), counted: 'people' as const };
    },
  });

  return defineTool({
    actions: [stats, funnel, breakdown, summary],
    providers: { [PROVIDER_ID]: createProvider(), [UMAMI_ID]: createUmamiProvider() },
  });
}

export default createTool();
