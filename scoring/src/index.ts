// Scoring tool (provides no capability; one `builtin` code provider, no key, no egress).
// Fit = deterministic rules (+ optional AI rubric through `runStructured`) judged against the offer;
// intent = decayed signals, scored separately. Scores are computed when a person is created,
// updated, sends a form or comes in by import, and when a `signal.recorded` event arrives (the hook `intent-signals` will feed).
import { z } from 'zod';
import { resolveModel } from '@ztr/ai';
import { ZtrError, defineAction, defineTool, type ActionCtx, type ToolDef } from '@ztr/sdk';
import { PROVIDER_ID, createProvider } from './provider.js';
import { runRubric, rubricHash, type ModelFor } from './rubric.js';
import { sqlRepo, type ScoringRepo } from './repo.js';
import { band, blendFit, estimateFit, fitRules, intentRules, splitList, type Component, type Facts, type FitSettings } from './rules.js';

export { PROVIDER_ID, createProvider } from './provider.js';
export { fitRules, intentRules, blendFit, band, tokens, splitList, estimateFit, neededFacts, candidateFacts } from './rules.js';
export { rubricHash, runRubric, RUBRIC_SYSTEM } from './rubric.js';
export type { ScoringRepo } from './repo.js';

export const TOOL_ID = 'scoring';
/** The tool's own event: score the next people without a score, after the place in `after` (null: from the start). */
export const UNSCORED_TOPIC = 'scoring.unscored';
/**
 * Most people one `scoring.unscored` scores. Core runs all events of the installation one after another, and a
 * person takes about 50 ms, so a large import goes in batches with other events in between. Each person also
 * leaves two events (`score.updated`, and core's `action.executed` for the read), and core takes 100 at a time.
 */
export const UNSCORED_BATCH = 50;
const UnscoredPayload = z.object({ after: z.object({ createdAt: z.iso.datetime(), id: z.uuid() }).nullable() });

const Band = z.enum(['hot', 'warm', 'cold']);
const ComponentOut = z.object({ group: z.enum(['fit', 'rubric', 'intent']), label: z.string(), points: z.number(), note: z.string() });

export const ScorePersonInput = z.object({ personId: z.uuid(), rubric: z.enum(['auto', 'off']).default('auto') });
export const ScorePersonOutput = z.object({
  personId: z.string(),
  fit: z.number().int(),
  rulesFit: z.number().int(),
  rubricScore: z.number().int().nullable(),
  rubric: z.enum(['used', 'cached', 'off', 'ai_not_configured', 'skipped_automatic']),
  intent: z.number().int(),
  band: Band,
  computedAt: z.date(),
});
export const GetInput = z.object({ personId: z.uuid() });
export const GetOutput = z.object({
  personId: z.string(),
  scored: z.boolean(),
  fit: z.number().int().nullable(),
  intent: z.number().int().nullable(),
  band: Band.nullable(),
  computedAt: z.date().nullable(),
});
export const BreakdownOutput = z.object({ rows: z.array(ComponentOut) });
export const ListInput = z.object({ personIds: z.array(z.uuid()).max(500) });
export const ListOutput = z.object({
  rows: z.array(z.object({ personId: z.string(), score: z.number().int(), intent: z.number().int(), band: Band })),
});
/** Most candidates one `estimate_fit` call takes (one results page of the Prospecting page). */
export const ESTIMATE_MAX = 200;
export const EstimateFitInput = z.object({
  candidates: z
    .array(
      z.object({
        resultId: z.string().min(1).max(200),
        facts: z.record(z.string(), z.union([z.string().max(1000), z.number(), z.null()])),
      }),
    )
    .min(1)
    .max(ESTIMATE_MAX),
});
export const EstimateFitOutput = z.object({
  estimates: z.array(z.object({ resultId: z.string(), fit: z.number().int().nullable(), missing: z.array(z.string()) })),
});
export const RecordSignalInput = z.object({
  personId: z.uuid(),
  kind: z.string().trim().min(1).max(60),
  weight: z.number().int().min(1).max(100).default(10),
  detail: z.record(z.string(), z.unknown()).optional(),
  observedAt: z.coerce.date().optional(),
});
export const RecordSignalOutput = z.object({ signalId: z.string(), intent: z.number().int() });
export const SettingsInput = z.object({
  targetTitles: z.string().max(500).optional(),
  excludeKeywords: z.string().max(500).optional(),
  targetCountries: z.string().max(200).optional(),
  aiRubric: z.boolean().optional(),
  intentHalfLifeDays: z.number().int().min(1).max(365).optional(),
});
export const SettingsOutput = SettingsInput.extend({ state: z.string() });

