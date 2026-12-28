// LinkedIn sourcing tool (`linkedin-sourcing`, connector, provides `people.search@1` and
// `post.engagers@1`). Providers: `apify` (recommended; profile search and the post-engagers
// presets), `bright-data` (profile search only) and `harvestapi` (post engagers only, HarvestAPI's
// direct API). Logged-out (public) data only: no cookie, session or login credential exists
// anywhere in the settings or the provider inputs.
//
// Two parts:
// - Profile search: another source for the people search of `b2b-databases`;
//   `linkedin_sourcing.source.describe` returns the data a source entry needs.
// - "People who engaged with a post" (prospecting source `post-engagers`, mode search, people):
//   post URLs and comments / reactions / both, a maximum count and a cost cap. `engagers.estimate`
//   prices the search before anything runs; `engagers.search` starts it (spend, through the
//   approval gate like every paid action); `engagers.refresh` pages the people into
//   `tool_linkedin_sourcing.engager` and stops a search that passes its cost cap;
//   `engagers.save` saves chosen people to Contacts through `people.create` with the comment or
//   reaction (core dedupes on the LinkedIn profile URL, so a second save adds nobody).
// With no key for the recommended provider the core marks the tool `needs_key` and its actions
// return that error naming the provider and its signup URL; nothing falls back to a paid alternative.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ProspectRowSchema,
  SaveOutcomeSchema,
  ZtrError,
  defineAction,
  defineTool,
  servedProvider,
  type ActionCtx,
  type CostEstimate,
  type EstimateCtx,
  type PeopleSearchItem,
  type ProspectRow,
  type ProviderImpl,
  type SaveOutcome,
  type ToolDef,
} from '@ztr/sdk';
import { MAX_COST_USD, parseSettings } from './common.js';
import { APIFY_ID, ENGAGERS_CAPABILITY, createApifyProvider, jobCapUsd, type PostEngagers } from './providers/apify.js';
import { BRIGHT_DATA_ID, createBrightDataProvider } from './providers/bright-data.js';
import { DEFAULT_ENGAGERS_LIMIT, MAX_ENGAGERS_LIMIT, MAX_POSTS, cleanPostUrls, perPostMax, restorePostUrl } from './providers/apify-engagers.js';
import { HARVESTAPI_ID, HARVESTAPI_PRICE, checkHarvestApi, createHarvestApiEngagers, harvestApiProbe } from './providers/harvestapi-engagers.js';
import { erasePersonRows, exportPersonRows, sqlRepo, type EngagerJob, type EngagerRow, type EngagerRunRow, type EngagersRepo, type RunStatus } from './repo.js';

export const TOOL_ID = 'linkedin-sourcing';
export const RECOMMENDED_PROVIDER = APIFY_ID;
export const PROVIDER_IDS = [APIFY_ID, BRIGHT_DATA_ID, HARVESTAPI_ID] as const;
/** Providers of the profile search (`people.search@1`), the choice of the settings form. */
export const SEARCH_PROVIDER_IDS = [APIFY_ID, BRIGHT_DATA_ID] as const;
/** Providers of the post-engagers source (`post.engagers@1`). */
export const ENGAGERS_PROVIDER_IDS = [APIFY_ID, HARVESTAPI_ID] as const;
export { APIFY_ID, BRIGHT_DATA_ID, HARVESTAPI_ID, HARVESTAPI_PRICE, ENGAGERS_CAPABILITY };
/** What each provider is paid with (`pricing.billing` in `tool.json`): money at all three. */
export const BILLING = { [APIFY_ID]: 'money', [BRIGHT_DATA_ID]: 'money', [HARVESTAPI_ID]: 'money' } as const;
/** The prospecting source of post engagers (`prospecting.sources[].id`). */
export const SOURCE_ID = 'post-engagers';
export type { EngagersRepo } from './repo.js';

/** HarvestAPI's direct API as a provider: post engagers only (no profile search). */
export function createHarvestApiProvider(o: { baseUrl?: string } = {}): ProviderImpl {
  const engagers = createHarvestApiEngagers(o.baseUrl !== undefined ? { baseUrl: o.baseUrl } : {});
  return {
    check: (ctx) => checkHarvestApi(ctx, o.baseUrl !== undefined ? { baseUrl: o.baseUrl } : {}),
    probe: harvestApiProbe(o.baseUrl !== undefined ? { baseUrl: o.baseUrl } : {}),
    capabilities: { ...({ [ENGAGERS_CAPABILITY]: engagers.capability } as object) },
  };
}

export function createProviders(): Record<string, ProviderImpl> {
  return { [APIFY_ID]: createApifyProvider(), [BRIGHT_DATA_ID]: createBrightDataProvider(), [HARVESTAPI_ID]: createHarvestApiProvider() };
}

// ---- profile search (unchanged) -----------------------------------------------------------------

export const SourceOutput = z.object({
  id: z.literal('linkedin'),
  label: z.string(),
  capability: z.literal('people.search@1'),
  rights: z.literal('provider_licensed'),
  loggedOutOnly: z.literal(true),
  provider: z.string(),
  maxRecordsPerRun: z.number().int(),
});

