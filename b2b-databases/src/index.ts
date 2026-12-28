// B2B databases tool (connector, provides `people.search@1`). Providers: `leadocean`
// (recommended), `people-data-labs`, `apollo`, `hunter`, `apify` (three named presets, chosen in
// the settings), `prospeo`, `icypeas`, `rocketreach`, `lusha`, plus the company registers
// `companies-house` and `gleif` (no people search; no action reaches them yet: an action has no
// core seam to call its own provider through a router-built, egress-checked context).
//
// A search can name its provider (`providerId` on `b2b_databases.count`; one of the connected
// ones). Without it core routes to the default connection, with fallback. The provider that
// answered the count is stored on the search, the fetch (`search.start`) runs at that same
// provider, and each result row records it too.
//
// The flow is price first, spend second, reveal last:
//   1. `b2b_databases.count` sizes the audience and stores a `counted` search; nothing is fetched.
//      It returns what a count costs at the active provider (`countCostMicros`: 0 only when that
//      provider declares `countBilling: 'free'`) and the most the fetch may cost (`fetchMaxMicros`).
//   2. `b2b_databases.search.start` fetches records only for a `counted` search whose count the
//      caller confirms (`confirmedCount`, or its older name `confirmCount`, must equal the count
//      shown). It spends provider credit.
//   3. `b2b_databases.searches.refresh` pages the results into the table; `results.import` saves
//      the chosen ones to Contacts; `contacts.reveal` is a separate spend step (it runs enrichment
//      on the people).
// A search names its `source` (data, see SOURCES), so another sourcing tool can appear as an
// option on the same page later.
//
// The tool is the `b2b` prospecting source (manifest `prospecting.sources`): estimate is
// `count`, start is `search.start`, runs is `searches.list`, results is `results.list` and save is
// `results.import`. A search's id is the source's run id.
import { z } from 'zod';
import {
  COUNTRIES,
  DEPARTMENTS,
  EMPLOYEE_RANGES,
  SENIORITIES,
  ZtrError,
  defineAction,
  normalizeCountry,
  toJsonSchema,
  type Choice,
  type FieldOptions,
  type JsonSchema,
  defineTool,
  practiceProviders,
  type ActionCtx,
  type ToolDef,
  type PeopleSearch,
  type PeopleSearchFilters,
  type ProspectRow,
  type SaveOutcome,
  ProspectRowSchema,
  SaveOutcomeSchema,
  servedProvider,
} from '@ztr/sdk';
import { parseSettings, type ToolSettings } from './common.js';
import { presetFor } from './providers/apify.js';
import { BILLING, affordablePeople, countPrice, fetchPrice, type Price } from './prices.js';
import { APIFY_ID, APIFY_PRESETS, COUNT_AVAILABLE, COUNT_BILLING, COUNT_EXACT, SEARCH_PROVIDER_IDS, createProviders, type CountBilling } from './providers/index.js';
import { erasePersonRows, exportPersonRows, sqlRepo, type Install, type ResultRow, type SearchRepo, type SearchRow, type SearchStatus } from './repo.js';
import { INDUSTRIES, TITLE_SUGGESTIONS } from './filter-choices.js';

export { INDUSTRIES, TITLE_SUGGESTIONS } from './filter-choices.js';

export {
  createProviders,
  RECOMMENDED_PROVIDER,
  SEARCH_PROVIDER_IDS,
  REGISTER_PROVIDER_IDS,
  COUNT_EXACT,
  COUNT_BILLING,
  COUNT_AVAILABLE,
  APIFY_PRESETS,
  apifyPresetChoices,
  type CountBilling,
} from './providers/index.js';
export type { SearchRepo } from './repo.js';

export const TOOL_ID = 'b2b-databases';
/** The prospecting source this tool declares (`prospecting.sources[].id`). */
export const SOURCE_ID = 'b2b';

/** Where a search can come from. The value is data: a later tool adds an entry and the form lists it. */
export const SOURCES: Record<string, { label: string; capability: 'people.search@1' }> = {
  'b2b-database': { label: 'B2B database', capability: 'people.search@1' },
};

/** A comma or newline separated string, as MCP callers and older saved searches send a list, to its items. */
const splitList = (v: unknown): unknown => (typeof v === 'string' ? v.split(/[,\n]/).map((x) => x.trim()).filter((x) => x !== '') : v);
/**
 * A list filter. The `x-options` (when given) sit on the inner array, so the form offers choices;
 * the string wrapper stays so a caller may still send "CEO, CTO".
 */
const list = (title: string, options?: FieldOptions) =>
  z.preprocess(splitList, z.array(z.string().trim().min(1).max(200)).max(50).meta({ title, ...(options ? { 'x-options': options } : {}) }));
const fixed = (items: readonly Choice[]): FieldOptions => ({ kind: 'static', items: [...items] });

/**
 * Countries as ISO 3166-1 alpha-2 codes. A code, a name or an alias (UK, USA) is accepted and
 * normalized; a value that is none of these is refused, naming it.
 */
const countries = z
  .preprocess(splitList, z.array(z.string().trim().min(1).max(100)).max(50).meta({ title: 'Country', 'x-options': fixed(COUNTRIES) }))
  .transform((values, ctx) => {
    const out: string[] = [];
    for (const v of values) {
      const code = normalizeCountry(v);
      if (code === null) {
        ctx.addIssue({ code: 'custom', message: `"${v}" is not a country (use a country name or its two-letter code, such as GB)` });
        continue;
      }
      if (!out.includes(code)) out.push(code);
    }
    return out;
  });

/** The filters of a search; the eight keys a provider's `filterFields` names from. */
export const Filters = z.object({
  titles: list('Job titles', { kind: 'static', items: TITLE_SUGGESTIONS, allowCustom: true }).optional(),
  seniorities: list('Seniority', fixed(SENIORITIES)).optional(),
  departments: list('Department', fixed(DEPARTMENTS)).optional(),
  keywords: z.string().trim().min(1).max(300).meta({ title: 'Other keywords' }).optional(),
  companyDomains: list('Company websites').optional(),
  industries: list('Industry', { kind: 'static', items: INDUSTRIES, allowCustom: true }).optional(),
  employeeRanges: list('Company size', fixed(EMPLOYEE_RANGES)).optional(),
  /** ISO 3166-1 alpha-2. */
  countries: countries.optional(),
});
const hasCriteria = (f: z.infer<typeof Filters>): boolean => Object.values(f).some((v) => (Array.isArray(v) ? v.length > 0 : v !== undefined));

const Source = z.string().refine((s) => s in SOURCES, { message: 'unknown source' }).default('b2b-database');

/** A provider id of this tool (`prospeo`), or `<toolId>/<providerId>` for another tool's provider. */
const ProviderRef = z.string().trim().regex(/^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)?$/, 'a provider id, such as prospeo');
export const CountInput = Filters.extend({
  source: Source,
  /**
   * Run this search at this connected provider only (no fallback to another). Without it the
   * tool's default connection answers, falling back to the others in order.
   */
  providerId: ProviderRef.optional(),
});
/**
 * The file `prospecting.sources[].filtersSchemaRef` names: written by the tool's build
 * (scripts/write-filters-schema.mjs) from `filtersJsonSchema()`, so it is never edited by hand and
 * always equals the count action's input. The web reads the action's input schema itself.
 */