export interface ScoringOptions {
  repo?: ScoringRepo;
  /** How a stored AI config becomes a model (tests pass a mock). */
  modelFor?: ModelFor;
}

/** Facts the rules and the rubric see, from a `people.get` view. Never includes contact values. */
export function factsOf(p: {
  displayName?: string | null;
  country?: string | null;
  values?: Record<string, unknown>;
  contactPoints?: { kind: string; verificationState: string }[];
  organizations?: { name: string; domain: string | null; title: string | null; isPrimary: boolean }[];
}): Facts {
  const org = (p.organizations ?? []).find((o) => o.isPrimary) ?? p.organizations?.[0];
  const v = p.values ?? {};
  const s = (x: unknown) => (typeof x === 'string' && x.trim() !== '' ? x.trim().slice(0, 300) : null);
  return {
    displayName: s(p.displayName),
    country: s(p.country),
    title: s(org?.title) ?? s(v.title) ?? s(v.job_title),
    orgName: s(org?.name) ?? s(v.company),
    orgDomain: s(org?.domain),
    industry: s(v.industry),
    emailStates: (p.contactPoints ?? []).filter((c) => c.kind === 'email').map((c) => c.verificationState),
  };
}

const factMap = (f: Facts): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries({ title: f.title, company: f.orgName, domain: f.orgDomain, industry: f.industry, country: f.country })) if (v) out[k] = v;
  out.email = f.emailStates.includes('valid') ? 'verified' : f.emailStates.length > 0 ? 'unverified' : 'none';
  return out;
};

/** Breakdown marker of an automatic re-score that did not run the AI rubric. */
export const RUBRIC_SKIPPED_LABEL = 'AI rubric skipped in automatic re-score';
const RUBRIC_SKIPPED_NOTE = 'automatic re-scores (events, signals) never call the AI model; use Score a person to refresh the rubric';

