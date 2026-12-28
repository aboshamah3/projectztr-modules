// Offer and audience builder tool (`offer-audience-builder`): the versioned offer brief every draft
// is grounded in. The interview runs through core (`offer.interview.next`, the workspace's AI key);
// a finished interview or a saved form appends the next brief version and writes the offer part as the
// `final` core offer drafts are grounded in. Core drafts cite `offer:<id>`; on `ai.draft.created` this
// tool records which brief version that offer was, so "drafted from brief v3" stays answerable
// after the brief changes.
import { z } from 'zod';
import { ZtrError, defineAction, defineTool, type ActionCtx, type ToolDef } from '@ztr/sdk';
import { PROVIDER_ID, createProvider } from './provider.js';
import { sqlRepo, type BriefRepo, type BriefRow } from './repo.js';
import { BriefFields, BriefInput, citation, fieldsFromInput, offerSummary, toList } from './common.js';

export { PROVIDER_ID, createProvider } from './provider.js';
export { BriefFields, BriefInput, citation, toList, fieldsFromInput, offerSummary } from './common.js';
export type { BriefRepo, BriefRow } from './repo.js';

export const TOOL_ID = 'offer-audience-builder';

const text = (l: string[]) => l.join('\n');

const BriefView = z.object({
  id: z.string(),
  version: z.number().int(),
  citation: z.string(),
  offerId: z.string().nullable(),
  source: z.enum(['interview', 'form']),
  createdAt: z.date(),
  fields: BriefFields,
});

/** Flat keys for the detail panel (lists as lines) plus the structured brief other tools read. */
export const BriefGetOutput = z.object({
  exists: z.boolean(),
  version: z.number().int().nullable(),
  citation: z.string().nullable(),
  source: z.string().nullable(),
  createdAt: z.date().nullable(),
  whoWeHelp: z.string(),
  problem: z.string(),
  outcome: z.string(),
  proofText: z.string(),
  offer: z.string(),
  callToAction: z.string(),
  tone: z.string(),
  exclusionsText: z.string(),
  rolesText: z.string(),
  industriesText: z.string(),
  companySize: z.string(),
  countriesText: z.string(),
  brief: BriefView.nullable(),
});

export const BriefSaveOutput = z.object({ version: z.number().int(), citation: z.string(), briefId: z.string(), offerId: z.string() });
export const InterviewInput = z.object({ answer: z.string().trim().max(5000).optional() });
export const InterviewOutput = z.object({
  done: z.boolean(),
  question: z.string().nullable(),
  version: z.number().int().nullable(),
  citation: z.string().nullable(),
});
export const VersionsInput = z.object({ limit: z.number().int().min(1).max(200).default(50) });
export const VersionsOutput = z.object({
  versions: z.array(z.object({ version: z.number().int(), citation: z.string(), source: z.string(), whoWeHelp: z.string(), createdAt: z.date() })),
});
export const GroundingInput = z.object({ limit: z.number().int().min(1).max(200).default(50) });
export const GroundingOutput = z.object({
  drafts: z.array(z.object({ dispatchId: z.string(), briefVersion: z.number().int(), citation: z.string(), createdAt: z.date() })),
});

const toView = (b: BriefRow) => ({
  id: b.id,
  version: b.version,
  citation: citation(b.version),
  offerId: b.offerId,
  source: b.source,
  createdAt: b.createdAt,
  fields: b.fields,
});

function flat(b: BriefRow | null): z.infer<typeof BriefGetOutput> {
  const f = b?.fields;
  return {
    exists: b !== null,
    version: b?.version ?? null,
    citation: b ? citation(b.version) : null,
    source: b?.source ?? null,
    createdAt: b?.createdAt ?? null,
    whoWeHelp: f?.whoWeHelp ?? '',
    problem: f?.problem ?? '',
    outcome: f?.outcome ?? '',
    proofText: text(f?.proof ?? []),
    offer: f?.offer ?? '',
    callToAction: f?.callToAction ?? '',
    tone: f?.tone ?? '',
    exclusionsText: text(f?.exclusions ?? []),
    rolesText: text(f?.roles ?? []),
    industriesText: text(f?.industries ?? []),
    companySize: f?.companySize ?? '',
    countriesText: text(f?.countries ?? []),
    brief: b ? toView(b) : null,
  };
}

export interface OfferAudienceBuilderOptions {
  repo?: BriefRepo;
}

