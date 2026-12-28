// Local leads (Google Maps) tool (`source-google-maps`, provides `lead.source@1`). Providers:
// `apify` (recommended, Actor compass/crawler-google-places), `outscraper` and `serpapi`. A search
// starts a run through the capability router, `runs.refresh` pages its places into
// `tool_source_google_maps.place` and stops a run that has cost more than `maxCostUsdPerRun`
// (keeping the places already fetched). `places.import` saves the chosen places as companies after
// a source-rights attestation.
//
// The tool is the `gmaps` prospecting source (manifest `prospecting.sources`): start is `search`,
// runs is `runs.list`, results is `places.list` and save is `places.import`; there is no count step.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ProspectRowSchema,
  SaveOutcomeSchema,
  ZtrError,
  defineAction,
  defineTool,
  type ActionCtx,
  type AsyncCapability,
  type LeadSourceInput,
  type LeadSourceItem,
  type ProspectRow,
  type SaveOutcome,
  type ToolDef,
} from '@ztr/sdk';
import { createApifyProvider } from './apify.js';
import { APIFY_MIN_USD, BILLING, PAGE_PRICE_MICROS } from './common.js';
import { createOutscraperProvider } from './outscraper.js';
import { createSerpapiProvider } from './serpapi.js';
import { erasePersonRows, exportPersonRows, sqlRepo, type PlaceRow, type RunRow, type RunStatus, type SourceRepo } from './repo.js';

export { createApifyProvider, mapInput as apifyMapInput, mapItem as apifyMapItem, ACTOR_ID } from './apify.js';
export { createOutscraperProvider, outscraperLeadSource } from './outscraper.js';
export { createSerpapiProvider, serpapiLeadSource } from './serpapi.js';
export type { SourceRepo } from './repo.js';

export const TOOL_ID = 'source-google-maps';
/** The prospecting source this tool declares (`prospecting.sources[].id`). */
export const SOURCE_ID = 'gmaps';

type LeadSource = AsyncCapability<LeadSourceInput, LeadSourceItem>;