export const FILTERS_SCHEMA_FILE = 'dist/filters.schema.json';
/** The search filters as a JSON schema: the filter properties of `b2b_databases.count`'s input. */
export function filtersJsonSchema(): JsonSchema {
  const input = toJsonSchema(CountInput, 'input') as { properties?: Record<string, unknown> };
  const keys = Object.keys(Filters.shape);
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'Find people',
    description: 'Filters of a B2B directory search (b2b_databases.count). Lists also accept comma-separated values.',
    type: 'object',
    properties: Object.fromEntries(keys.map((k) => [k, input.properties?.[k] ?? {}])),
    additionalProperties: false,
  } as JsonSchema;
}
/** The filters of a stored search, as they are shown back. */
const FiltersView = z.object({
  titles: z.array(z.string()).optional(),
  seniorities: z.array(z.string()).optional(),
  departments: z.array(z.string()).optional(),
  keywords: z.string().optional(),
  companyDomains: z.array(z.string()).optional(),
  industries: z.array(z.string()).optional(),
  employeeRanges: z.array(z.string()).optional(),
  countries: z.array(z.string()).optional(),
});
/** Most results one save takes. */
const IMPORT_MAX = 500;
const StatusEnum = z.enum(['counted', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled', 'stopped_cost_cap', 'stopped_at_budget']);
export const SearchView = z.object({
  id: z.string(),
  /** The same id, under the prospecting source contract's name. */
  runId: z.string(),
  /** The same id again: what the Prospecting page hands back to `search.start` with the confirmation. */
  searchId: z.string(),
  source: z.string(),
  provider: z.string().nullable(),
  /** What was searched for, as it was understood (UK is GB): what the count and the people belong to. */
  filters: FiltersView,
  status: StatusEnum,
  /** Matches reported by the provider. */
  count: z.number().int(),
  /** False when the provider cannot count and `count` is only the most a fetch may take. */
  exact: z.boolean(),
  /** What `search.start` would fetch: the count, capped by the maxRecordsPerRun setting. */
  willFetch: z.number().int(),
  estimatedCostUsd: z.number(),
  countCostUsd: z.number(),
  /** Whether counting at the search's provider is free or uses a record (the provider's own declaration). */
  countBilling: z.enum(['free', 'metered']),
  /** The most one count costs at that provider; 0 only for a free one, never 0 for a metered one. */
  countCostMicros: z.number().int().min(0),
  /** The most `search.start` may cost: `willFetch` people at the price of the search's provider (as its approval ticket). */
  fetchMaxMicros: z.number().int().min(0),
  /** How `fetchMaxMicros` was worked out. */
  basis: z.string(),
  fetched: z.number().int(),
  costUsd: z.number(),
  capUsd: z.number().nullable(),
  error: z.string().nullable(),
  message: z.string(),
  createdAt: z.date(),
});
export type SearchView = z.infer<typeof SearchView>;

export const StartInput = Filters.extend({
  /** Ignored: the filters are the counted search's. The Prospecting page sends them along. */
  source: z.string().optional(),
  searchId: z.uuid(),
  /** The count shown by `count`; it must match, which is how the caller confirms it. */
  confirmedCount: z.number().int().min(0).optional(),
  /** The older name of `confirmedCount`. */
  confirmCount: z.number().int().min(0).optional(),
  /** Fetch fewer records than the count. */
  limit: z.number().int().min(1).max(5000).optional(),
})
  .refine((v) => v.confirmedCount !== undefined || v.confirmCount !== undefined, { message: 'confirm the count shown (confirmedCount)', path: ['confirmedCount'] })
  .refine((v) => v.confirmedCount === undefined || v.confirmCount === undefined || v.confirmedCount === v.confirmCount, {
    message: 'confirmedCount and confirmCount differ',
    path: ['confirmCount'],
  });
/** The confirmed count of a start input, under either name. */
const confirmedOf = (i: { confirmedCount?: number | undefined; confirmCount?: number | undefined }): number => (i.confirmedCount ?? i.confirmCount)!;
/** The search to refresh: `searchId`, or `runId` (the prospecting run id, the same value) as the Prospecting page sends it. */
export const RefreshInput = z
  .object({ searchId: z.uuid().optional(), runId: z.uuid().optional() })
  .refine((v) => v.searchId !== undefined || v.runId !== undefined, { message: 'give searchId (or runId)', path: ['searchId'] })
  .refine((v) => !(v.searchId && v.runId && v.searchId !== v.runId), { message: 'searchId and runId differ', path: ['runId'] });
export const SearchesListInput = z.object({ limit: z.number().int().min(1).max(200).default(50) });
/** A started search as a prospecting run (`runs` of the source contract). */
const RunItem = z.object({
  runId: z.string(),
  title: z.string(),
  state: z.enum(['queued', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled']),
  found: z.number().int(),
  createdAt: z.date(),
  /** The provider the search ran at (null for a search saved before searches stored it). */
  provider: z.string().nullable(),
  /** The search stopped because its confirmed maximum or the spending limit refused the next page (state is then succeeded). */
  stoppedAtBudget: z.literal(true).optional(),
});
export const SearchesListOutput = z.object({
  searches: z.array(SearchView),
  /** The started searches only (a counted search has fetched nothing yet), for the Prospecting page. */
  runs: z.array(RunItem),
});

const ResultView = z.object({
  id: z.string(),
  searchId: z.string(),
  /** The provider that found this person. */
  provider: z.string().nullable(),
  name: z.string(),
  title: z.string().nullable(),
  company: z.string().nullable(),
  domain: z.string().nullable(),
  linkedinUrl: z.string().nullable(),
  country: z.string().nullable(),
  imported: z.boolean(),
  revealed: z.boolean(),
});
export const ResultsListInput = z.object({
  /** The search (run) whose results to list; without it, the latest results of all searches. */
  runId: z.uuid().optional(),
  /** Deprecated synonym of `runId`. */
  searchId: z.uuid().optional(),
  /** `nextCursor` of the previous page. */
  cursor: z.string().regex(/^\d{1,7}$/).optional(),
  limit: z.number().int().min(1).max(500).default(200),
});
export const ResultsListOutput = z.object({
  /** The results as prospecting rows; `savedAs` is the person a row was saved as. */
  rows: z.array(ProspectRowSchema),
  nextCursor: z.string().nullable(),
  /** The same results in the version 1 shape. */
  results: z.array(ResultView),
});

/** What the person saving confirms; asked for on every save, never pre-filled. */
export const Attestation = z.object({
  /** Must be `true`: the person saving confirms they may contact these people for B2B outreach. */
  attest: z.literal(true),
  lawfulBasis: z.enum(['consent', 'legitimate_interest']),
});
export const ImportInput = z
  .object({
    runId: z.uuid().optional(),
    /** Deprecated synonym of `runId`. */
    searchId: z.uuid().optional(),
    resultIds: z.array(z.uuid()).min(1).max(IMPORT_MAX),
    attestation: Attestation,
    /** How the person saving knows these people; without it nothing about how they may be contacted changes. */
    relationship: z.enum(['business_contact', 'knows_me']).optional(),
  })
  .refine((v) => v.runId !== undefined || v.searchId !== undefined, { message: 'give runId', path: ['runId'] })
  .refine((v) => !(v.runId && v.searchId && v.runId !== v.searchId), { message: 'runId and searchId differ', path: ['searchId'] });
export const ImportOutput = SaveOutcomeSchema.extend({
  runId: z.string(),
  /** Deprecated synonym of `runId`. */
  searchId: z.string(),
  /** Version 1 count: how many were saved (new and existing contacts), `saved.length`. */
  imported: z.number().int(),
  /** The version 1 counts, equal to the lengths of `saved`, `skipped` and `failed`; `created` of the saved ones are new in Contacts. */
  counts: z.object({ imported: z.number().int(), created: z.number().int(), skipped: z.number().int(), failed: z.number().int() }),
});

export const RevealInput = z.object({
  searchId: z.uuid(),
  resultIds: z.array(z.uuid()).min(1).max(50).optional(),
  /** How many people will be revealed (what the caller was shown); it must match. */
  confirmRecords: z.number().int().min(1).max(50),
});
export const RevealOutput = z.object({
  searchId: z.string(),
  requested: z.number().int(),
  processed: z.number().int(),
  found: z.number().int(),
  /** People not looked up, because a limit or an empty provider account ended the run: they wait for the next reveal. */
  left: z.number().int(),
});

const PRESET_IDS = APIFY_PRESETS.map((p) => p.id) as [string, ...string[]];
export const SettingsInput = z.object({
  maxRecordsPerRun: z.number().int().min(1).max(5000).optional(),
  /** What one record costs on the person's own plan; null: back to the vendor's price. */
  estimatedCostPerRecordUsd: z.number().min(0).max(10).nullable().optional(),
  /** Which Apify search the Apify option runs: one of the named presets, never a free Actor id. */
  apifyPreset: z.enum(PRESET_IDS).optional(),
  /** The connection to save maxRecordsPerRun / estimatedCostPerRecordUsd on; default: the tool's default provider. apifyPreset always goes to the Apify connection. */
  providerId: ProviderRef.optional(),
});
export const SettingsOutput = z.object({
  maxRecordsPerRun: z.number().int(),
  /** Left out when none is set: then the vendor's own price counts. */
  estimatedCostPerRecordUsd: z.number().optional(),
  apifyPreset: z.string(),
  providerId: z.string(),
  state: z.string(),
});

/** Records fetched per `status` call and the most calls one refresh makes. */
const PAGE = 100;
const MAX_PAGES = 20;
const TERMINAL: Record<string, SearchStatus> = { succeeded: 'succeeded', failed: 'failed', timed_out: 'timed_out', cancelled: 'cancelled' };
const usd = (micros: number): number => micros / 1_000_000;
/** The most people one reveal takes. */
const REVEAL_MAX = 50;
/** The people behind saved results, each once and in the order of the results. */
const peopleOf = (rows: { importedPersonId: string }[]): string[] => [...new Set(rows.map((r) => r.importedPersonId))];
/** Dollars for a screen, rounded up to the cent: a price is never shown lower than it is. */
const usdUp = (micros: number): number => Math.ceil(micros / 10_000) / 100;

/** The Apify search the Apify connection is set to. */
function apifyPresetOf(settings: unknown): string {
  try {
    return presetFor(settings).id;
  } catch {
    return parseSettings(settings).apifyPreset;
  }
}
/** The settings a search at `providerId` is priced with: the price per record of that connection, the Apify search of the Apify one. */
function settingsFor(inst: Install, providerId: string | null): ToolSettings {
  const all = inst.connections;
  if (!all) return inst.settings;
  const isDefault = providerId === null || providerId === inst.providerId;
  return {
    ...inst.settings,
    estimatedCostPerRecordUsd: isDefault ? inst.settings.estimatedCostPerRecordUsd : parseSettings(all[providerId]).estimatedCostPerRecordUsd,
    apifyPreset: APIFY_ID in all ? apifyPresetOf(all[APIFY_ID]) : inst.settings.apifyPreset,
  };
}
/** The most a fetch of `people` people at a search's provider may cost. */
const priceOf = (inst: Install, providerId: string | null, people: number): Price => fetchPrice(providerId, people, settingsFor(inst, providerId));
/** A price as an action's cost estimate. */
const estimateOf = (p: Price): { maxMicros: number; moneyMicros?: number; currency: 'USD'; basis: string } => ({
  maxMicros: p.maxMicros,
  ...(p.moneyMicros !== undefined ? { moneyMicros: p.moneyMicros } : {}),
  currency: 'USD',
  basis: p.basis,
});
/**
 * What moves a running search forward. The tool's refresh job does, about every minute,
 * within the cost confirmed at its start; a person or an assistant may fetch sooner.
 */
export const WHAT_MOVES_IT =
  'it moves on its own about every minute, within the cost confirmed at its start; call b2b_databases.searches.refresh to fetch what the provider has found sooner';

/** The refresh job's queue, and how much one tick does. */
export const REFRESH_QUEUE = 'b2b-databases.refresh';
const TICK_RUNS = 5;
const TICK_STEPS = 4;
/** A fetching mark older than this means the page may have been billed and lost. */
const STALE_FETCH_MS = 5 * 60_000;
/** The `run.finished` state of a finished search (the states that event uses). */
const FINISHED_STATE: Partial<Record<SearchStatus, 'succeeded' | 'failed' | 'cancelled' | 'stopped_at_budget'>> = {
  succeeded: 'succeeded',
  failed: 'failed',
  timed_out: 'failed',
  cancelled: 'cancelled',
  stopped_cost_cap: 'stopped_at_budget',
  stopped_at_budget: 'stopped_at_budget',
};
/** Why a spend refusal stopped a search, by its reason (a static table: never the refusal's own text). */
const BUDGET_STOP: Record<string, string> = {
  exec_budget: 'stopped at the most confirmed for this search',
  approved_max: 'stopped at the most confirmed for this search',
  per_day: "stopped: the workspace's daily spend limit is reached",
  per_month: "stopped: the workspace's monthly spend limit is reached",
  per_hour: "stopped: the workspace's hourly spend limit is reached",
};
/** Left on a running search the job may not spend for (it has no run authority, e.g. started by an older version). */
const NO_AUTHORITY_NOTE = 'this search moves only when b2b_databases.searches.refresh is called';

/** The context a job handler gets from core (`apps/core/src/tools/background.ts` `JobCtx`). */
type JobCtx = ActionCtx & { withRun?<T>(runId: string, fn: (ctx: ActionCtx) => Promise<T>): Promise<T> };
/** A background job, as core reads it from the tool's `jobs` export. */
export interface ToolJob {
  queue: string;
  everyMinutes?: number;
  singleton: boolean;
  restrictOnly?: boolean;
  handler(ctx: ActionCtx, payload: unknown): Promise<void>;
}
const codeOf = (err: unknown): string => String((err as { code?: unknown } | null)?.code ?? '');
const reasonOf = (err: unknown): string => String((err as { details?: { reason?: unknown } } | null)?.details?.reason ?? '');
/**
 * Whether a search's provider answers at once (every `status` call is one request for one page:
 * this tool's own providers built on `searchCapability`). Apify, and any provider of another tool,
 * collect in the background.
 */
const answersAtOnce = (providerId: string | null): boolean =>
  providerId !== null && providerId !== APIFY_ID && (SEARCH_PROVIDER_IDS as readonly string[]).includes(providerId);
/** How a provider bills a count; an unknown or unset provider is treated as metered. */
const countBillingOf = (providerId: string | null): CountBilling => (providerId ? (COUNT_BILLING[providerId] ?? 'metered') : 'metered');

export interface B2bOptions {
  repo?: SearchRepo;
}

export function createTool(o: B2bOptions = {}): ToolDef & {
  jobs: Record<string, ToolJob>;
  /** One job step's page (rows and cursor committed together). */
  refreshStep(ctx: ActionCtx, id: string): Promise<{ done: boolean }>;
  /** The committed fetching mark before that page; false when there is nothing to fetch now. */
  beginStep(ctx: ActionCtx, id: string): Promise<boolean>;
} {
  const repo = o.repo ?? sqlRepo;
  // The router builds each provider's context itself; the argument is ignored.
  const NO_CTX = undefined as never;
  /** The capability; with a provider, only that connected provider (no fallback). */
  const searchCap = (ctx: ActionCtx, source: string, providerId?: string | null) =>
    ctx.capability(SOURCES[source]!.capability, providerId ? { providerId: providerRef(providerId) } : undefined) as unknown as Promise<PeopleSearch>;
  /** How a stored provider id is named to core: this tool's own as `b2b-databases/<id>`. */
  const providerRef = (id: string): string => (id.includes('/') ? id : `${TOOL_ID}/${id}`);
  /** The stored provider id of what answered: bare for this tool's providers, `<toolId>/<id>` for another tool's. */
  const storedProvider = (cap: unknown): string | null => {
    const p = servedProvider(cap);
    if (!p) return null;
    return p.toolId === TOOL_ID ? p.providerId : `${p.toolId}/${p.providerId}`;
  };
  const bare = (id: string): string => (id.startsWith(`${TOOL_ID}/`) ? id.slice(TOOL_ID.length + 1) : id);

  const view = (s: SearchRow, inst: Install): SearchView => {
    const willFetch = Math.min(s.count, s.maxItems ?? inst.settings.maxRecordsPerRun);
    const price = priceOf(inst, s.providerId, willFetch);
    const countBilling = countBillingOf(s.providerId);
    const message =
      s.status === 'counted'
        ? `${s.count.toLocaleString('en-US')} ${s.countExact ? 'people match' : 'people at most (this provider cannot count)'}. Confirm to fetch ${willFetch.toLocaleString('en-US')}; nothing has been fetched or spent yet.`
        : // Nothing moves a running search on a timer; say what does, also next to a note such as "throttled".
          s.status === 'running'
          ? s.error
            ? `${s.error}. To continue, ${WHAT_MOVES_IT}.`
            : `Running, ${s.itemCount.toLocaleString('en-US')} fetched so far: ${WHAT_MOVES_IT}.`
          : s.error ?? `${s.itemCount.toLocaleString('en-US')} fetched`;
    // A page that may have been billed and lost was counted as spent and fetched again.
    const retried =
      s.retryMicros > 0
        ? ` ${usd(s.retryMicros).toFixed(2)} USD of the cost was counted as spent for pages fetched again after an interrupted fetch, so it may be higher than what the provider billed.`
        : '';
    return {
      id: s.id,
      runId: s.id,
      searchId: s.id,
      source: s.source,
      provider: s.providerId,
      filters: s.filters as z.infer<typeof FiltersView>,
      status: s.status,
      count: s.count,
      exact: s.countExact,
      willFetch,
      estimatedCostUsd: usdUp(price.maxMicros),
      countCostUsd: usd(s.countCostMicros),
      countBilling,
      // At a zero price setting a metered count is still shown as not free.
      countCostMicros: countBilling === 'free' ? 0 : Math.max(1, countPrice(s.providerId, settingsFor(inst, s.providerId)).maxMicros),
      fetchMaxMicros: price.maxMicros,
      basis: price.basis,
      fetched: s.itemCount,
      costUsd: usd(s.costMicros),
      capUsd: s.capMicros === null ? null : usd(s.capMicros),
      error: s.error,
      message: message + retried,
      createdAt: s.createdAt,
    };
  };
  const viewOf = async (ctx: ActionCtx, s: SearchRow) => view(s, await repo.install(ctx.tx));

  const resultView = (r: ResultRow) => ({
    id: r.id,
    searchId: r.searchId,
    provider: r.providerId,
    name: r.name,
    title: r.title ?? null,
    company: r.company ?? null,
    domain: r.domain ?? null,
    linkedinUrl: r.linkedinUrl ?? null,
    country: r.country ?? null,
    imported: r.importedPersonId !== null,
    revealed: r.revealedAt !== null,
  });

  const count = defineAction({
    id: 'b2b_databases.count',
    version: 2,
    title: 'Count matching people',
    description:
      'Sizes an audience (titles, seniorities, departments, company domains, industries, employee ranges, countries, keywords) and stores it as a counted search. providerId runs it at one connected provider only (leadocean, apollo, people-data-labs, prospeo, icypeas, lusha, rocketreach, apify, hunter); without it the default connection answers, with fallback. The provider that answered is stored on the search, and search.start fetches at that same provider. A provider that cannot count (rocketreach, apify) stores the most a fetch may take, marked exact: false. Fetches no people. Returns the price first: countCostMicros (the most a count costs at the active provider: 0 when it counts for free) and fetchMaxMicros (the most b2b_databases.search.start may cost for willFetch records). Confirm the count with b2b_databases.search.start. Without a key for the chosen provider it answers needs_key with the provider and its sign-up link.',
    input: CountInput,
    output: SearchView,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: false,
    /**
     * The price of one count at the provider that is asked, 0 where counting is free. Core
     * skips a fallback provider that costs more than this, so a free count never turns into a paid one.
     */
    async estimateCost(ctx, input) {
      const inst = await repo.install(ctx.tx);
      const providerId = input.providerId !== undefined ? bare(input.providerId) : inst.providerId;
      return estimateOf(countPrice(providerId, settingsFor(inst, providerId)));
    },
    async handler(ctx, input) {
      const { source, providerId: asked, ...filters } = input;
      if (!hasCriteria(filters)) throw new ZtrError('invalid_input', 'give at least one filter (a title, country, company domain, ...)');
      const inst = await repo.install(ctx.tx);
      const named = asked !== undefined ? bare(asked) : undefined;
      const cap = await searchCap(ctx, source, named);
      // A provider that cannot size an audience (RocketReach) gets the most a fetch may take,
      // marked as not exact, without a call; so does one that answers "count not available".
      // Apify is still asked (for free): it refuses a search it does not know.
      const upperBound = { count: inst.settings.maxRecordsPerRun, costMicros: 0 };
      let r: { count: number; costMicros: number };
      let notCounted = false;
      if (named !== undefined && COUNT_AVAILABLE[named] === false && named !== APIFY_ID) {
        r = upperBound;
        notCounted = true;
      } else {
        try {
          r = await cap.count(NO_CTX, filters as PeopleSearchFilters);
        } catch (err) {
          const details = (err as { code?: unknown; details?: { countAvailable?: unknown } } | null) ?? null;
          if (details?.code !== 'unavailable' || details.details?.countAvailable !== false) throw err;
          r = upperBound;
          notCounted = true;
        }
      }
      const providerId = storedProvider(cap) ?? named ?? inst.providerId;
      if (providerId === APIFY_ID) {
        r = { ...r, count: upperBound.count };
        notCounted = true;
      }
      const row = await repo.createSearch(ctx.tx, {
        source,
        providerId,
        filters: filters as PeopleSearchFilters,
        count: r.count,
        countExact: notCounted ? false : providerId ? (COUNT_EXACT[providerId] ?? true) : true,
        countCostMicros: Math.max(0, Math.round(r.costMicros) || 0),
        now: ctx.now(),
      });
      await ctx.emit('b2b_databases.counted', { searchId: row.id, count: row.count, source });
      return view(row, inst);
    },
  });

  /** What `search.start` fetches: the count, capped by `limit` and the maxRecordsPerRun setting. */
  const fetchLimit = (s: SearchRow, input: { limit?: number | undefined }, settings: ToolSettings): number =>
    Math.min(s.count, input.limit ?? Infinity, settings.maxRecordsPerRun);

  const start = defineAction({
    id: 'b2b_databases.search.start',
    version: 1,
    title: 'Fetch the counted people',
    description:
      'Fetches the people of a counted search, after the caller confirms the count (confirmedCount, or confirmCount, must equal the count shown). Spends provider credit, at most the maxRecordsPerRun setting, and stops at the cost cap. A search can be started once. A provider that answers at once returns with its people fetched (up to 2,000 in this call; more, or a throttled page, leaves it running); one that collects in the background (apify) stays running. A running search moves on its own about every minute, or sooner when b2b_databases.searches.refresh is called.',
    input: StartInput,
    output: SearchView,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: false,
    /** The started search is a run; core records its authority (this execution's maximum) and the refresh job spends from it. */
    opensRun: (out) => (out.status === 'counted' ? null : { runId: out.id }),
    /** For the approval ticket: the most the people it would fetch cost at the search's provider (as estimatedCostUsd). */
    async estimateCost(ctx, input) {
      const s = await repo.getSearch(ctx.tx, input.searchId);
      if (!s) throw new ZtrError('not_found', `search "${input.searchId}" not found`);
      const inst = await repo.install(ctx.tx);
      return estimateOf(priceOf(inst, s.providerId, Math.max(0, fetchLimit(s, input, inst.settings))));
    },
    async handler(ctx, input) {
      const s = await repo.getSearch(ctx.tx, input.searchId, true);
      if (!s) throw new ZtrError('not_found', `search "${input.searchId}" not found`);
      if (s.status !== 'counted') throw new ZtrError('conflict', 'this search was already started; count again to fetch another audience');
      const confirmed = confirmedOf(input);
      if (confirmed !== s.count) {
        throw new ZtrError('invalid_input', `the count is ${s.count}, not ${confirmed}: confirm the count shown before anything is fetched`, { count: s.count });
      }
      if (s.count === 0) throw new ZtrError('invalid_input', 'nobody matches this search; widen the filters');
      const inst = await repo.install(ctx.tx);
      let limit = fetchLimit(s, input, inst.settings);
      // An approved run fetches no more than the approved maximum buys at today's price (settings
      // may have changed since the ticket), and its cost cap is never above that maximum.
      const approvedMax = ctx.approvedMaxMicros;
      if (approvedMax !== undefined) {
        limit = affordablePeople(s.providerId, limit, approvedMax, settingsFor(inst, s.providerId));
        if (limit < 1) {
          throw new ZtrError('conflict', 'the approved maximum does not cover one record at the current price; count again and ask for a new approval', {
            approvedMaxMicros: approvedMax,
            perRecordMicros: priceOf(inst, s.providerId, 1).maxMicros,
          });
        }
      }
      const { maxMicros } = priceOf(inst, s.providerId, limit);
      const capMicros = maxMicros > 0 ? maxMicros * 2 : null;
      // The fetch runs at the provider that counted (no fallback: another provider's people would not be the ones counted).
      const cap = await searchCap(ctx, s.source, s.providerId);
      // The approved maximum travels to the provider as a hard limit where it has one (Apify's
      // maxTotalChargeUsd); a provider without one ignores it and stays bounded by `limit` records. An
      // Apify search always gets one: what it may cost at most, also when nobody had to approve it.
      const chargeMicros = s.providerId === APIFY_ID && maxMicros > 0 ? Math.min(approvedMax ?? maxMicros, maxMicros) : approvedMax;
      const startOpts: { idempotencyKey: string; maxCostUsd?: number } = {
        idempotencyKey: ctx.idempotencyKey ?? s.id,
        ...(chargeMicros !== undefined && chargeMicros > 0 ? { maxCostUsd: chargeMicros / 1_000_000 } : {}),
      };
      const started = await cap.start(NO_CTX, { ...s.filters, limit }, startOpts);
      const ok = await repo.markStarted(ctx.tx, s.id, {
        externalId: started.externalId,
        maxItems: limit,
        confirmedCount: confirmed,
        capMicros: approvedMax !== undefined ? Math.min(capMicros ?? approvedMax, approvedMax) : capMicros,
        now: ctx.now(),
      });
      if (!ok) throw new ZtrError('conflict', 'this search was already started');
      await ctx.emit('b2b_databases.search_started', { searchId: s.id, limit, count: s.count });
      // A provider that answers at once (RocketReach, Prospeo, Hunter, ...) needs no second
      // step: page the people in once now, inside the same cost cap. A provider that collects in
      // the background (Apify) is not asked: it has found nothing yet, and a slow answer from it
      // would hold this transaction open after a start that cannot be repeated.
      if (!answersAtOnce(s.providerId)) return view((await repo.getSearch(ctx.tx, s.id))!, inst);
      // A failure here must not fail the start: it runs in a savepoint (a failed statement cannot
      // poison this transaction), the search stays running and carries the reason.
      try {
        return view(await ctx.tx.transaction(async () => refresh(ctx, s.id)), inst);
      } catch (err) {
        const why = String((err as { message?: unknown } | null)?.message ?? 'error').replace(/[.\s]+$/, '').slice(0, 200);
        const row = (await repo.getSearch(ctx.tx, s.id))!;
        const error = `the search started, but the first fetch did not finish (${why})`;
        await repo.updateSearch(ctx.tx, s.id, { status: 'running', costMicros: row.costMicros, nextOffset: row.nextOffset, itemCount: row.itemCount, error, updatedAt: ctx.now() });
        return view({ ...row, error }, inst);
      }
    },
  });

  /** What a search's next step has so far: applied to the row when the step commits. */
  interface Acc {
    status: SearchStatus;
    costMicros: number;
    nextOffset: number;
    itemCount: number;
    retryMicros: number;
    error: string | null;
  }
  const accOf = (s: SearchRow): Acc => ({ status: 'running', costMicros: s.costMicros, nextOffset: s.nextOffset, itemCount: s.itemCount, retryMicros: s.retryMicros, error: null });

  /** The people the next page asks for: never more than the confirmed number leaves. */
  const pageSize = (s: SearchRow, offset: number): number => (s.maxItems === null ? PAGE : Math.min(PAGE, Math.max(0, s.maxItems - offset)));
  /** The price of the page at `s`'s cursor. */
  const pagePriceOf = (s: SearchRow, inst: Install): number => priceOf(inst, s.providerId, pageSize(s, s.nextOffset)).maxMicros;

  /**
   * A fetching mark older than five minutes means its page may have been billed and its rows
   * lost (a crash between the vendor call and the commit). The page is counted as spent (the search's
   * cost may then be higher than the bill, never lower) and is fetched again. Returns the new totals, or
   * null when there is no such mark.
   */
  const staleCharge = async (ctx: ActionCtx, s: SearchRow): Promise<{ costMicros: number; retryMicros: number } | null> => {
    if (s.fetchingAt === null || ctx.now().getTime() - s.fetchingAt.getTime() < STALE_FETCH_MS) return null;
    const price = pagePriceOf(s, await repo.install(ctx.tx));
    return { costMicros: s.costMicros + price, retryMicros: s.retryMicros + price };
  };

  /**
   * One provider page of a running search, applied to `acc`. 'more' when another page may follow now.
   * A spend refusal (the run's confirmed maximum, a workspace cap) stops the search at its budget; a
   * failure of a later page keeps what was stored. With `rethrow`, any other failure is thrown (the
   * first page of a person's refresh); otherwise it is noted on the search, which stays running.
   */
  async function fetchPage(ctx: ActionCtx, s: SearchRow, cap: PeopleSearch, acc: Acc, o: { rethrow: boolean; job: boolean }): Promise<'more' | 'stop'> {
    let r: Awaited<ReturnType<PeopleSearch['status']>>;
    try {
      r = await cap.status(NO_CTX, s.externalId!, { offset: acc.nextOffset, limit: pageSize(s, acc.nextOffset) });
    } catch (err) {
      const code = codeOf(err);
      if (code === 'throttled' || code === 'unavailable') {
        acc.error = `${code}: try again shortly`;
        return 'stop';
      }
      if (code === 'not_found') {
        acc.status = 'failed';
        acc.error = 'the provider no longer knows this search';
        return 'stop';
      }
      if (code === 'budget_exceeded' || code === 'quota_exhausted') {
        const reason = reasonOf(err);
        // The vendor's own account is empty: no limit here stopped it, and only the person can go on there.
        if (code === 'quota_exhausted' && reason.startsWith('provider_')) {
          const why = String((err as { message?: unknown }).message ?? reason).replace(/[.\s]+$/, '').slice(0, 300);
          acc.status = 'failed';
          acc.error = acc.itemCount > 0 ? `${why}; the ${acc.itemCount.toLocaleString('en-US')} people fetched so far are kept` : why;
          return 'stop';
        }
        // A job tick of a run core holds no authority for: nothing was spent; a person moves it.
        if (o.job && code === 'budget_exceeded' && reason === 'exec_budget' && /no execution budget|no authority/.test(String((err as Error).message))) {
          acc.error = NO_AUTHORITY_NOTE;
          return 'stop';
        }
        acc.status = 'stopped_at_budget';
        acc.error = `${BUDGET_STOP[reason] ?? 'stopped: a spend limit is reached'}; the ${acc.itemCount.toLocaleString('en-US')} people fetched so far are kept`;
        await cap.cancel(NO_CTX, s.externalId!).catch(() => {
          acc.error += ' (cancelling at the provider failed; check the provider account)';
        });
        return 'stop';
      }
      if (!o.rethrow) {
        const why = String((err as { message?: unknown } | null)?.message ?? code).replace(/[.\s]+$/, '').slice(0, 200);
        acc.error = `the fetch stopped after ${acc.itemCount.toLocaleString('en-US')} people (${why}); they are kept`;
        return 'stop';
      }
      throw err;
    }
    acc.itemCount += await repo.addResults(ctx.tx, s.id, r.items, s.providerId);
    const advanced = Math.max(0, r.nextOffset - acc.nextOffset);
    acc.nextOffset = Math.max(acc.nextOffset, r.nextOffset);
    // This tool's own providers report what the page cost (`cumulative: false`); another reports the search's
    // cost so far, and pages counted again after a lost fetch come on top.
    const cost = Math.round(r.costMicros) || 0;
    acc.costMicros = (r as { cumulative?: boolean }).cumulative === false ? acc.costMicros + cost : Math.max(acc.costMicros, cost + acc.retryMicros);
    const terminal = TERMINAL[r.state];
    // Drained: the provider has nothing more now. A search that reached its fetch limit is drained too,
    // so a full last page does not cost one more (paid, possibly refused) call to find that out.
    const drained = advanced < PAGE || (s.maxItems !== null && acc.nextOffset >= s.maxItems);
    if (!terminal && s.capMicros !== null && acc.costMicros > s.capMicros) {
      acc.status = 'stopped_cost_cap';
      acc.error = `stopped: the search cost more than the limit of ${usd(s.capMicros).toFixed(2)} USD; the people fetched so far are kept`;
      await cap.cancel(NO_CTX, s.externalId!).catch(() => {
        acc.error += ' (cancelling at the provider failed; check the provider account)';
      });
      return 'stop';
    }
    if (terminal && drained) {
      acc.status = terminal;
      if (r.error) acc.error = r.error.message.slice(0, 500);
      return 'stop';
    }
    return drained ? 'stop' : 'more';
  }

  /**
   * Commits a step: the rows were added in this transaction, the cursor, cost and status go with them and
   * the fetching mark is cleared. `run.finished` is emitted only when this update moved the search out of
   * `running` (the guard and the event share the transaction, so it is emitted once).
   */
  async function commitStep(ctx: ActionCtx, s: SearchRow, acc: Acc): Promise<SearchRow> {
    const now = ctx.now();
    const moved = await repo.updateSearch(ctx.tx, s.id, { ...acc, updatedAt: now }, { fromRunning: true });
    const finished = FINISHED_STATE[acc.status];
    if (moved && finished) {
      await ctx.emit('run.finished', { toolId: TOOL_ID, runId: s.id, kind: 'prospecting', found: acc.itemCount, state: finished });
    }
    return { ...s, ...acc, fetchingAt: null, fetchingOffset: null, updatedAt: now };
  }

  /**
   * A person's (or an assistant's) refresh, and the first fetch of a start: up to MAX_PAGES pages in this
   * one transaction; past the cost cap or a spend refusal the fetch stops and the rows so far stay.
   * A page that fails after earlier pages of this call were stored does not throw: those pages are
   * billed, so they are kept (rows, offset, cost), the search stays running and carries the reason.
   */
  async function refresh(ctx: ActionCtx, searchId: string): Promise<SearchRow> {
    const s = await repo.getSearch(ctx.tx, searchId, true);
    if (!s) throw new ZtrError('not_found', `search "${searchId}" not found`);
    if (s.status !== 'running' || !s.externalId) return s;
    const acc = accOf(s);
    const charged = await staleCharge(ctx, s);
    if (charged) Object.assign(acc, charged);
    const cap = await searchCap(ctx, s.source);
    for (let page = 0; page < MAX_PAGES; page++) {
      if ((await fetchPage(ctx, s, cap, acc, { rethrow: page === 0, job: false })) === 'stop') break;
    }
    return commitStep(ctx, s, acc);
  }

  /**
   * First half of a job step (its own committed transaction): whether the search has a page to
   * fetch now. Before a page whose vendor call bills again when repeated (a provider that answers at once),
   * the search is marked as fetching at its cursor, and that mark is committed before the call. A fresh
   * mark means another fetch of the page is under way: skip. A stale one is charged (`staleCharge`).
   */
  async function beginStep(ctx: ActionCtx, id: string): Promise<boolean> {
    const s = await repo.getSearch(ctx.tx, id, true);
    if (!s || s.status !== 'running' || !s.externalId) return false;
    if (!answersAtOnce(s.providerId)) return true;
    const charged = await staleCharge(ctx, s);
    if (s.fetchingAt !== null && !charged) return false;
    await repo.markFetching(ctx.tx, s.id, { offset: s.nextOffset, now: ctx.now(), ...(charged ?? {}) });
    return true;
  }

  /**
   * Second half of a job step: at most one provider page, its rows committed together with the
   * cursor (the transaction `withRun` gives). `done` when nothing more should be fetched this tick.
   */
  async function refreshStep(ctx: ActionCtx, id: string): Promise<{ done: boolean }> {
    const s = await repo.getSearch(ctx.tx, id, true);
    if (!s || s.status !== 'running' || !s.externalId) return { done: true };
    const acc = accOf(s);
    const cap = await searchCap(ctx, s.source);
    const next = await fetchPage(ctx, s, cap, acc, { rethrow: false, job: true });
    await commitStep(ctx, s, acc);
    return { done: next === 'stop' || acc.status !== 'running' };
  }

  /**
   * One tick of the refresh job. Up to TICK_RUNS running searches, least recently moved first,
   * up to TICK_STEPS pages each, every step inside `withRun` (the run's authority: what its start
   * confirmed). A failing run does not stop the others; the first failure fails the job afterwards.
   */
  async function tick(ctx: JobCtx): Promise<void> {
    const withRun = ctx.withRun?.bind(ctx);
    if (!withRun) return; // an older core: a job outside withRun may make no priced call
    const runs = await repo.activeRuns(ctx.tx, TICK_RUNS);
    let failure: unknown = undefined;
    for (const run of runs) {
      try {
        for (let i = 0; i < TICK_STEPS; i++) {
          if (!(await withRun(run.id, (c) => beginStep(c, run.id)))) break;
          if ((await withRun(run.id, (c) => refreshStep(c, run.id))).done) break;
        }
      } catch (err) {
        failure ??= err;
      }
    }
    if (failure !== undefined) throw failure;
  }

  const refreshAction = defineAction({
    id: 'b2b_databases.searches.refresh',
    version: 2,
    title: 'Fetch new results',
    description:
      "Pages the people a started search has found so far into the results table. Spends provider credit, at most what the search's cost cap has left (its estimate). Stops a search that cost more than its cap and keeps what was fetched.",
    input: RefreshInput,
    output: SearchView,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: true,
    /** A refresh spends from the run its start opened (shared with the job's ticks). */
    usesRun: (input) => ({ runId: (input.searchId ?? input.runId)! }),
    /**
     * The most this refresh may spend: what the running search's cost cap has left (a search
     * without a cap: the people still to fetch at its provider's price). A search that is not
     * running fetches nothing and costs nothing. Each page is reserved inside this estimate.
     */
    async estimateCost(ctx, input) {
      const id = (input.searchId ?? input.runId)!;
      const s = await repo.getSearch(ctx.tx, id);
      if (!s) throw new ZtrError('not_found', `search "${id}" not found`);
      const inst = await repo.install(ctx.tx);
      const running = s.status === 'running' && s.externalId !== null;
      const left = !running
        ? 0
        : s.capMicros !== null
          ? Math.max(0, s.capMicros - s.costMicros)
          : priceOf(inst, s.providerId, Math.max(0, (s.maxItems ?? 0) - s.itemCount)).maxMicros;
      const billing = BILLING[s.providerId ?? ''];
      return {
        maxMicros: left,
        ...(billing === 'credits' || billing === 'none' ? { moneyMicros: 0 } : {}),
        currency: 'USD',
        basis: running ? `what the search's cost limit has left, ${usd(left).toFixed(2)} USD` : 'the search is not running: nothing to fetch',
      };
    },
    async handler(ctx, input) {
      return viewOf(ctx, await refresh(ctx, (input.searchId ?? input.runId)!));
    },
  });

  /** A started search as a prospecting run; null for a counted one (nothing fetched yet). */
  const runOf = (s: SearchRow): z.infer<typeof RunItem> | null => {
    if (s.status === 'counted') return null;
    const f = s.filters;
    const what = [f.titles?.join(', '), f.keywords, f.companyDomains?.join(', '), f.industries?.join(', ')].find((x) => x !== undefined && x !== '');
    const where = f.countries?.join(', ');
    return {
      runId: s.id,
      title: [what ?? 'People search', where ? `in ${where}` : undefined].filter((x) => x !== undefined).join(' '),
      state: s.status === 'stopped_cost_cap' ? 'cancelled' : s.status === 'stopped_at_budget' ? 'succeeded' : s.status,
      found: s.itemCount,
      createdAt: s.createdAt,
      provider: s.providerId,
      ...(s.status === 'stopped_at_budget' || s.status === 'stopped_cost_cap' ? { stoppedAtBudget: true as const } : {}),
    };
  };

  const searchesList = defineAction({
    id: 'b2b_databases.searches.list',
    version: 1,
    title: 'Searches',
    description:
      'Lists counted and started searches, newest first, with the count, what was fetched and what it cost. A running search moves on its own about every minute, or sooner when b2b_databases.searches.refresh is called. `runs` lists the started ones as prospecting runs (runId, title, state, found, provider).',
    input: SearchesListInput,
    output: SearchesListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const inst = await repo.install(ctx.tx);
      const rows = await repo.listSearches(ctx.tx, input.limit);
      return {
        searches: rows.map((s) => view(s, inst)),
        runs: rows.map(runOf).filter((r): r is z.infer<typeof RunItem> => r !== null),
      };
    },
  });

  const prospectRow = (r: ResultRow): ProspectRow => ({
    resultId: r.id,
    kind: 'person',
    title: r.name,
    subtitle: [r.title, r.company].filter((x) => x !== undefined && x !== '').join(' at ') || null,
    savedAs: r.importedPersonId !== null ? { kind: 'person', id: r.importedPersonId } : null,
    facts: {
      title: r.title ?? null,
      company: r.company ?? null,
      domain: r.domain ?? null,
      linkedinUrl: r.linkedinUrl ?? null,
      country: r.country ?? null,
      /** The provider that found this person (the Prospecting page's "From" column). */
      provider: r.providerId ?? null,
    },
  });

  const resultsList = defineAction({
    id: 'b2b_databases.results.list',
    version: 2,
    title: 'Found people',
    description:
      'Lists the people fetched by a search (runId; without it the latest of all searches) as prospecting rows, with the person each was saved as (savedAs). Page with nextCursor. `results` repeats them in the version 1 shape.',
    input: ResultsListInput,
    output: ResultsListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const searchId = input.runId ?? input.searchId;
      const offset = input.cursor ? Number(input.cursor) : 0;
      // One extra row tells whether another page follows.
      const rows = await repo.listResults(ctx.tx, { searchId, limit: input.limit + 1, offset });
      const page = rows.slice(0, input.limit);
      return {
        rows: page.map(prospectRow),
        nextCursor: rows.length > input.limit ? String(offset + input.limit) : null,
        results: page.map(resultView),
      };
    },
  });

  const resultsImport = defineAction({
    id: 'b2b_databases.results.import',
    version: 2,
    title: 'Save people to Contacts',
    description:
      'Saves the chosen results of a search (runId, 1-500 resultIds) to Contacts with their title and company, each recording the search it came from (people.list with sourceRun finds them). The caller attests the right to contact them for B2B outreach with a lawful basis (attestation: attest true, lawful basis), stored with each saved row. Ask the user how they know these people (relationship): business_contact allows campaigns to them, knows_me means the user writes to them by hand; never guess it. Returns what happened to each result: saved (created false when the person was already in Contacts), skipped or failed with a reason. Reveals no contact details: that is b2b_databases.contacts.reveal.',
    input: ImportInput,
    output: ImportOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: false,
    async handler(ctx, input) {
      const runId = (input.runId ?? input.searchId)!;
      const s = await repo.getSearch(ctx.tx, runId);
      if (!s) throw new ZtrError('not_found', `search "${runId}" not found`);
      const ids = [...new Set(input.resultIds)];
      const found = new Map((await repo.resultsByIds(ctx.tx, runId, ids)).map((r) => [r.id, r]));
      const attestation = {
        rights: 'provider_licensed' as const,
        lawfulBasis: input.attestation.lawfulBasis,
        attestedBy: ctx.principal.id,
        attestedAt: ctx.now().toISOString(),
        source: TOOL_ID,
        provider: s.providerId,
      };
      const out: SaveOutcome = { saved: [], skipped: [], failed: [] };
      const { relationship } = input;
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
        if (!r.name.trim()) {
          out.skipped.push({ resultId: id, reason: 'the provider gave no name for this person' });
          continue;
        }
        if (!r.linkedinUrl && !r.domain) {
          out.skipped.push({ resultId: id, reason: 'no LinkedIn profile or company website to identify this person by' });
          continue;
        }
        const [firstName, ...rest] = r.name.trim().split(/\s+/);
        try {
          const res = await ctx.run<unknown, { personId: string; created: boolean }>('people.create', {
            ...(r.title ? { title: r.title } : {}),
            ...(r.country && r.country.length === 2 ? { defaultCountry: r.country } : {}),
            ...(r.company || r.domain ? { organization: { ...(r.company ? { name: r.company } : {}), ...(r.domain ? { domain: r.domain } : {}) } } : {}),
            // Core's person field keys (as CSV import writes them): `name` is the shown name, `first_name` fills `{{first_name}}`.
            fields: {
              source: TOOL_ID,
              name: r.name,
              first_name: firstName,
              ...(rest.length > 0 ? { last_name: rest.join(' ') } : {}),
              ...(r.linkedinUrl ? { linkedin_url: r.linkedinUrl } : {}),
              // The person's own country (`defaultCountry` only reads phone numbers).
              ...(r.country && r.country.length === 2 ? { country: r.country } : {}),
            },
            ...(relationship ? { relationship } : {}),
            source: { toolId: TOOL_ID, sourceId: SOURCE_ID, runId, resultId: r.id, rights: 'provider_licensed' },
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
      const counts = { imported: out.saved.length, created: out.saved.filter((x) => x.created).length, skipped: out.skipped.length, failed: out.failed.length };
      await ctx.emit('b2b_databases.imported', { searchId: runId, ...counts, rights: 'provider_licensed' });
      return { ...out, runId, searchId: runId, imported: counts.imported, counts };
    },
  });

  const reveal = defineAction({
    id: 'b2b_databases.contacts.reveal',
    version: 1,
    title: 'Reveal contact details',
    description:
      'A separate paid step: finds the email and phone of imported people through the enrichment tool (person.enrich@1), which checks budgets and the gate itself. confirmRecords must equal the number of people about to be revealed. left counts the people a limit or an empty provider account kept from being looked up: call again for them.',
    input: RevealInput,
    output: RevealOutput,
    effects: ['write', 'spend', 'discloses_pii'],
    permissions: ['people:write'],
    idempotent: false,
    /** For the approval ticket: the most the enrichment tool can take for these people. Without that tool there is no estimate. */
    async estimateCost(ctx, input) {
      const personIds = peopleOf(await repo.toReveal(ctx.tx, input.searchId, input.resultIds, REVEAL_MAX));
      if (personIds.length === 0) return { maxMicros: 0, moneyMicros: 0, currency: 'USD', basis: 'nobody is waiting for a reveal' };
      const p = await ctx.run<unknown, { maxMicros: number; moneyMicros: number; basis: string }>('enrichment.bulk_preview', { target: { personIds }, inPlace: true });
      return { maxMicros: p.maxMicros, moneyMicros: p.moneyMicros, currency: 'USD', basis: p.basis };
    },
    async handler(ctx, input) {
      const s = await repo.getSearch(ctx.tx, input.searchId);
      if (!s) throw new ZtrError('not_found', `search "${input.searchId}" not found`);
      const rows = await repo.toReveal(ctx.tx, input.searchId, input.resultIds, REVEAL_MAX);
      if (rows.length === 0) throw new ZtrError('invalid_input', 'no imported people are waiting for a reveal; import them first');
      if (rows.length !== input.confirmRecords) {
        throw new ZtrError('invalid_input', `${rows.length} people would be revealed, not ${input.confirmRecords}: confirm the number shown`, { records: rows.length });
      }
      const personIds = peopleOf(rows);
      let out: { processed?: number; found?: number; failed?: number; stopped?: string | null; left?: number };
      try {
        out = await ctx.run<unknown, typeof out>('enrichment.enrich_bulk', { personIds });
      } catch (err) {
        const code = String((err as { code?: unknown } | null)?.code ?? '');
        if (code === 'not_found' || code === 'tool_inactive') {
          throw new ZtrError('unavailable', 'revealing contact details uses the enrichment tool: turn it on (and give it a key) first');
        }
        throw err;
      }
      // The run takes people in the order given. Those it did not get to stay open for the next reveal; an
      // enrichment tool from before 1.3.0 does not count them, only that it stopped.
      const left = out.left ?? (out.stopped ? personIds.length - (out.processed ?? 0) - (out.failed ?? 0) : 0);
      const reached = new Set(personIds.slice(0, personIds.length - left));
      const done = rows.filter((r) => reached.has(r.importedPersonId));
      await repo.markRevealed(ctx.tx, done.map((r) => r.id), ctx.now());
      await ctx.emit('b2b_databases.revealed', { searchId: input.searchId, records: done.length });
      return { searchId: input.searchId, requested: rows.length, processed: out.processed ?? rows.length, found: out.found ?? 0, left: rows.length - done.length };
    },
  });

  const settingsUpdate = defineAction({
    id: 'b2b_databases.settings.update',
    version: 1,
    title: 'B2B databases settings',
    description:
      'Saves the tool settings (most records per search, your own price per record, which Apify preset the Apify option runs). ' +
      'maxRecordsPerRun and estimatedCostPerRecordUsd are saved on providerId, else the default provider. apifyPreset is always saved on the Apify connection: ' +
      'given alone it needs that connection (connect Apify first with tools.connect); next to other fields it is left out while Apify is not connected. This action never connects a provider.',
    input: SettingsInput,
    output: SettingsOutput,
    effects: ['admin'],
    permissions: ['modules:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const inst = await repo.install(ctx.tx);
      if (!inst.providerId) throw new ZtrError('invalid_input', 'choose a provider with tools.configure first');
      const others = input.maxRecordsPerRun !== undefined || input.estimatedCostPerRecordUsd !== undefined;
      const named = input.providerId !== undefined ? bare(input.providerId) : null;
      if (named !== null && input.apifyPreset !== undefined && !others && named !== APIFY_ID) {
        throw new ZtrError('invalid_input', `apifyPreset is a setting of the Apify connection, not of "${named}"`, { fields: ['apifyPreset', 'providerId'] });
      }
      // Where the settings go: the named provider, else the default; only a preset goes to Apify.
      const target = named ?? (others || input.apifyPreset === undefined ? inst.providerId : APIFY_ID);
      // A price per record belongs to one connection: the given one goes to the target, another connection keeps its own.
      const stored = (providerId: string) => {
        const given = providerId === target ? input.estimatedCostPerRecordUsd : undefined;
        const price = given !== undefined ? given : settingsFor(inst, providerId).estimatedCostPerRecordUsd;
        return {
          maxRecordsPerRun: input.maxRecordsPerRun ?? inst.settings.maxRecordsPerRun,
          ...(price !== null ? { estimatedCostPerRecordUsd: price } : {}),
          apifyPreset: providerId === APIFY_ID ? (input.apifyPreset ?? settingsFor(inst, providerId).apifyPreset) : inst.settings.apifyPreset,
        };
      };
      let saves: { providerId: string; settings: ReturnType<typeof stored> }[] = [{ providerId: target, settings: stored(target) }];
      const presetElsewhere = input.apifyPreset !== undefined && target !== APIFY_ID;
      if (presetElsewhere) saves.push({ providerId: APIFY_ID, settings: stored(APIFY_ID) });
      // A connection other than the default is only updated, never created here.
      if (saves.some((x) => x.providerId !== inst.providerId)) {
        const st = await ctx.run<unknown, { connections?: { providerId: string }[] }>('tools.status', { id: TOOL_ID });
        const connected = new Set((st.connections ?? []).map((c) => c.providerId));
        // The settings form always sends a preset: next to other fields it only applies where Apify is connected.
        if (presetElsewhere && !connected.has(APIFY_ID)) saves = saves.filter((x) => x.providerId !== APIFY_ID);
        const missing = saves.find((x) => x.providerId !== inst.providerId && !connected.has(x.providerId));
        if (missing) {
          throw new ZtrError('invalid_input', `"${missing.providerId}" is not connected: connect it first with tools.connect`, {
            providerId: missing.providerId,
            hint: `tools.connect with { "id": "${TOOL_ID}", "providerId": "${missing.providerId}" }`,
          });
        }
      }
      let state = '';
      for (const x of saves) {
        // The default connection is saved through tools.configure (as before); another connection
        // through tools.connect, which keeps the default as it is.
        const v =
          x.providerId === inst.providerId
            ? await ctx.run<unknown, { state: string }>('tools.configure', { id: TOOL_ID, providerId: x.providerId, settings: x.settings })
            : await ctx.run<unknown, { state: string }>('tools.connect', { id: TOOL_ID, providerId: x.providerId, settings: x.settings });
        if (x.providerId === target) state = v.state;
      }
      const presetSaved = saves.some((x) => x.providerId === APIFY_ID) && input.apifyPreset !== undefined;
      return { ...saves[0]!.settings, apifyPreset: presetSaved ? input.apifyPreset! : saves[0]!.settings.apifyPreset, providerId: target, state };
    },
  });

  /** The refresh job (core runs it every minute per workspace where the tool is active, never while it is paused). */
  const jobs: Record<string, ToolJob> = {
    [REFRESH_QUEUE]: {
      queue: REFRESH_QUEUE,
      everyMinutes: 1,
      singleton: true,
      async handler(ctx) {
        await tick(ctx as JobCtx);
      },
    },
  };

  const tool = defineTool({
    actions: [count, start, refreshAction, searchesList, resultsList, resultsImport, reveal, settingsUpdate],
    providers: practiceProviders(TOOL_ID, createProviders()),
    // Privacy: a person's imported rows join their export; erasure scrubs them (the rows stay for counts).
    async exportPerson(ctx: ActionCtx, personId: string) {
      return { rows: await exportPersonRows(ctx.tx, personId) };
    },
    async purgePerson(ctx: ActionCtx, personId: string) {
      return erasePersonRows(ctx.tx, personId) as unknown as void;
    },
  });
  return Object.assign(tool, { jobs, refreshStep, beginStep });
}

export default createTool();