/** The source entry b2b-databases' search page can list. Read only. */
export const sourceDescribe = defineAction({
  id: 'linkedin_sourcing.source.describe',
  version: 1,
  title: 'LinkedIn source',
  description: 'Describes this tool as a people-search source: logged-out LinkedIn profile data, rights provider_licensed.',
  input: z.object({}).strict(),
  output: SourceOutput,
  effects: ['read'],
  permissions: ['modules:read'],
  idempotent: true,
  async handler(ctx) {
    // Raises `needs_key` (naming the provider and its signup URL) while the tool has no key.
    await ctx.capability('people.search@1');
    return {
      id: 'linkedin' as const,
      label: 'LinkedIn (public profiles)',
      capability: 'people.search@1' as const,
      rights: 'provider_licensed' as const,
      loggedOutOnly: true as const,
      provider: RECOMMENDED_PROVIDER,
      maxRecordsPerRun: parseSettings(undefined).maxRecordsPerRun,
    };
  },
});

export const SettingsInput = z
  .object({
    providerId: z.enum(SEARCH_PROVIDER_IDS),
    maxRecordsPerRun: z.number().int().min(1).max(1000).optional(),
    apifyActorId: z.string().trim().min(3).max(200).optional(),
    brightDataDatasetId: z.string().trim().min(3).max(80).optional(),
    maxCostUsdPerRun: z.number().min(0.01).max(MAX_COST_USD).optional(),
  })
  .strict();
export const SettingsOutput = z.object({
  providerId: z.string(),
  maxRecordsPerRun: z.number().int(),
  apifyActorId: z.string(),
  brightDataDatasetId: z.string().nullable(),
  maxCostUsdPerRun: z.number(),
  state: z.string(),
});

export const settingsUpdate = defineAction({
  id: 'linkedin_sourcing.settings.update',
  version: 1,
  title: 'LinkedIn sourcing settings',
  description:
    'Saves the tool settings (most profiles per search, Apify Actor id, Bright Data dataset id, the cost limit of one post-engagers search) through tools.configure. There is no field for a cookie or session: this tool never logs in.',
  input: SettingsInput,
  output: SettingsOutput,
  effects: ['admin'],
  permissions: ['modules:manage'],
  idempotent: true,
  async handler(ctx, input) {
    const { providerId, ...rest } = input;
    const s = parseSettings(rest);
    const settings = {
      maxRecordsPerRun: s.maxRecordsPerRun,
      apifyActorId: s.apifyActorId,
      ...(s.brightDataDatasetId ? { brightDataDatasetId: s.brightDataDatasetId } : {}),
      maxCostUsdPerRun: s.maxCostUsdPerRun,
    };
    const v = await ctx.run<unknown, { state: string }>('tools.configure', { id: TOOL_ID, providerId, settings });
    return { providerId, ...s, state: v.state };
  },
});

// ---- post engagers ------------------------------------------------------------------------------

/** Apify pay-per-event prices of the two presets (FREE/BRONZE/SILVER tier, read 2026-12-25). */
export const APIFY_PRICE = { perEngagementUsd: 0.002, perProfileDetailsUsd: 0.002, perEmptyPostUsd: 0.001 } as const;
/** The fewest people a HarvestAPI page is counted with for the maximum: a page can hold fewer than the 50 the vendor names. */
const HARVESTAPI_SMALL_PAGE = 10;

export const EngagersFilters = z.object({
  /** LinkedIn post URLs (linkedin.com/posts/… or linkedin.com/feed/update/urn:li:activity:…). */
  postUrls: z.array(z.string().trim().min(1).max(2000)).min(1).max(MAX_POSTS),
  /** Who to collect: people who commented, people who reacted, or both. */
  kind: z.enum(['comments', 'reactions', 'both']).default('both'),
  /** The most people per kind across all posts. */
  limit: z.number().int().min(1).max(MAX_ENGAGERS_LIMIT).default(DEFAULT_ENGAGERS_LIMIT),
  /** Visit each person's profile for the standard profile link and current company (Apify only, extra cost). */
  profileDetails: z.boolean().default(false),
  /** The most this search may cost, in USD; default the tool's `maxCostUsdPerRun` setting. */
  maxCostUsd: z.number().min(0.01).max(MAX_COST_USD).optional(),
  /** Use only this connected provider; default: the tool's connections in order. */
  providerId: z.enum(ENGAGERS_PROVIDER_IDS).optional(),
});
export type EngagersFilters = z.infer<typeof EngagersFilters>;

export const EstimateOutput = z.object({
  /** The most people the search returns (not exact: posts can have fewer). */
  count: z.number().int(),
  exact: z.literal(false),
  /** Pricing a search is free: nothing runs. */
  countCostMicros: z.literal(0),
  /** The most the search may cost (the estimate, never above the cost cap). */
  fetchMaxMicros: z.number().int(),
  willFetch: z.number().int(),
  /** The estimated cost before the cap, in micro-USD; null when the price is not known. */
  estimateMicros: z.number().int().nullable(),
  capMicros: z.number().int(),
  provider: z.string(),
  basis: z.string(),
});
export type EngagersEstimate = z.infer<typeof EstimateOutput>;