const RunStatusEnum = z.enum(['running', 'succeeded', 'failed', 'timed_out', 'cancelled', 'stopped_cost_cap']);
export const RunView = z.object({
  id: z.string(),
  /** The prospecting run fields: the same id, a title, the job state and how many places were found. */
  runId: z.string(),
  title: z.string(),
  state: z.enum(['queued', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled']),
  found: z.number().int(),
  /** Set when the run stopped at its confirmed maximum or a spend cap (`state` then reads `cancelled`). */
  stoppedAtBudget: z.literal(true).optional(),
  status: RunStatusEnum,
  query: z.string(),
  location: z.string().nullable(),
  maxItems: z.number().int(),
  itemCount: z.number().int(),
  costUsd: z.number(),
  capUsd: z.number().nullable(),
  error: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type RunView = z.infer<typeof RunView>;

export const SearchInput = z.object({
  query: z.string().trim().min(1).max(300),
  location: z.string().trim().min(1).max(300).optional(),
  limit: z.number().int().min(1).max(500).default(50),
  /** The most this search may cost, in USD; default, and never above, the tool's `maxCostUsdPerRun` setting. */
  maxCostUsd: z.number().min(0.01).max(10_000).optional(),
});
export const SearchOutput = RunView;

export const RefreshInput = z.object({ runId: z.uuid() });
export const RunsListInput = z.object({ limit: z.number().int().min(1).max(200).default(50) });
export const RunsListOutput = z.object({ runs: z.array(RunView) });

const PlaceView = z.object({
  id: z.string(),
  runId: z.string(),
  name: z.string(),
  website: z.string().nullable(),
  phone: z.string().nullable(),
  address: z.string().nullable(),
  country: z.string().nullable(),
  imported: z.boolean(),
});
export const PlacesListInput = z.object({
  /** The run whose places to list; without it, the latest places of all runs. */
  runId: z.uuid().optional(),
  /** `nextCursor` of the previous page. */
  cursor: z.string().regex(/^\d{1,7}$/).optional(),
  limit: z.number().int().min(1).max(500).default(200),
});
export const PlacesListOutput = z.object({
  /** The places as prospecting rows; `savedAs` is the company (or, for older saves, the person) a place was saved as. */
  rows: z.array(ProspectRowSchema),
  nextCursor: z.string().nullable(),
  /** The same places in the version 1 shape. */
  places: z.array(PlaceView),
});

/** What the person saving confirms; asked for on every save, never pre-filled. */
export const Attestation = z.object({
  /** Must be `true`: the person saving confirms the right to use these records. */
  attest: z.literal(true),
  statement: z.string().trim().min(1).max(2000),
  lawfulBasis: z.enum(['consent', 'legitimate_interest']),
});
/** Most places one save takes. */
const IMPORT_MAX = 500;
export const ImportInput = z
  .object({
    runId: z.uuid().optional(),
    /** Deprecated synonym of `runId`. */
    searchId: z.uuid().optional(),
    resultIds: z.array(z.uuid()).min(1).max(IMPORT_MAX),
    attestation: Attestation,
  })
  .refine((v) => v.runId !== undefined || v.searchId !== undefined, { message: 'give runId', path: ['runId'] })
  .refine((v) => !(v.runId && v.searchId && v.runId !== v.searchId), { message: 'runId and searchId differ', path: ['searchId'] });
export const ImportOutput = SaveOutcomeSchema.extend({
  runId: z.string(),
  /** Version 1 count: how many were saved (new and existing companies), `saved.length`. */
  imported: z.number().int(),
  /** The version 1 counts, equal to the lengths of `saved`, `skipped` and `failed`. */
  counts: z.object({ imported: z.number().int(), skipped: z.number().int(), failed: z.number().int() }),
});

export const SettingsInput = z.object({ maxCostUsdPerRun: z.number().min(0.01).max(10_000).optional() });
export const SettingsOutput = z.object({ maxCostUsdPerRun: z.number(), state: z.string() });

/** Items fetched per `status` call and the most calls one refresh makes. */
const PAGE = 100;
const MAX_PAGES = 20;

const TERMINAL: Record<string, RunStatus> = { succeeded: 'succeeded', failed: 'failed', timed_out: 'timed_out', cancelled: 'cancelled' };
/** The refresh job's queue, and how much one tick does. */
export const REFRESH_QUEUE = 'source-google-maps.refresh';
const JOB_RUNS = 5;
const JOB_STEPS = 4;
/** A fetching mark older than this, that nobody owns, is a page that was paid for and lost. */
const STALE_MS = 5 * 60_000;
/** The fetching mark is kept in the run's error column (the status column has no such value). */
const MARK = 'fetching|';
const isMarked = (e: string | null) => e !== null && e.startsWith(MARK);
const unmark = (e: string | null) => (e !== null && e.startsWith(MARK) ? e.slice(MARK.length) || null : e);
const OVERCOUNT = 'A page fetch was interrupted and counted again: the recorded cost may be higher than the provider charged.';
const hasOvercount = (e: string | null) => unmark(e)?.startsWith(OVERCOUNT) === true;
/** Core refuses a priced call of a run it holds no authority for (started by an older version, or a free start). */
const NO_AUTHORITY = /no execution budget|no authority/;
const NO_AUTHORITY_NOTE = 'waiting: no confirmed maximum is recorded for this run on the server; call source_google_maps.runs.refresh to move it';
const budgetStop = (reason: string) =>
  reason === 'exec_budget' || reason === 'approved_max'
    ? "stopped at budget: the run reached its confirmed maximum; the places fetched so far are kept"
    : `stopped at budget: the workspace's ${reason === 'per_month' ? 'monthly' : reason === 'per_hour' ? 'hourly' : 'daily'} spending limit is reached; the places fetched so far are kept`;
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
  /** This step only marked the run fetching; the next step owns the mark. */
  marked?: true;
  run: RunRow;
}
/** What the job runner gives a job handler (core `JobCtx`; the SDK's ActionCtx has no withRun). */
type RunJobCtx = ActionCtx & { withRun<T>(runId: string, fn: (ctx: ActionCtx) => Promise<T>): Promise<T> };
/** A maximum in words: a part of a cent counts as a whole one, so the words never name less than may be spent. */
const usdMost = (micros: number) => `$${(Math.ceil(micros / 10_000) / 100).toFixed(2)}`;
const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
/** The cost limit of a new search in micro-USD: asked, else the setting; never above the setting. */
const limitMicros = (settingUsd: number, askedUsd: number | undefined): number => Math.round(Math.min(askedUsd ?? settingUsd, settingUsd) * 1_000_000);
/** Apify refuses a run of this Actor under $0.50, so such a limit is refused here, before a ticket is made for it. */
function checkMinimum(providerId: string | null, micros: number, settingUsd: number): void {
  if (providerId !== 'apify' || micros >= APIFY_MIN_USD * 1_000_000) return;
  const what = settingUsd < APIFY_MIN_USD ? 'the maxCostUsdPerRun setting' : 'maxCostUsd';
  throw new ZtrError(
    'invalid_input',
    `a Google Maps search with Apify needs a cost limit of at least ${usd(APIFY_MIN_USD * 1_000_000)}, and this one is ${usd(micros)}: set ${what} to ${APIFY_MIN_USD} or more. It is only the limit; a place costs about $0.004`,
    { fields: ['maxCostUsd'], minimumUsd: APIFY_MIN_USD },
  );
}
/** Errors of a provider that no later page of the same run can get past. */
const REFUSED = new Set(['invalid_credentials', 'auth_expired', 'invalid_input']);

const view = (r: RunRow): RunView => ({
  id: r.id,
  runId: r.id,
  title: r.location ? `${r.query} in ${r.location}` : r.query,
  state: r.status === 'stopped_cost_cap' ? 'cancelled' : r.status,
  found: r.itemCount,
  ...(r.status === 'stopped_cost_cap' ? { stoppedAtBudget: true as const } : {}),
  status: r.status,
  query: r.query,
  location: r.location,
  maxItems: r.maxItems,
  itemCount: r.itemCount,
  costUsd: r.costMicros / 1_000_000,
  capUsd: r.capMicros === null ? null : r.capMicros / 1_000_000,
  error: unmark(r.error),
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

const placeView = (p: PlaceRow) => ({
  id: p.id,
  runId: p.runId,
  name: p.name,
  website: p.website,
  phone: p.phone,
  address: p.address,
  country: p.country,
  imported: p.importedPersonId !== null || p.importedOrganizationId !== null,
});

const prospectRow = (p: PlaceRow): ProspectRow => ({
  resultId: p.id,
  kind: 'company',
  title: p.name,
  subtitle: p.address,
  savedAs:
    p.importedOrganizationId !== null
      ? { kind: 'company', id: p.importedOrganizationId }
      : p.importedPersonId !== null
        ? { kind: 'person', id: p.importedPersonId }
        : null,
  facts: { phone: p.phone, website: p.website, address: p.address, country: p.country },
});

/** `acme.com` for `https://www.acme.com/contact`; null when the website is not a usable URL. */
export function domainOf(website: string | null): string | null {
  if (!website) return null;
  try {
    const host = new URL(/^https?:\/\//i.test(website) ? website : `https://${website}`).hostname.toLowerCase().replace(/^www\./, '');
    return host.includes('.') ? host : null;
  } catch {
    return null;
  }
}

export interface SourceOptions {
  repo?: SourceRepo;
}

export function createTool(o: SourceOptions = {}): ToolDef {
  const repo = o.repo ?? sqlRepo;
  const leadSource = (ctx: ActionCtx) => ctx.capability('lead.source@1') as unknown as Promise<LeadSource>;
  // The router builds each provider's context itself; the argument is ignored.
  const NO_CTX = undefined as never;

  const search = defineAction({
    id: 'source_google_maps.search',
    version: 1,
    title: 'Search Google Maps',
    description:
      'Starts a Google Maps search (query and optional location) with the active provider and records the run. Spends provider credit up to the cost limit (maxCostUsd, default and at most the maxCostUsdPerRun setting; an Apify run carries it as maxTotalChargeUsd), so a key waits for approval. Pass a small maxCostUsd: the default limit is the tool setting, and an approval for that amount can be refused by the spending limit of the workspace. The run collects on the server: a background job fetches its places every minute under the confirmed maximum of this search, and stops it at budget when the maximum or the spending limit is reached. Without a key for the chosen provider it answers needs_key.',
    input: SearchInput,
    output: SearchOutput,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: false,
    /** The run moves forward on the server (the refresh job) under this start's authority. */
    opensRun: (out) => ({ runId: out.id }),
    /** For the approval ticket: the most the run may cost is its cost limit. Only Apify is given that limit itself. */
    async estimateCost(ctx, input) {
      const inst = await repo.install(ctx.tx);
      const max = limitMicros(inst.maxCostUsdPerRun, input.maxCostUsd);
      checkMinimum(inst.providerId, max, inst.maxCostUsdPerRun);
      const from = input.maxCostUsd !== undefined && max === Math.round(input.maxCostUsd * 1_000_000) ? 'maxCostUsd' : 'the maxCostUsdPerRun setting';
      const how = inst.providerId === 'apify' ? 'a hard limit sent to Apify with the run' : 'checked when results are fetched; the provider itself is given no limit';
      return { maxMicros: max, ...(BILLING[inst.providerId ?? ''] === 'credits' ? { moneyMicros: 0 } : {}), currency: 'USD', basis: `cost limit of ${usdMost(max)} (${from}): ${how}` };
    },
    async handler(ctx, input) {
      const inst = await repo.install(ctx.tx);
      // Never above what a person approved (the setting may have changed since the ticket).
      const limit = limitMicros(inst.maxCostUsdPerRun, input.maxCostUsd);
      const approved = ctx.approvedMaxMicros;
      const capMicros = approved !== undefined && approved > 0 ? Math.min(limit, approved) : limit;
      checkMinimum(inst.providerId, capMicros, inst.maxCostUsdPerRun);
      const cap = await leadSource(ctx);
      // The limit travels to the provider as a hard limit where it has one (Apify's
      // maxTotalChargeUsd); a provider without one ignores it and the next refresh stops the run.
      const startOpts: { idempotencyKey: string; maxCostUsd: number } = { idempotencyKey: ctx.idempotencyKey ?? randomUUID(), maxCostUsd: capMicros / 1_000_000 };
      const started = await cap.start(
        NO_CTX,
        { query: input.query, ...(input.location ? { location: input.location } : {}), limit: input.limit },
        startOpts,
      );
      const run = await repo.createRun(ctx.tx, {
        externalId: started.externalId,
        providerId: inst.providerId,
        query: input.query,
        location: input.location ?? null,
        maxItems: input.limit,
        capMicros,
        now: ctx.now(),
      });
      await ctx.emit('source_google_maps.search_started', { runId: run.id, query: input.query, limit: input.limit });
      return view(run);
    },
  });

  /**
   * One bounded step of a run, on the caller's transaction (the job's `withRun`, or the
   * refresh action's own). At most one provider page: its places and the new cursor are written
   * together. A page the provider charges for (`PAGE_PRICE_MICROS`) is not idempotent, so the run is
   * first marked fetching (with its cursor) in a step of its own that commits before the vendor call;
   * `owner` is `job-owned` when the job made that mark in its previous step, `action` for the refresh
   * action (one transaction holds the row for the whole call). A mark older than `STALE_MS` that nobody owns means a page was paid for and lost: its price
   * is counted as spent (the recorded cost may then be higher than the provider charged, never lower)
   * and the page is fetched again. A refused page (the run's confirmed maximum or a spend cap) stops
   * the run at budget. When the run leaves `running`, `run.finished` is emitted in the same
   * transaction as that change, which the guarded update makes happen once.
   */
  async function refreshStep(ctx: ActionCtx, runId: string, owner: StepOwner = 'job'): Promise<StepResult> {
    const run = await repo.getRun(ctx.tx, runId, true);
    if (!run) throw new ZtrError('not_found', `run "${runId}" not found`);
    if (run.status !== 'running') return { done: true, more: false, run };
    const price = PAGE_PRICE_MICROS[run.providerId ?? ''] ?? 0;
    let costMicros = run.costMicros;
    let note = hasOvercount(run.error) ? OVERCOUNT : null;
    if (price > 0) {
      const marked = isMarked(run.error);
      const stale = marked && ctx.now().getTime() - run.updatedAt.getTime() >= STALE_MS;
      if (owner === 'job' && !marked) {
        const error = MARK + (unmark(run.error) ?? '');
        const base = { status: run.status, costMicros, nextOffset: run.nextOffset, itemCount: run.itemCount };
        await repo.updateRun(ctx.tx, run.id, { ...base, error, updatedAt: ctx.now() });
        return { done: false, more: true, marked: true, run: { ...run, error, updatedAt: ctx.now() } };
      }
      // Someone else's fresh mark: a page in flight (the next step fetches it). Wait until it is stale.
      if (owner === 'job' && !stale) return { done: false, more: false, run };
      if (stale && owner !== 'job-owned') {
        costMicros += price;
        note = OVERCOUNT;
      }
    }
    const cap = await leadSource(ctx);
    let { nextOffset, itemCount } = run;
    let status: RunStatus = 'running';
    let error: string | null = null;
    let more = false;
    let s: Awaited<ReturnType<LeadSource['status']>> | null = null;
    try {
      s = await cap.status(NO_CTX, run.externalId, { offset: nextOffset, limit: PAGE });
    } catch (err) {
      const e = err as { code?: unknown; details?: { reason?: unknown } } | null;
      const code = String(e?.code ?? '');
      const why = String(e?.details?.reason ?? '');
      if ((code === 'budget_exceeded' || code === 'quota_exhausted') && why === 'exec_budget' && NO_AUTHORITY.test(String((err as Error).message))) {
        error = NO_AUTHORITY_NOTE;
      } else if (why.startsWith('provider_') || REFUSED.has(code)) {
        // The provider refused, for its own account or for the key: no spend limit here was reached.
        // A run that pays by the page ends (every further try would be refused, and counted); a run at
        // Apify goes on there and is free to read, so it waits for a working key.
        const said = String((err as Error).message).slice(0, 400);
        if (price > 0) status = 'failed';
        error = price > 0 ? `${said}; the places fetched so far are kept` : `waiting: ${said}`;
      } else if (code === 'budget_exceeded' || code === 'quota_exhausted') {
        status = 'stopped_cost_cap';
        error = budgetStop(why);
        await cap.cancel(NO_CTX, run.externalId).catch(() => {
          error += ' (cancelling at the provider failed; check the provider account)';
        });
      } else if (code === 'throttled' || code === 'unavailable') {
        error = `${code}: try again shortly`;
      } else if (code === 'not_found') {
        status = 'failed';
        error = 'the provider no longer knows this run';
      } else {
        throw err;
      }
    }
    if (s) {
      itemCount += await repo.addPlaces(ctx.tx, run.id, s.items);
      const advanced = Math.max(0, s.nextOffset - nextOffset);
      nextOffset = Math.max(nextOffset, s.nextOffset);
      // A provider paid by the page answers with the cost of this call (0 comes with `cumulative`); one
      // that names none counts at the full price. Apify answers with the run's total so far.
      const real = Math.round(s.costMicros) || 0;
      costMicros = price > 0 ? costMicros + (real > 0 || s.cumulative === true ? real : price) : Math.max(costMicros, real);
      const terminal = TERMINAL[s.state];
      const drained = advanced < PAGE;
      if (!terminal && run.capMicros !== null && costMicros > run.capMicros) {
        status = 'stopped_cost_cap';
        error = `stopped: the run cost more than the limit of ${(run.capMicros / 1_000_000).toFixed(2)} USD; the places fetched so far are kept`;
        await cap.cancel(NO_CTX, run.externalId).catch(() => {
          error += ' (cancelling at the provider failed; check the provider account)';
        });
      } else if (terminal && (drained || nextOffset >= run.maxItems)) {
        status = terminal;
        if (s.error) error = s.error.message.slice(0, 500);
      } else {
        more = !drained; // still running: another page may be ready now
      }
    }
    if (note) error = error ? `${note} ${error}` : note;
    const now = ctx.now();
    const changed = await repo.updateRun(ctx.tx, run.id, { status, costMicros, nextOffset, itemCount, error, updatedAt: now });
    if (changed && status !== 'running') {
      await ctx.emit('run.finished', { toolId: TOOL_ID, runId: run.id, kind: 'prospecting', found: itemCount, state: FINISHED_STATE[status] });
    }
    return { done: status !== 'running', more: status === 'running' && more, run: { ...run, status, costMicros, nextOffset, itemCount, error, updatedAt: now } };
  }

  /** The web page's refresh: up to `MAX_PAGES` steps on the action's own transaction. */
  async function refresh(ctx: ActionCtx, runId: string): Promise<RunRow> {
    let r = await refreshStep(ctx, runId, 'action');
    for (let page = 1; page < MAX_PAGES && r.more; page++) r = await refreshStep(ctx, runId, 'action');
    return r.run;
  }

  /**
   * The refresh job. Every minute it moves up to `JOB_RUNS` running runs by up to
   * `JOB_STEPS` steps each, every step in `withRun` (its own committed transaction, spending from the
   * run's authority that its start confirmed). A run that fails a step is left for the next tick.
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
        console.error(`[${TOOL_ID}] refresh of run ${id} failed: ${String((err as { code?: unknown } | null)?.code ?? 'error')}`);
      }
    }
  }

  const runsRefresh = defineAction({
    id: 'source_google_maps.runs.refresh',
    version: 2,
    title: 'Refresh a search run',
    description:
      'Fetches the places a run has found so far now (the background job also does this every minute). Spends from the run\'s confirmed maximum. A run that has cost more than its cost limit is stopped and keeps the places already fetched.',
    input: RefreshInput,
    output: RunView,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: true,
    /** Spends from the run's authority, shared with the job's ticks. */
    usesRun: (input) => ({ runId: input.runId }),
    async handler(ctx, input) {
      return view(await refresh(ctx, input.runId));
    },
  });

  const runsList = defineAction({
    id: 'source_google_maps.runs.list',
    version: 1,
    title: 'Search runs',
    description: 'Lists Google Maps search runs, newest first. A running run moves forward on the server every minute.',
    input: RunsListInput,
    output: RunsListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      return { runs: (await repo.listRuns(ctx.tx, input.limit)).map(view) };
    },
  });

  const placesList = defineAction({
    id: 'source_google_maps.places.list',
    version: 2,
    title: 'Found places',
    description:
      'Lists the places a run found (runId; without it the latest of all runs) as prospecting rows, with the company each was saved as (savedAs). Page with nextCursor. `places` repeats them in the version 1 shape.',
    input: PlacesListInput,
    output: PlacesListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const offset = input.cursor ? Number(input.cursor) : 0;
      // One extra row tells whether another page follows.
      const rows = await repo.listPlaces(ctx.tx, { runId: input.runId, limit: input.limit + 1, offset });
      const page = rows.slice(0, input.limit);
      return {
        rows: page.map(prospectRow),
        nextCursor: rows.length > input.limit ? String(offset + input.limit) : null,
        places: page.map(placeView),
      };
    },
  });

  const placesImport = defineAction({
    id: 'source_google_maps.places.import',
    version: 2,
    title: 'Save places as companies',
    description:
      'Saves the chosen places of a run (runId, 1-500 resultIds) as companies in Contacts (matched by website domain, else by name; no person is created), each recording the run it came from (organizations.list with sourceRun finds them). Requires a source-rights attestation (attestation: attest true, statement, lawful basis), stored with every saved place. Returns what happened to each place: saved (created false when the company was already in Contacts), skipped (no phone or website to identify it by) or failed with a reason.',
    input: ImportInput,
    output: ImportOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: false,
    async handler(ctx, input) {
      const runId = (input.runId ?? input.searchId)!;
      const run = await repo.getRun(ctx.tx, runId);
      if (!run) throw new ZtrError('not_found', `run "${runId}" not found`);
      const ids = [...new Set(input.resultIds)];
      const found = new Map((await repo.placesByIds(ctx.tx, runId, ids)).map((p) => [p.id, p]));
      const attestation = {
        rights: 'user_attested' as const,
        statement: input.attestation.statement,
        lawfulBasis: input.attestation.lawfulBasis,
        attestedBy: ctx.principal.id,
        attestedAt: ctx.now().toISOString(),
        source: TOOL_ID,
      };
      const out: SaveOutcome = { saved: [], skipped: [], failed: [] };
      for (const id of ids) {
        const p = found.get(id);
        if (!p) {
          out.skipped.push({ resultId: id, reason: 'not a place of this run' });
          continue;
        }
        if (p.importedOrganizationId !== null || p.importedPersonId !== null) {
          // Saved before: the stored id, no second contact. Places saved before version 2 have only the person.
          out.saved.push(
            p.importedOrganizationId !== null
              ? { resultId: id, kind: 'company', id: p.importedOrganizationId, created: false }
              : { resultId: id, kind: 'person', id: p.importedPersonId!, created: false },
          );
          continue;
        }
        const name = p.name.trim();
        const domain = domainOf(p.website);
        if (!name) {
          out.skipped.push({ resultId: id, reason: 'the provider gave no business name' });
          continue;
        }
        if (!p.phone && !domain) {
          out.skipped.push({ resultId: id, reason: 'no phone or website to identify this business by' });
          continue;
        }
        // Places carry no person's name (lead.source@1 items are businesses), so each is saved as a
        // company only, through organizations.create (matched by website domain, else by name). The
        // phone and address stay on the place row; no placeholder person is made.
        const source = { toolId: TOOL_ID, sourceId: SOURCE_ID, runId, resultId: p.id, rights: 'user_attested' as const };
        try {
          const res = await ctx.run<unknown, { organizationId: string; created: boolean }>('organizations.create', {
            name,
            ...(domain ? { domain } : {}),
            source,
          });
          await repo.markImported(ctx.tx, p.id, { personId: null, organizationId: res.organizationId }, attestation, ctx.now());
          out.saved.push({ resultId: id, kind: 'company', id: res.organizationId, created: res.created !== false });
        } catch (err) {
          const e = err as { code?: unknown; message?: unknown } | null;
          if (String(e?.code) === 'invalid_input') {
            out.failed.push({ resultId: id, error: String(e?.message ?? 'refused by Contacts').slice(0, 300) });
            continue;
          }
          throw err;
        }
      }
      const counts = { imported: out.saved.length, skipped: out.skipped.length, failed: out.failed.length };
      await ctx.emit('source_google_maps.imported', { runId, ...counts, rights: 'user_attested' });
      return { ...out, runId, imported: counts.imported, counts };
    },
  });

  const settingsUpdate = defineAction({
    id: 'source_google_maps.settings.update',
    version: 1,
    title: 'Local leads settings',
    description: 'Saves the tool settings (maxCostUsdPerRun) through tools.configure on the current provider.',
    input: SettingsInput,
    output: SettingsOutput,
    effects: ['admin'],
    permissions: ['modules:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const inst = await repo.install(ctx.tx);
      if (!inst.providerId) throw new ZtrError('invalid_input', 'choose a provider with tools.configure first');
      const maxCostUsdPerRun = input.maxCostUsdPerRun ?? inst.maxCostUsdPerRun;
      const v = await ctx.run<unknown, { state: string }>('tools.configure', { id: TOOL_ID, providerId: inst.providerId, settings: { maxCostUsdPerRun } });
      return { maxCostUsdPerRun, state: v.state };
    },
  });

  /** Background jobs (core `tools/background.ts` runs them as this tool, per workspace, while it is active). */
  const jobs = {
    [REFRESH_QUEUE]: { queue: REFRESH_QUEUE, everyMinutes: 1, singleton: true, handler: (ctx: ActionCtx) => refreshJob(ctx) },
  };

  const tool = defineTool({
    actions: [search, runsRefresh, runsList, placesList, placesImport, settingsUpdate],
    providers: { apify: createApifyProvider(), outscraper: createOutscraperProvider(), serpapi: createSerpapiProvider() },
    // Privacy: a person's imported rows join their export; erasure scrubs them (the rows stay for counts).
    async exportPerson(ctx: ActionCtx, personId: string) {
      return { rows: await exportPersonRows(ctx.tx, personId) };
    },
    async purgePerson(ctx: ActionCtx, personId: string) {
      return erasePersonRows(ctx.tx, personId) as unknown as void;
    },
  });
  return Object.assign(tool, { jobs });
}

export default createTool();