export function createTool(o: OfferAudienceBuilderOptions = {}): ToolDef {
  const repo = o.repo ?? sqlRepo;

  async function publish(ctx: ActionCtx, b: BriefRow) {
    await ctx.emit('offer_brief.saved', { briefId: b.id, version: b.version, citation: citation(b.version), source: b.source });
  }

  const briefGet = defineAction({
    id: 'offer_audience_builder.brief.get',
    version: 1,
    title: 'Offer brief',
    description:
      'The current offer brief (who you help, problem, outcome, proof, offer, call to action, tone, exclusions and the audience) with its version and the citation drafts carry, e.g. "brief:v3".',
    input: z.object({}).strict(),
    output: BriefGetOutput,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    async handler(ctx) {
      return flat(await repo.latest(ctx.tx));
    },
  });

  const briefSave = defineAction({
    id: 'offer_audience_builder.brief.save',
    version: 1,
    title: 'Save the offer brief',
    description:
      'Saves the brief as the next version (earlier versions are kept) and makes its offer part the one new drafts are grounded in. Lists accept lines or comma-separated text.',
    input: BriefInput,
    output: BriefSaveOutput,
    effects: ['write'],
    permissions: ['journeys:write'],
    idempotent: false,
    async handler(ctx, input) {
      const fields = fieldsFromInput(input);
      const offerId = await repo.insertOffer(ctx.tx, offerSummary(fields));
      const b = await repo.insertBrief(ctx.tx, { offerId, source: 'form', fields });
      await publish(ctx, b);
      return { version: b.version, citation: citation(b.version), briefId: b.id, offerId };
    },
  });

  const interviewNext = defineAction({
    id: 'offer_audience_builder.interview.next',
    version: 1,
    title: 'Offer interview: next question',
    description:
      'Runs the offer interview one turn at a time through core (your AI key; at most 8 questions). Call without an answer to get the current question, then with { answer }. A finished interview saves the next brief version and keeps the audience fields of the previous one.',
    input: InterviewInput,
    output: InterviewOutput,
    effects: ['write', 'spend'],
    permissions: ['journeys:write'],
    idempotent: false,
    async handler(ctx, input) {
      const step = await ctx.run<{ answer?: string }, { question?: string; done: boolean; offer?: unknown }>(
        'offer.interview.next',
        input.answer ? { answer: input.answer } : {},
      );
      if (!step.done) return { done: false, question: step.question ?? null, version: null, citation: null };
      const prev = await repo.latest(ctx.tx);
      const parsed = BriefFields.pick({
        whoWeHelp: true, problem: true, outcome: true, proof: true, offer: true, callToAction: true, tone: true, exclusions: true,
      }).safeParse(step.offer);
      if (!parsed.success) throw new ZtrError('unavailable', 'the interview returned an unusable summary');
      const fields = BriefFields.parse({
        ...parsed.data,
        roles: prev?.fields.roles ?? [],
        industries: prev?.fields.industries ?? [],
        companySize: prev?.fields.companySize ?? '',
        countries: prev?.fields.countries ?? [],
      });
      const offerId = await repo.latestFinalOfferId(ctx.tx);
      const b = await repo.insertBrief(ctx.tx, { offerId, source: 'interview', fields });
      await publish(ctx, b);
      return { done: true, question: null, version: b.version, citation: citation(b.version) };
    },
  });

  const versions = defineAction({
    id: 'offer_audience_builder.brief.versions',
    version: 1,
    title: 'Brief versions',
    description: 'Every saved version of the offer brief, newest first.',
    input: VersionsInput,
    output: VersionsOutput,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.versions(ctx.tx, input.limit);
      return {
        versions: rows.map((b) => ({
          version: b.version,
          citation: citation(b.version),
          source: b.source,
          whoWeHelp: b.fields.whoWeHelp,
          createdAt: b.createdAt,
        })),
      };
    },
  });

  const groundingList = defineAction({
    id: 'offer_audience_builder.grounding.list',
    version: 1,
    title: 'Drafts and their brief version',
    description: 'The AI drafts written from the brief, newest first, with the brief version each was grounded in.',
    input: GroundingInput,
    output: GroundingOutput,
    effects: ['read'],
    permissions: ['journeys:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.groundings(ctx.tx, input.limit);
      return { drafts: rows.map((g) => ({ dispatchId: g.dispatchId, briefVersion: g.briefVersion, citation: citation(g.briefVersion), createdAt: g.createdAt })) };
    },
  });

  /** A finished draft cites `offer:<id>`; the brief version that offer belongs to is recorded against the draft. */
  async function onDraftCreated(ctx: ActionCtx, event: { payload: unknown }): Promise<void> {
    const p = event.payload as { dispatchId?: unknown; groundedIn?: unknown } | null;
    if (typeof p?.dispatchId !== 'string' || !Array.isArray(p.groundedIn)) return;
    const ref = p.groundedIn.find((g): g is string => typeof g === 'string' && g.startsWith('offer:'));
    if (!ref) return;
    const b = await repo.byOfferId(ctx.tx, ref.slice('offer:'.length));
    if (!b) return;
    await repo.recordGrounding(ctx.tx, { dispatchId: p.dispatchId, briefId: b.id, briefVersion: b.version });
  }

  return defineTool({
    actions: [briefGet, briefSave, interviewNext, versions, groundingList],
    subscribers: { 'ai.draft.created': onDraftCreated },
    providers: { [PROVIDER_ID]: createProvider() },
  });
}

export default createTool();