const RunStatusEnum = z.enum(['running', 'succeeded', 'failed', 'timed_out', 'cancelled', 'stopped_cost_cap']);
export const RunView = z.object({
  id: z.string(),
  runId: z.string(),
  title: z.string(),
  state: z.enum(['queued', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled']),
  found: z.number().int(),
  status: RunStatusEnum,
  kind: z.enum(['comments', 'reactions', 'both']),
  postUrls: z.array(z.string()),
  maxItems: z.number().int(),
  provider: z.string().nullable(),
  costUsd: z.number(),
  capUsd: z.number().nullable(),
  error: z.string().nullable(),
  /** Set when the search stopped at the approved budget (`ctx.approvedMaxMicros`) or a spend cap. */
  stoppedAtBudget: z.literal(true).optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type RunView = z.infer<typeof RunView>;

export const SearchInput = EngagersFilters.extend({
  /** The count the person confirmed after the estimate (the Prospecting page sends it); informational. */
  confirmedCount: z.number().int().min(0).optional(),
});
export const RefreshInput = z.object({ runId: z.uuid() });
export const RunsListInput = z.object({ limit: z.number().int().min(1).max(200).default(50) });
export const RunsListOutput = z.object({ runs: z.array(RunView) });
export const ResultsInput = z.object({
  runId: z.uuid().optional(),
  cursor: z.string().regex(/^\d{1,7}$/).optional(),
  limit: z.number().int().min(1).max(500).default(200),
});
export const ResultsOutput = z.object({ rows: z.array(ProspectRowSchema), nextCursor: z.string().nullable() });

/** What the person saving confirms; asked for on every save, never pre-filled. */
export const Attestation = z.object({
  /** Must be `true`: the person saving confirms they may contact these people for B2B outreach. */
  attest: z.literal(true),
  lawfulBasis: z.enum(['consent', 'legitimate_interest']),
});
const SAVE_MAX = 500;
export const SaveInput = z.object({ runId: z.uuid(), resultIds: z.array(z.uuid()).min(1).max(SAVE_MAX), attestation: Attestation });
export const SaveOutput = SaveOutcomeSchema.extend({ runId: z.string() });

/** Items read per `status` call and the most calls one refresh makes per job. */
const PAGE = 100;
const MAX_PAGES = 20;
const TERMINAL: Record<string, RunStatus> = { succeeded: 'succeeded', failed: 'failed', timed_out: 'timed_out', cancelled: 'cancelled' };
const micros = (usd: number) => Math.round(usd * 1_000_000);
const usd = (m: number) => `$${(m / 1_000_000).toFixed(2)}`;
/** A maximum in words: a part of a cent counts as a whole one, so the words never name less than may be spent. */
const usdMost = (m: number) => `$${(Math.ceil(m / 10_000) / 100).toFixed(2)}`;
/** The refresh job's queue, and how much one tick does. */
export const REFRESH_QUEUE = 'linkedin-sourcing.refresh';
const JOB_RUNS = 5;
const JOB_STEPS = 4;
/** A fetching mark older than this, that nobody owns, is a page that was paid for and lost. */
const STALE_MS = 5 * 60_000;
/** Price of one status page per provider (tool.json pricing); Apify and Bright Data polls are free. */
export const PAGE_PRICE_MICROS: Record<string, number> = { [HARVESTAPI_ID]: micros(HARVESTAPI_PRICE.perRequestUsd) };
const OVERCOUNT = 'A page fetch was interrupted and counted again: the recorded cost may be higher than the provider charged.';
const hasOvercount = (e: string | null) => e?.startsWith(OVERCOUNT) === true;
/** Core refuses a priced call of a run it holds no authority for (started by an older version, or a free start). */
const NO_AUTHORITY = /no execution budget|no authority/;
const NO_AUTHORITY_NOTE = 'waiting: no confirmed maximum is recorded for this run on the server; call linkedin_sourcing.engagers.refresh to move it';
const budgetStop = (reason: string) =>
  reason === 'exec_budget' || reason === 'approved_max'
    ? 'stopped at budget: the search reached its confirmed maximum; the people fetched so far are kept'
    : `stopped at budget: the workspace's ${reason === 'per_month' ? 'monthly' : reason === 'per_hour' ? 'hourly' : 'daily'} spending limit is reached; the people fetched so far are kept`;
const FINISHED_STATE: Record<RunStatus, string> = {
  running: 'running',
  succeeded: 'succeeded',
  failed: 'failed',
  timed_out: 'failed',
  cancelled: 'cancelled',
  stopped_cost_cap: 'stopped_at_budget',
};
type StepOwner = 'job' | 'job-owned' | 'action';
interface StepResult {
  done: boolean;
  /** Still running and another page may be ready now. */
  more: boolean;
  /** The page moved its job's cursor. */
  advanced?: boolean;
  /** This step only marked the job fetching; the next step owns the mark. */
  marked?: true;
  stoppedAtBudget?: true;
  run: EngagerRunRow;
}
/** What the job runner gives a job handler (core `JobCtx`; the SDK's ActionCtx has no withRun). */
type RunJobCtx = ActionCtx & { withRun<T>(runId: string, fn: (ctx: ActionCtx) => Promise<T>): Promise<T> };
const kindsOf = (kind: EngagersFilters['kind']): EngagerJob['kind'][] => (kind === 'both' ? ['comments', 'reactions'] : [kind]);

/**
 * The price of a search before it runs. Apify: per comment or reaction, plus profile details, plus
 * a post without any. HarvestAPI: per request, with 50 people a page for the estimate and 10 a page
 * for the most it may cost.
 */
export function estimateEngagers(f: EngagersFilters, provider: string, capMicros: number): EngagersEstimate {
  const posts = cleanPostUrls(f.postUrls);
  const kinds = kindsOf(f.kind);
  const perPost = perPostMax(f.limit, posts.length);
  const people = perPost * posts.length * kinds.length;
  const label = f.kind === 'both' ? 'comments and reactions' : f.kind;
  if (provider === HARVESTAPI_ID) {
    const requests = (pageSize: number) => Math.ceil(perPost / pageSize) * posts.length * kinds.length;
    const price = PAGE_PRICE_MICROS[HARVESTAPI_ID]!;
    const about = requests(HARVESTAPI_PRICE.perPage);
    const most = Math.min(requests(HARVESTAPI_SMALL_PAGE) * price, capMicros);
    return {
      count: people,
      exact: false,
      countCostMicros: 0,
      fetchMaxMicros: most,
      willFetch: people,
      estimateMicros: about * price,
      capMicros,
      provider,
      basis: `Up to ${people.toLocaleString('en-US')} people (${label}) from ${posts.length} post${posts.length === 1 ? '' : 's'} in about ${about.toLocaleString('en-US')} HarvestAPI requests at $${HARVESTAPI_PRICE.perRequestUsd} each: at most ${usdMost(most)}. The search stops at ${usdMost(capMicros)}.`,
    };
  }
  const per = APIFY_PRICE.perEngagementUsd + (f.profileDetails ? APIFY_PRICE.perProfileDetailsUsd : 0);
  const estimate = micros(people * per + posts.length * kinds.length * APIFY_PRICE.perEmptyPostUsd);
  return {
    count: people,
    exact: false,
    countCostMicros: 0,
    fetchMaxMicros: Math.min(estimate, capMicros),
    willFetch: people,
    estimateMicros: estimate,
    capMicros,
    provider,
    basis: `Up to ${people.toLocaleString('en-US')} people (${label}) from ${posts.length} post${posts.length === 1 ? '' : 's'} at about $${per.toFixed(3)} each on Apify${f.profileDetails ? ' (with profile details)' : ''}: about ${usd(estimate)}. The search stops at ${usdMost(capMicros)}.`,
  };
}

/** One result's unique key in a run: the person, what they did and on which post. */
export function engagerKey(item: PeopleSearchItem): string {
  const e = item.engagement!;
  let profile = (item.linkedinUrl ?? '').trim();
  try {
    profile = new URL(profile).pathname.replace(/\/+$/, '');
  } catch {
    // Not a URL: keep it as given.
  }
  return `${profile}|${e.kind}|${e.postUrl}`.slice(0, 1000);
}

const engagementLabel = (e: EngagerRow['engagement']) => (e.kind === 'comment' ? 'Commented' : `Reacted (${(e.reactionType ?? 'like').toLowerCase()})`);

const prospectRow = (r: EngagerRow): ProspectRow => ({
  resultId: r.id,
  kind: 'person',
  title: r.name,
  subtitle: r.title,
  savedAs: r.importedPersonId !== null ? { kind: 'person', id: r.importedPersonId } : null,
  facts: {
    company: r.company,
    engagement: engagementLabel(r.engagement),
    comment: r.engagement.kind === 'comment' ? (r.engagement.text ?? '').slice(0, 500) : null,
    reaction: r.engagement.kind === 'reaction' ? (r.engagement.reactionType ?? null) : null,
    post: r.engagement.postUrl,
    linkedin: r.linkedinUrl,
  },
});

const view = (r: EngagerRunRow, extra: { stoppedAtBudget?: true } = {}): RunView => ({
  id: r.id,
  runId: r.id,
  title: `${r.kind === 'both' ? 'Comments and reactions' : r.kind === 'comments' ? 'Comments' : 'Reactions'} on ${r.postUrls.length} post${r.postUrls.length === 1 ? '' : 's'}`,
  state: r.status === 'stopped_cost_cap' ? 'cancelled' : r.status,
  found: r.itemCount,
  status: r.status,
  kind: r.kind,
  postUrls: r.postUrls,
  maxItems: r.maxItems,
  provider: r.providerId,
  costUsd: r.costMicros / 1_000_000,
  capUsd: r.capMicros === null ? null : r.capMicros / 1_000_000,
  error: r.error,
  ...(r.status === 'stopped_cost_cap' ? { stoppedAtBudget: true as const } : {}),
  ...extra,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

export interface ToolOptions {
  repo?: EngagersRepo;
}

export function createTool(o: ToolOptions = {}): ToolDef {
  const repo = o.repo ?? sqlRepo;
  // The router builds each provider's context itself; the argument is ignored.
  const NO_CTX = undefined as never;
  /** The engagers capability; with a provider, only that connected provider of this tool (no fallback). */
  const engagers = (ctx: Pick<ActionCtx, 'capability'>, providerId?: string | null) =>
    ctx.capability(ENGAGERS_CAPABILITY as never, providerId ? { providerId: `${TOOL_ID}/${providerId}` } : undefined) as unknown as Promise<PostEngagers>;

  /** The cost cap of a new search in micro-USD: asked, else the setting; never above the approved budget. */
  async function capFor(ctx: Pick<ActionCtx, 'tx'> & { approvedMaxMicros?: number | undefined }, f: EngagersFilters): Promise<number> {
    const inst = await repo.install(ctx.tx);
    const cap = micros(Math.min(f.maxCostUsd ?? parseSettings(inst.values).maxCostUsdPerRun, MAX_COST_USD));
    return ctx.approvedMaxMicros !== undefined ? Math.min(cap, ctx.approvedMaxMicros) : cap;
  }
  /** The provider a search will use: the one asked, else the default when it serves engagers, else Apify. */
  async function providerFor(ctx: Pick<ActionCtx, 'tx'>, f: EngagersFilters): Promise<string> {
    if (f.providerId) return f.providerId;
    const def = (await repo.install(ctx.tx)).providerId;
    return def && (ENGAGERS_PROVIDER_IDS as readonly string[]).includes(def) ? def : APIFY_ID;
  }
  async function estimateFor(ctx: Pick<EstimateCtx, 'tx'>, input: EngagersFilters): Promise<EngagersEstimate> {
    return estimateEngagers(input, await providerFor(ctx, input), await capFor(ctx, input));
  }
  const costEstimate = (e: EngagersEstimate): CostEstimate => ({ maxMicros: e.fetchMaxMicros, currency: 'USD', basis: e.basis });

  const estimate = defineAction({
    id: 'linkedin_sourcing.engagers.estimate',
    version: 1,
    title: 'Price a post-engagers search',
    description:
      'Prices a search for the people who commented on or reacted to LinkedIn posts (postUrls, kind comments | reactions | both, limit per kind, profileDetails, maxCostUsd, providerId) before anything runs: the most people it returns, the estimated cost and the cost limit. Free; calls no provider.',
    input: EngagersFilters,
    output: EstimateOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      return estimateFor(ctx, input);
    },
  });

  const search = defineAction({
    id: 'linkedin_sourcing.engagers.search',
    version: 1,
    title: 'Find people who engaged with a post',
    description:
      'Starts a search for the people who commented on or reacted to LinkedIn posts (same input as linkedin_sourcing.engagers.estimate). Spends provider credit up to the cost limit (maxCostUsd, default the maxCostUsdPerRun setting; Apify runs carry it as maxTotalChargeUsd), so a key waits for approval. Logged out: no LinkedIn login is used. Without a key it answers needs_key.',
    input: SearchInput,
    output: RunView,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: false,
    /** The search moves forward on the server (the refresh job) under this start's authority. */
    opensRun: (out) => ({ runId: out.id }),
    async estimateCost(ctx, input) {
      return costEstimate(await estimateFor(ctx, input));
    },
    async handler(ctx, input) {
      const posts = cleanPostUrls(input.postUrls);
      const capMicros = await capFor(ctx, input);
      const kinds = kindsOf(input.kind);
      // Core holds the limit a run is started with, so it is what the search can cost and no more.
      const { fetchMaxMicros } = estimateEngagers(input, APIFY_ID, capMicros);
      const jobUsd = Math.min(capMicros / kinds.length / 1_000_000, Math.ceil(fetchMaxMicros / kinds.length / 10_000) / 100);
      const cap = await engagers(ctx, input.providerId);
      const key = ctx.idempotencyKey ?? randomUUID();
      const jobs: EngagerJob[] = [];
      let provider: string | null = input.providerId ?? null;
      for (const kind of kinds) {
        const started = await cap.start(
          NO_CTX,
          // Each job gets its share of the cap, so the search as a whole stays within it.
          { postUrls: posts, kind, limit: input.limit, profileDetails: input.profileDetails, maxCostUsd: jobCapUsd(jobUsd) },
          { idempotencyKey: `${key}:${kind}` },
        );
        jobs.push({ kind, externalId: started.externalId, nextOffset: 0, costMicros: 0, done: false });
        const served = servedProvider(cap);
        if (served?.toolId === TOOL_ID) provider = served.providerId;
      }
      const run = await repo.createRun(ctx.tx, {
        providerId: provider,
        postUrls: posts,
        kind: input.kind,
        maxItems: input.limit,
        profileDetails: input.profileDetails,
        capMicros,
        jobs,
        now: ctx.now(),
      });
      await ctx.emit('linkedin_sourcing.engagers_started', { runId: run.id, kind: input.kind, posts: posts.length, limit: input.limit });
      return view(run);
    },
  });

  /**
   * One bounded step of a search, on the caller's transaction (the job's `withRun`, or the
   * refresh action's own): at most one provider page of the first job not done, its people and the
   * job's new cursor written together. A page the provider charges for (`PAGE_PRICE_MICROS`) is not
   * idempotent, so the job is first marked `fetchingAt` (with its cursor) in a step of its own that
   * commits before the vendor call; `owner` is `job-owned` when the job made that mark in its previous
   * step, `action` for the refresh action (one transaction holds the row for the whole call). A mark
   * older than `STALE_MS` that nobody owns is a page that was paid for and lost: its price is counted
   * as spent (the recorded cost may then be higher than the provider charged, never lower) and the
   * page is fetched again. Past the cost cap (or `approvedBudget`), or a page refused by the run's
   * confirmed maximum or a spend cap, every job still running is cancelled and the search stops at
   * budget (`stopped_cost_cap`); the people fetched so far stay. When the search leaves `running`,
   * `run.finished` is emitted in the same transaction, which the guarded update makes happen once.
   */
  async function refreshStep(
    ctx: ActionCtx,
    runId: string,
    owner: StepOwner = 'job',
    approvedBudget = Number.POSITIVE_INFINITY,
    kind?: EngagerJob['kind'],
  ): Promise<StepResult> {
    const run = await repo.getRun(ctx.tx, runId, true);
    if (!run) throw new ZtrError('not_found', `search "${runId}" not found`);
    if (run.status !== 'running') return { done: true, more: false, run };
    const now = ctx.now();
    const jobs = run.jobs.map((j) => ({ ...j }));
    const spent = () => jobs.reduce((n, j) => n + j.costMicros, 0);
    const capBudget = run.capMicros ?? Number.POSITIVE_INFINITY;
    const budget = Math.min(capBudget, approvedBudget);
    let note = hasOvercount(run.error) ? OVERCOUNT : null;
    let itemCount = run.itemCount;
    let error: string | null = null;
    let stopped: string | null = null;
    let atBudget = false;
    let more = false;
    // The job asked for, else the open job polled longest ago (a search for both has two).
    const open = jobs.filter((j) => !j.done);
    const job = kind ? open.find((j) => j.kind === kind) : [...open].sort((a, b) => (a.polledAt ?? '').localeCompare(b.polledAt ?? ''))[0];
    let advancedAny = false;
    if (job) {
      const price = PAGE_PRICE_MICROS[run.providerId ?? ''] ?? 0;
      if (price > 0) {
        const marked = typeof job.fetchingAt === 'string';
        const stale = marked && now.getTime() - Date.parse(job.fetchingAt!) >= STALE_MS;
        if (owner === 'job' && !marked) {
          job.fetchingAt = now.toISOString();
          const u = { status: run.status, jobs, costMicros: run.costMicros, itemCount, error: run.error, updatedAt: now };
          await repo.updateRun(ctx.tx, run.id, u);
          return { done: false, more: true, marked: true, run: { ...run, ...u } };
        }
        // Someone else's fresh mark: a page in flight (the next step fetches it). Wait until it is stale.
        if (owner === 'job' && !stale) return { done: false, more: false, run };
        if (stale && owner !== 'job-owned') {
          job.costMicros += price;
          note = OVERCOUNT;
        }
      }
      const cap = await engagers(ctx);
      let s: Awaited<ReturnType<PostEngagers['status']>> | null = null;
      try {
        s = await cap.status(NO_CTX, job.externalId, { offset: job.nextOffset, limit: PAGE });
      } catch (err) {
        const e = err as { code?: unknown; details?: { reason?: unknown } } | null;
        const code = String(e?.code ?? '');
        const why = String(e?.details?.reason ?? '');
        if (why === 'provider_credit' || why === 'provider_limit') {
          // The provider's account, not a spend limit of this workspace: the message says what to do there.
          job.done = true;
          job.failed = (err as Error).message.slice(0, 500);
        } else if ((code === 'budget_exceeded' || code === 'quota_exhausted') && why === 'exec_budget' && NO_AUTHORITY.test(String((err as Error).message))) error = NO_AUTHORITY_NOTE;
        else if (code === 'budget_exceeded' || code === 'quota_exhausted') stopped = budgetStop(why);
        else if (code === 'throttled' || code === 'unavailable') error = `${code}: try again shortly`;
        else if (code === 'not_found') {
          job.done = true;
          job.failed = 'the provider no longer knows this search';
        } else throw err;
      }
      if (s) {
        const rows = s.items
          .map((it) => restorePostUrl(it, run.postUrls))
          .filter((it) => it.engagement && it.linkedinUrl)
          .map((it) => ({ externalId: engagerKey(it), name: it.name, title: it.title, company: it.company, linkedinUrl: it.linkedinUrl!, engagement: it.engagement! }));
        itemCount += await repo.addEngagers(ctx.tx, run.id, rows);
        const advanced = Math.max(0, s.nextOffset - job.nextOffset);
        advancedAny = advanced > 0;
        job.nextOffset = Math.max(job.nextOffset, s.nextOffset);
        job.polledAt = now.toISOString();
        const c = Math.round(s.costMicros) || 0;
        job.costMicros = s.cumulative ? Math.max(job.costMicros, c) : job.costMicros + Math.max(0, c) + price;
        const terminal = TERMINAL[s.state];
        if (!terminal && spent() > budget) {
          stopped = `stopped: the search cost more than the limit of ${usd(budget)}; the people fetched so far are kept`;
          atBudget = approvedBudget <= capBudget;
        } else if (terminal && advanced < PAGE) {
          job.done = true;
          if (terminal !== 'succeeded') job.failed = s.error?.message.slice(0, 500) ?? `the ${job.kind} search ${terminal.replace('_', ' ')}`;
        } else {
          // Still running and nothing new: come back on the next step.
          more = advanced > 0;
        }
      }
      job.fetchingAt = null;
      // Another open job may have a page ready now.
      if (!more && jobs.some((j) => !j.done && j !== job)) more = true;
    }
    let status: RunStatus = 'running';
    if (stopped) {
      status = 'stopped_cost_cap';
      error = stopped;
      const open = jobs.filter((x) => !x.done);
      const cap = open.length > 0 ? await engagers(ctx) : null;
      for (const j of open) {
        j.done = true;
        await cap!.cancel(NO_CTX, j.externalId).catch(() => {
          error += ' (cancelling at the provider failed; check the provider account)';
        });
      }
    } else if (jobs.every((j) => j.done)) {
      const failed = jobs.find((j) => j.failed)?.failed ?? null;
      status = failed ? 'failed' : 'succeeded';
      error = failed;
    }
    if (note) error = error ? `${note} ${error}` : note;
    const update = { status, jobs, costMicros: spent(), itemCount, error, updatedAt: now };
    const changed = await repo.updateRun(ctx.tx, run.id, update);
    if (changed && status !== 'running') {
      await ctx.emit('run.finished', { toolId: TOOL_ID, runId: run.id, kind: 'prospecting', found: itemCount, state: FINISHED_STATE[status] });
    }
    return { done: status !== 'running', more: status === 'running' && more, advanced: advancedAny, run: { ...run, ...update }, ...(atBudget && approvedBudget !== Number.POSITIVE_INFINITY ? { stoppedAtBudget: true as const } : {}) };
  }

  /** The web page's refresh: up to `MAX_PAGES` steps on the action's own transaction. */
  async function refresh(ctx: ActionCtx, runId: string): Promise<{ run: EngagerRunRow; stoppedAtBudget?: true }> {
    const before = await repo.getRun(ctx.tx, runId);
    // An approval covers what this refresh may ADD (estimateCost asks for what is left of the cap),
    // so it is measured from what the search had already spent, not from zero.
    const approvedBudget = before && ctx.approvedMaxMicros !== undefined ? before.costMicros + ctx.approvedMaxMicros : Number.POSITIVE_INFINITY;
    let r = await refreshStep(ctx, runId, 'action', approvedBudget);
    // Each job in turn, page by page while it moves.
    for (const kind of r.run.jobs.map((j) => j.kind)) {
      for (let page = 0; page < MAX_PAGES && !r.done; page++) {
        r = await refreshStep(ctx, runId, 'action', approvedBudget, kind);
        const j = r.run.jobs.find((x) => x.kind === kind);
        if (!j || j.done || !r.advanced) break;
      }
    }
    return { run: r.run, ...(r.stoppedAtBudget ? { stoppedAtBudget: true as const } : {}) };
  }

  /**
   * The refresh job. Every minute it moves up to `JOB_RUNS` running searches by up to
   * `JOB_STEPS` steps each, every step in `withRun` (its own committed transaction, spending from the
   * run's authority that its start confirmed). A search that fails a step is left for the next tick.
   */
  async function refreshJob(ctx: ActionCtx): Promise<void> {
    const jctx = ctx as RunJobCtx;
    const ids = await repo.activeRunIds(ctx.tx, JOB_RUNS);
    for (const id of ids) {
      let owner: StepOwner = 'job';
      try {
        for (let step = 0; step < JOB_STEPS; step++) {
          const r = await jctx.withRun(id, (c) => refreshStep(c, id, owner));
          owner = r.marked === true ? 'job-owned' : 'job';
          if (r.done || !r.more) break;
        }
      } catch (err) {
        console.error(`[${TOOL_ID}] refresh of search ${id} failed: ${String((err as { code?: unknown } | null)?.code ?? 'error')}`);
      }
    }
  }

  const runsRefresh = defineAction({
    id: 'linkedin_sourcing.engagers.refresh',
    version: 1,
    title: 'Fetch people found so far',
    description:
      'Fetches the people a post-engagers search has found so far now (a background job also does this every minute, under the confirmed maximum of the search). A search that has cost more than its limit is stopped at the provider and keeps the people already fetched.',
    input: RefreshInput,
    output: RunView,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: true,
    /** Spends from the search's authority, shared with the job's ticks. */
    usesRun: (input) => ({ runId: input.runId }),
    async estimateCost(ctx, input) {
      // The most a refresh may add: what is left of the search's cost limit.
      const run = await repo.getRun(ctx.tx, input.runId);
      const left = run && run.capMicros !== null ? Math.max(0, run.capMicros - run.costMicros) : micros(MAX_COST_USD);
      return { maxMicros: left, currency: 'USD', basis: `what is left of the search's cost limit: ${usdMost(left)}` };
    },
    async handler(ctx, input) {
      const r = await refresh(ctx, input.runId);
      return view(r.run, r.stoppedAtBudget ? { stoppedAtBudget: true } : {});
    },
  });

  const runsList = defineAction({
    id: 'linkedin_sourcing.engagers.runs',
    version: 1,
    title: 'Post-engagers searches',
    description: 'Lists post-engagers searches, newest first, with what each found and cost.',
    input: RunsListInput,
    output: RunsListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    storedDataOnly: true,
    async handler(ctx, input) {
      return { runs: (await repo.listRuns(ctx.tx, input.limit)).map((r) => view(r)) };
    },
  });

  const results = defineAction({
    id: 'linkedin_sourcing.engagers.results',
    version: 1,
    title: 'People who engaged',
    description:
      'Lists the people a post-engagers search found (runId; without it the latest of all searches) as prospecting rows with their headline, company, what they did (comment text or reaction) and the post, and the contact each was saved as (savedAs). Page with nextCursor.',
    input: ResultsInput,
    output: ResultsOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    storedDataOnly: true,
    async handler(ctx, input) {
      const offset = input.cursor ? Number(input.cursor) : 0;
      const rows = await repo.listEngagers(ctx.tx, { runId: input.runId, limit: input.limit + 1, offset });
      return { rows: rows.slice(0, input.limit).map(prospectRow), nextCursor: rows.length > input.limit ? String(offset + input.limit) : null };
    },
  });

  const save = defineAction({
    id: 'linkedin_sourcing.engagers.save',
    version: 1,
    title: 'Save people to Contacts',
    description:
      'Saves the chosen people of a post-engagers search (runId, 1-500 resultIds) to Contacts through people.create, with their headline, company, LinkedIn profile and the comment or reaction (kept on the person for personalization and on the timeline). A person already in Contacts (same LinkedIn profile) is not added again (created false). The caller attests the right to contact them for B2B outreach with a lawful basis (attestation: attest true, lawful basis). Calls no provider.',
    input: SaveInput,
    output: SaveOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: false,
    async handler(ctx, input) {
      const run = await repo.getRun(ctx.tx, input.runId);
      if (!run) throw new ZtrError('not_found', `search "${input.runId}" not found`);
      const ids = [...new Set(input.resultIds)];
      const found = new Map((await repo.engagersByIds(ctx.tx, input.runId, ids)).map((r) => [r.id, r]));
      const attestation = {
        rights: 'provider_licensed' as const,
        lawfulBasis: input.attestation.lawfulBasis,
        attestedBy: ctx.principal.id,
        attestedAt: ctx.now().toISOString(),
        source: TOOL_ID,
        provider: run.providerId,
      };
      const out: SaveOutcome = { saved: [], skipped: [], failed: [] };
      for (const id of ids) {
        const r = found.get(id);
        if (!r) {
          out.skipped.push({ resultId: id, reason: 'not a result of this search' });
          continue;
        }
        if (r.importedPersonId !== null) {
          out.saved.push({ resultId: id, kind: 'person', id: r.importedPersonId, created: false });
          continue;
        }
        if (!r.name.trim() || !r.linkedinUrl) {
          out.skipped.push({ resultId: id, reason: 'no name or LinkedIn profile for this person' });
          continue;
        }
        const [firstName, ...rest] = r.name.trim().split(/\s+/);
        try {
          const res = await ctx.run<unknown, { personId: string; created: boolean }>('people.create', {
            ...(r.title ? { title: r.title } : {}),
            ...(r.company ? { organization: { name: r.company } } : {}),
            fields: { source: TOOL_ID, name: r.name, first_name: firstName, ...(rest.length > 0 ? { last_name: rest.join(' ') } : {}), linkedin_url: r.linkedinUrl },
            source: { toolId: TOOL_ID, sourceId: SOURCE_ID, runId: run.id, resultId: r.id, rights: 'provider_licensed' },
            engagement: r.engagement,
          });
          await repo.markImported(ctx.tx, r.id, res.personId, attestation, ctx.now());
          out.saved.push({ resultId: id, kind: 'person', id: res.personId, created: res.created !== false });
        } catch (err) {
          const e = err as { code?: unknown; message?: unknown } | null;
          if (String(e?.code) === 'invalid_input') {
            out.failed.push({ resultId: id, error: String(e?.message ?? 'refused by Contacts').slice(0, 300) });
            continue;
          }
          throw err;
        }
      }
      await ctx.emit('linkedin_sourcing.engagers_saved', { runId: run.id, saved: out.saved.length, skipped: out.skipped.length, failed: out.failed.length, rights: 'provider_licensed' });
      return { ...out, runId: run.id };
    },
  });

  /** Background jobs (core `tools/background.ts` runs them as this tool, per workspace, while it is active). */
  const jobs = {
    [REFRESH_QUEUE]: { queue: REFRESH_QUEUE, everyMinutes: 1, singleton: true, handler: (ctx: ActionCtx) => refreshJob(ctx) },
  };

  const tool = defineTool({
    actions: [sourceDescribe, settingsUpdate, estimate, search, runsRefresh, runsList, results, save],
    providers: createProviders(),
    // Privacy: a person's saved rows join their export; erasure scrubs them (the rows stay for counts).
    async exportPerson(ctx: ActionCtx, personId: string) {
      return { rows: await exportPersonRows(ctx.tx, personId) };
    },
    async purgePerson(ctx: ActionCtx, personId: string) {
      await erasePersonRows(ctx.tx, personId);
    },
  });
  return Object.assign(tool, { jobs });
}

export default createTool();