export function createScoringTool(o: ScoringOptions = {}): ToolDef {
  const repo = o.repo ?? sqlRepo;
  const modelFor = o.modelFor ?? resolveModel;

  const fitSettings = (s: { targetTitles?: unknown; excludeKeywords?: unknown; targetCountries?: unknown }): FitSettings => ({
    targetTitles: splitList(s.targetTitles),
    excludeKeywords: splitList(s.excludeKeywords),
    targetCountries: splitList(s.targetCountries),
  });

  /**
   * `rubricMode`: `auto` (human-called `scoring.score_person`: may run the AI rubric), `off` (no
   * rubric), `event` (automatic re-score from an event subscriber or a signal: never calls the
   * model, because spend needs a human-approved action; reuses the stored rubric score, keeps a
   * stale one rather than wiping it, and records an "AI rubric skipped" marker in the breakdown).
   */
  async function scorePerson(ctx: ActionCtx, personId: string, rubricMode: 'auto' | 'off' | 'event') {
    const person = await ctx.run<unknown, Parameters<typeof factsOf>[0] & { id?: string }>('people.get', { personId });
    const facts = factsOf(person);
    const inst = await repo.install(ctx.tx);
    const offer = await repo.offer(ctx.tx);
    const fit = fitRules(facts, fitSettings(inst.settings), offer);
    const now = ctx.now();
    const intent = intentRules(await repo.signals(ctx.tx, personId), now, inst.settings.intentHalfLifeDays);

    // The rubric costs money: it is opt-in (`aiRubric`), skipped for excluded people, and re-run
    // only when the person's facts or the offer changed.
    const prev = await repo.get(ctx.tx, personId);
    const hash = rubricHash(factMap(facts), offer);
    let rubric: z.infer<typeof ScorePersonOutput>['rubric'] = 'off';
    let rubricScore: number | null = null;
    let rubricHashOut: string | null = null;
    const comps: Component[] = [...fit.components];
    const prevRubricComps = () => (prev?.breakdown ?? []).filter((c) => c.group === 'rubric' && c.label !== RUBRIC_SKIPPED_LABEL);
    if (rubricMode !== 'off' && inst.settings.aiRubric && !fit.excluded) {
      if (prev && prev.rubricScore !== null && prev.rubricHash === hash) {
        rubric = 'cached';
        rubricScore = prev.rubricScore;
        rubricHashOut = hash;
        comps.push(...prevRubricComps());
      } else if (rubricMode === 'event') {
        // No model call from an automatic re-score. An older rubric score stays (with its old
        // hash, so the next human-called score re-runs it); the marker says why it is not fresh.
        rubric = 'skipped_automatic';
        if (prev && prev.rubricScore !== null) {
          rubricScore = prev.rubricScore;
          rubricHashOut = prev.rubricHash;
          comps.push(...prevRubricComps());
        }
        comps.push({ group: 'rubric', label: RUBRIC_SKIPPED_LABEL, points: 0, note: RUBRIC_SKIPPED_NOTE });
      } else {
        const r = await runRubric(ctx, modelFor, factMap(facts), offer);
        if (r === null) rubric = 'ai_not_configured';
        else {
          rubric = 'used';
          rubricScore = r.score;
          rubricHashOut = hash;
          comps.push({ group: 'rubric', label: 'AI rubric', points: r.score, note: 'score out of 100 against your offer' });
          for (const reason of r.reasons) comps.push({ group: 'rubric', label: 'Rubric reason', points: 0, note: reason });
        }
      }
    }
    comps.push(...intent.components);
    const fitFinal = blendFit(fit.score, rubricScore, fit.excluded);
    await repo.upsert(ctx.tx, { personId, fit: fitFinal, rulesFit: fit.score, rubricScore, rubricHash: rubricHashOut, intent: intent.score, breakdown: comps }, now);
    await ctx.emit('score.updated', { personId, fit: fitFinal, intent: intent.score, score: fitFinal });
    return { personId, fit: fitFinal, rulesFit: fit.score, rubricScore, rubric, intent: intent.score, band: band(fitFinal, intent.score), computedAt: now };
  }

  const scoreAction = defineAction({
    id: 'scoring.score_person',
    version: 1,
    title: 'Score a person',
    description:
      'Recomputes the fit score (rules, plus the AI rubric when enabled in settings and the facts changed) and the intent score for one person, and stores the breakdown.',
    input: ScorePersonInput,
    output: ScorePersonOutput,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: true,
    handler: (ctx, input) => scorePerson(ctx, input.personId, input.rubric),
  });

  const estimateAction = defineAction({
    id: 'scoring.estimate_fit',
    version: 1,
    title: 'Estimate fit',
    description:
      'Estimates the fit of 1-200 prospects before they are saved (the results of a prospecting run): the same rules as the fit part of scoring.score_person for the same facts (title, company, domain, industry, country), with no AI rubric. fit is null, with the missing facts listed, when a fact the rules need is missing; never a guess. Stores nothing.',
    input: EstimateFitInput,
    output: EstimateFitOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const inst = await repo.install(ctx.tx);
      const settings = fitSettings(inst.settings);
      const offer = await repo.offer(ctx.tx);
      return { estimates: input.candidates.map((c) => ({ resultId: c.resultId, ...estimateFit(c.facts, settings, offer) })) };
    },
  });

  const getAction = defineAction({
    id: 'scoring.get',
    version: 1,
    title: 'Get a score',
    description: 'Returns the stored fit and intent scores of one person (`scored: false` before the first computation).',
    input: GetInput,
    output: GetOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const r = await repo.get(ctx.tx, input.personId);
      if (!r) return { personId: input.personId, scored: false, fit: null, intent: null, band: null, computedAt: null };
      return { personId: r.personId, scored: true, fit: r.fit, intent: r.intent, band: band(r.fit, r.intent), computedAt: r.computedAt };
    },
  });

  const breakdownAction = defineAction({
    id: 'scoring.breakdown',
    version: 1,
    title: 'Score breakdown',
    description: 'Lists what each rule, the AI rubric and each intent signal kind contributed to a person\'s score.',
    input: GetInput,
    output: BreakdownOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const r = await repo.get(ctx.tx, input.personId);
      return { rows: r?.breakdown ?? [] };
    },
  });

  const listAction = defineAction({
    id: 'scoring.list',
    version: 1,
    title: 'Scores for people',
    description: 'Returns `score` (fit) and `intent` for the given people.',
    input: ListInput,
    output: ListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.listForPeople(ctx.tx, input.personIds);
      return { rows: rows.map((r) => ({ personId: r.personId, score: r.fit, intent: r.intent, band: band(r.fit, r.intent) })) };
    },
  });

  async function recordSignal(ctx: ActionCtx, i: z.infer<typeof RecordSignalInput>) {
    const signalId = await repo.addSignal(ctx.tx, { personId: i.personId, kind: i.kind, weight: i.weight, detail: i.detail ?? null, observedAt: i.observedAt ?? ctx.now() });
    // Signals arrive from events (and the bookkeeping action): never the paid rubric, never wiped.
    const s = await scorePerson(ctx, i.personId, 'event');
    return { signalId, intent: s.intent };
  }

  const recordAction = defineAction({
    id: 'scoring.signals.record',
    version: 1,
    title: 'Record an intent signal',
    description: 'Adds one intent signal (a kind and a weight 1-100, decaying over time) for a person and recomputes the intent score.',
    input: RecordSignalInput,
    output: RecordSignalOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: false,
    handler: (ctx, input) => recordSignal(ctx, input),
  });

  const settingsAction = defineAction({
    id: 'scoring.settings.update',
    version: 1,
    title: 'Scoring settings',
    description: 'Saves the scoring settings (target titles, exclusions, target countries, AI rubric, intent half-life) through tools.configure.',
    input: SettingsInput,
    output: SettingsOutput,
    effects: ['admin'],
    permissions: ['modules:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const inst = await repo.install(ctx.tx);
      if (!inst.providerId) throw new ZtrError('invalid_input', 'choose a provider with tools.configure first');
      const settings = { ...inst.settings, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) };
      const view = await ctx.run<unknown, { state: string }>('tools.configure', { id: TOOL_ID, providerId: inst.providerId, settings });
      return { ...settings, state: view.state };
    },
  });

  /** A person that cannot be read (erased, merged away) is simply not scored. */
  async function safeScore(ctx: ActionCtx, personId: unknown): Promise<void> {
    if (typeof personId !== 'string') return;
    try {
      await scorePerson(ctx, personId, 'event');
    } catch (err) {
      if ((err as { code?: unknown }).code === 'not_found') return;
      throw err;
    }
  }

  return defineTool({
    actions: [scoreAction, estimateAction, getAction, breakdownAction, listAction, recordAction, settingsAction],
    subscribers: {
      'person.created': (ctx, e) => safeScore(ctx, (e.payload as { personId?: unknown } | null)?.personId),
      'person.updated': (ctx, e) => safeScore(ctx, (e.payload as { personId?: unknown } | null)?.personId),
      // A form and an import announce no `person.created`: score their people from what they do announce.
      'enquiry.received': (ctx, e) => safeScore(ctx, (e.payload as { personId?: unknown } | null)?.personId),
      // An import only announces the first batch: other tools listen to the same event in the same transaction.
      'import.completed': (ctx) => ctx.emit(UNSCORED_TOPIC, { after: null }),
      [UNSCORED_TOPIC]: async (ctx, e) => {
        const p = UnscoredPayload.safeParse(e.payload);
        if (!p.success) return;
        const batch = await repo.unscored(ctx.tx, p.data.after, UNSCORED_BATCH);
        for (const { id } of batch) await safeScore(ctx, id);
        // The next batch starts after the last person, so one who cannot be read is not asked for again.
        if (batch.length === UNSCORED_BATCH) await ctx.emit(UNSCORED_TOPIC, { after: batch[batch.length - 1] });
      },
      // The input hook for `intent-signals`: { personId, kind, weight?, detail?, observedAt? }.
      'signal.recorded': async (ctx, e) => {
        const p = RecordSignalInput.safeParse(e.payload);
        if (!p.success) return;
        try {
          await recordSignal(ctx, p.data);
        } catch (err) {
          if ((err as { code?: unknown }).code !== 'not_found') throw err;
        }
      },
    },
    providers: { [PROVIDER_ID]: createProvider() },
    async exportPerson(ctx, personId) {
      const r = await repo.get(ctx.tx, personId);
      return { score: r, signals: await repo.signals(ctx.tx, personId) };
    },
    async purgePerson(ctx, personId) {
      return (await repo.purgePerson(ctx.tx, personId)) as unknown as void;
    },
  });
}

export default createScoringTool();
