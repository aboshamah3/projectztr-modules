// Social sourcing tool (`social-sourcing`, provides `signal.watch@1`). Providers: `apify`
// (recommended, Actor trudax/reddit-scraper-lite) and `scrapecreators`. A watch starts a run
// through the capability router, `watches.refresh` pages its posts into `tool_social_sourcing.match`
// (each is a signal) and stops a run that has cost more than `maxCostUsdPerRun`. A match never
// becomes a person by itself: only `matches.import`, called by a human with an attestation, does.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ZtrError,
  defineAction,
  defineTool,
  ProspectRowSchema,
  SaveOutcomeSchema,
  type ActionCtx,
  type AsyncCapability,
  type ProspectRow,
  type SaveOutcome,
  type ToolDef,
  type SignalWatchInput,
  type SignalWatchItem,
} from '@ztr/sdk';
import { createApifyProvider } from './apify.js';
import { createScrapecreatorsProvider } from './scrapecreators.js';
import { BILLING, PAGE_PRICE_MICROS, SOURCES, checkSources } from './common.js';
import { erasePersonRows, exportPersonRows, sqlRepo, type MatchRow, type SourcingRepo, type WatchRow, type WatchStatus } from './repo.js';

export { createApifyProvider, mapInput as apifyMapInput, mapItem as apifyMapItem, ACTOR_ID } from './apify.js';
export { createScrapecreatorsProvider, scrapecreatorsSignalWatch } from './scrapecreators.js';
export { SOURCES } from './common.js';
export type { SourcingRepo } from './repo.js';

export const TOOL_ID = 'social-sourcing';
/** The prospecting source this tool declares (`prospecting.sources[].id`); a watch is its run. */
export const SOURCE_ID = 'social';

type SignalWatch = AsyncCapability<SignalWatchInput, SignalWatchItem>;

const WatchStatusEnum = z.enum(['running', 'succeeded', 'failed', 'timed_out', 'cancelled', 'stopped_cost_cap']);
export const WatchView = z.object({
  id: z.string(),
  name: z.string(),
  keywords: z.array(z.string()),
  sources: z.array(z.string()),
  status: WatchStatusEnum,
  matchCount: z.number().int(),
  costUsd: z.number(),
  capUsd: z.number().nullable(),
  error: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export type WatchView = z.infer<typeof WatchView>;

export const CreateInput = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  keywords: z.array(z.string().trim().min(1).max(200)).min(1).max(20),
  sources: z.array(z.enum(SOURCES)).min(1).default(['reddit']),
  /** The most this watch may cost, in USD; default, and never above, the tool's `maxCostUsdPerRun` setting. */
  maxCostUsd: z.number().min(0.01).max(10_000).optional(),
});
export const CreateOutput = WatchView;

export const RefreshInput = z.object({ watchId: z.uuid() });
export const WatchesListInput = z.object({ limit: z.number().int().min(1).max(200).default(50) });
/** A watch as a prospecting run (`runs` of the source contract). */
const RunItem = z.object({
  runId: z.string(),
  title: z.string(),
  state: z.enum(['queued', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled']),
  found: z.number().int(),
  createdAt: z.date(),
  /** Set when the watch stopped at its confirmed maximum or a spend cap (`state` then reads `cancelled`). */
  stoppedAtBudget: z.literal(true).optional(),
});
export const WatchesListOutput = z.object({
  watches: z.array(WatchView),
  /** The same watches as prospecting runs, for the Prospecting page. */
  runs: z.array(RunItem),
});

const MatchView = z.object({
  id: z.string(),
  watchId: z.string(),
  url: z.string(),
  author: z.string().nullable(),
  text: z.string(),
  matchedAt: z.date(),
  status: z.enum(['new', 'imported', 'dismissed']),
  personId: z.string().nullable(),
});
export const MatchesListInput = z.object({
  /** The watch (run) whose matches to list. */
  runId: z.uuid().optional(),
  /** The older name of `runId`. */
  watchId: z.uuid().optional(),
  status: z.enum(['new', 'imported', 'dismissed']).optional(),
  /** `nextCursor` of the previous page. */
  cursor: z.string().regex(/^\d{1,7}$/).optional(),
  limit: z.number().int().min(1).max(500).default(200),
});
export const MatchesListOutput = z.object({
  /** The matches as prospecting rows; `savedAs` is the person a match was saved as. */
  rows: z.array(ProspectRowSchema),
  nextCursor: z.string().nullable(),
  /** The same matches in the version 1 shape. */
  matches: z.array(MatchView),
});

/** What the person saving confirms; asked for on every save, never pre-filled. */
export const Attestation = z.object({
  /** Must be `true`: the person saving confirms the right to use these records for B2B outreach. */
  attest: z.literal(true),
  statement: z.string().trim().min(1).max(2000),
  lawfulBasis: z.enum(['consent', 'legitimate_interest']),
});
export const ImportInput = z
  .object({
    runId: z.uuid().optional(),
    /** The older name of `runId`. */
    watchId: z.uuid().optional(),
    resultIds: z.array(z.uuid()).min(1).max(500),
    attestation: Attestation,
  })
  .refine((v) => v.runId !== undefined || v.watchId !== undefined, { message: 'give runId', path: ['runId'] })
  .refine((v) => !(v.runId && v.watchId && v.runId !== v.watchId), { message: 'runId and watchId differ', path: ['watchId'] });
export const ImportOutput = SaveOutcomeSchema.extend({
  runId: z.string(),
  /** The older name of `runId`. */
  watchId: z.string(),
  /** How many were saved (new and existing contacts), `saved.length`. */
  imported: z.number().int(),
  counts: z.object({ imported: z.number().int(), skipped: z.number().int(), failed: z.number().int() }),
});

export const DismissInput = z.object({ matchIds: z.array(z.uuid()).min(1).max(500) });
export const DismissOutput = z.object({ dismissed: z.number().int() });

export const SettingsInput = z.object({ maxCostUsdPerRun: z.number().min(0.01).max(10_000).optional() });
export const SettingsOutput = z.object({ maxCostUsdPerRun: z.number(), state: z.string() });

/** Items fetched per `status` call and the most calls one refresh makes. */
const PAGE = 100;
const MAX_PAGES = 20;
const MAX_ITEMS = 500;

const TERMINAL: Record<string, WatchStatus> = { succeeded: 'succeeded', failed: 'failed', timed_out: 'timed_out', cancelled: 'cancelled' };
/** The refresh job's queue, and how much one tick does. */
export const REFRESH_QUEUE = 'social-sourcing.refresh';
const JOB_RUNS = 5;
const JOB_STEPS = 4;
/** A fetching mark older than this, that nobody owns, is a page that was paid for and lost. */
const STALE_MS = 5 * 60_000;
/** Errors of a provider that no later page of the same watch can get past. */
const REFUSED = new Set(['invalid_credentials', 'auth_expired', 'invalid_input']);
/** The fetching mark is kept in the watch's error column (the status column has no such value). */
const MARK = 'fetching|';
const isMarked = (e: string | null) => e !== null && e.startsWith(MARK);
const unmark = (e: string | null) => (e !== null && e.startsWith(MARK) ? e.slice(MARK.length) || null : e);
const OVERCOUNT = 'A page fetch was interrupted and counted again: the recorded cost may be higher than the provider charged.';
const hasOvercount = (e: string | null) => unmark(e)?.startsWith(OVERCOUNT) === true;
/** Core refuses a priced call of a run it holds no authority for (started by an older version, or a free start). */
const NO_AUTHORITY = /no execution budget|no authority/;
const NO_AUTHORITY_NOTE = 'waiting: no confirmed maximum is recorded for this run on the server; call social_sourcing.watches.refresh to move it';
const budgetStop = (reason: string) =>
  reason === 'exec_budget' || reason === 'approved_max'
    ? 'stopped at budget: the watch reached its confirmed maximum; the matches fetched so far are kept'
    : `stopped at budget: the workspace's ${reason === 'per_month' ? 'monthly' : reason === 'per_hour' ? 'hourly' : 'daily'} spending limit is reached; the matches fetched so far are kept`;
const FINISHED_STATE: Record<WatchStatus, string> = {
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
  /** This step only marked the watch fetching; the next step owns the mark. */
  marked?: true;
  found: number;
  watch: WatchRow;
}
/** What the job runner gives a job handler (core `JobCtx`; the SDK's ActionCtx has no withRun). */
type RunJobCtx = ActionCtx & { withRun<T>(runId: string, fn: (ctx: ActionCtx) => Promise<T>): Promise<T> };
/** A maximum in words: a part of a cent counts as a whole one, so the words never name less than may be spent. */
const usd = (micros: number) => `$${(Math.ceil(micros / 10_000) / 100).toFixed(2)}`;
/** The cost limit of a new watch in micro-USD: asked, else the setting; never above the setting. */
const limitMicros = (settingUsd: number, askedUsd: number | undefined): number => Math.round(Math.min(askedUsd ?? settingUsd, settingUsd) * 1_000_000);

const view = (w: WatchRow): WatchView => ({
  id: w.id,
  name: w.name,
  keywords: w.keywords,
  sources: w.sources,
  status: w.status,
  matchCount: w.matchCount,
  costUsd: w.costMicros / 1_000_000,
  capUsd: w.capMicros === null ? null : w.capMicros / 1_000_000,
  error: unmark(w.error),
  createdAt: w.createdAt,
  updatedAt: w.updatedAt,
});

const matchView = (m: MatchRow) => ({
  id: m.id,
  watchId: m.watchId,
  url: m.url,
  author: m.author,
  text: m.text.length > 400 ? `${m.text.slice(0, 400)}…` : m.text,
  matchedAt: m.matchedAt,
  status: m.status,
  personId: m.importedPersonId,
});

const runOf = (w: WatchRow): z.infer<typeof RunItem> => ({
  runId: w.id,
  title: w.name,
  state: w.status === 'stopped_cost_cap' ? 'cancelled' : w.status,
  found: w.matchCount,
  createdAt: w.createdAt,
  ...(w.status === 'stopped_cost_cap' ? { stoppedAtBudget: true as const } : {}),
});

const prospectRow = (m: MatchRow): ProspectRow => {
  const text = m.text.length > 400 ? `${m.text.slice(0, 400)}…` : m.text;
  return {
    resultId: m.id,
    kind: 'person',
    title: m.author ?? 'Unknown author',
    subtitle: text.length > 140 ? `${text.slice(0, 140)}…` : text || null,
    savedAs: m.importedPersonId !== null ? { kind: 'person', id: m.importedPersonId } : null,
    facts: { text, url: m.url, author: m.author, status: m.status, matchedAt: m.matchedAt.toISOString() },
  };
};

export interface SourcingOptions {
  repo?: SourcingRepo;
}

export function createTool(o: SourcingOptions = {}): ToolDef {
  const repo = o.repo ?? sqlRepo;
  const signalWatch = (ctx: ActionCtx) => ctx.capability('signal.watch@1') as unknown as Promise<SignalWatch>;
  // The router builds each provider's context itself; the argument is ignored.
  const NO_CTX = undefined as never;

  const create = defineAction({
    id: 'social_sourcing.watches.create',
    version: 1,
    title: 'Watch social posts',
    description:
      'Starts a watch for keywords on the chosen sources with the active provider and records it. Spends provider credit up to the cost limit (maxCostUsd, default and at most the maxCostUsdPerRun setting; an Apify run carries it as maxTotalChargeUsd), so a key waits for approval. Pass a small maxCostUsd: the default limit is the tool setting, and an approval for that amount can be refused by the daily or monthly spend limit of the workspace. The watch collects on the server: a background job fetches its matches about every minute under the confirmed maximum of this watch; social_sourcing.watches.refresh fetches sooner. Without a key for the chosen provider it answers needs_key. Matches are signals, not people.',
    input: CreateInput,
    output: CreateOutput,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: false,
    /** The watch moves forward on the server (the refresh job) under this start's authority. */
    opensRun: (out) => ({ runId: out.id }),
    /** For the approval ticket: the most the run may cost is its cost limit. Only Apify is given that limit itself. */
    async estimateCost(ctx, input) {
      const inst = await repo.install(ctx.tx);
      const max = limitMicros(inst.maxCostUsdPerRun, input.maxCostUsd);
      const from = input.maxCostUsd !== undefined && max === Math.round(input.maxCostUsd * 1_000_000) ? 'maxCostUsd' : 'the maxCostUsdPerRun setting';
      const how = inst.providerId === 'apify' ? 'a hard limit sent to Apify with the run' : 'checked when results are fetched; the provider itself is given no limit';
      return { maxMicros: max, ...(BILLING[inst.providerId ?? ''] === 'credits' ? { moneyMicros: 0 } : {}), currency: 'USD', basis: `cost limit of ${usd(max)} (${from}): ${how}` };
    },
    async handler(ctx, input) {
      checkSources(input.sources);
      const inst = await repo.install(ctx.tx);
      // Never above what a person approved (the setting may have changed since the ticket).
      const limit = limitMicros(inst.maxCostUsdPerRun, input.maxCostUsd);
      const approved = ctx.approvedMaxMicros;
      const capMicros = approved !== undefined && approved > 0 ? Math.min(limit, approved) : limit;
      const cap = await signalWatch(ctx);
      // The limit travels to the provider as a hard limit where it has one (Apify's
      // maxTotalChargeUsd); a provider without one ignores it and the next refresh stops the run.
      const startOpts: { idempotencyKey: string; maxCostUsd: number } = { idempotencyKey: ctx.idempotencyKey ?? randomUUID(), maxCostUsd: capMicros / 1_000_000 };
      const started = await cap.start(NO_CTX, { keywords: input.keywords, sources: input.sources }, startOpts);
      const w = await repo.createWatch(ctx.tx, {
        name: input.name ?? input.keywords.join(', ').slice(0, 200),
        keywords: input.keywords,
        sources: input.sources,
        externalId: started.externalId,
        providerId: inst.providerId,
        maxItems: MAX_ITEMS,
        capMicros,
        now: ctx.now(),
      });
      await ctx.emit('social_sourcing.watch_started', { watchId: w.id, keywords: input.keywords, sources: input.sources });
      return view(w);
    },
  });

  /**
   * One bounded step of a watch, on the caller's transaction (the job's `withRun`, or the
   * refresh action's own). At most one provider page: its matches and the new cursor are written
   * together. A page the provider charges for (`PAGE_PRICE_MICROS`) is not idempotent, so the watch is
   * first marked fetching (with its cursor) in a step of its own that commits before the vendor call;
   * `owner` is `job-owned` when the job made that mark in its previous step, `action` for the refresh
   * action (one transaction holds the row for the whole call). A mark older than `STALE_MS` that
   * nobody owns is a page that was paid for and lost: its price is counted as spent (the recorded cost
   * may then be higher than the provider charged, never lower) and the page is fetched again. A
   * refused page (the run's confirmed maximum or a spend cap) stops the watch at budget. When the
   * watch leaves `running`, `run.finished` is emitted in the same transaction as that change, which
   * the guarded update makes happen once.
   */
  async function refreshStep(ctx: ActionCtx, watchId: string, owner: StepOwner = 'job'): Promise<StepResult> {
    const w = await repo.getWatch(ctx.tx, watchId, true);
    if (!w) throw new ZtrError('not_found', `watch "${watchId}" not found`);
    if (w.status !== 'running') return { done: true, more: false, found: 0, watch: w };
    const price = PAGE_PRICE_MICROS[w.providerId ?? ''] ?? 0;
    let costMicros = w.costMicros;
    let note = hasOvercount(w.error) ? OVERCOUNT : null;
    if (price > 0) {
      const marked = isMarked(w.error);
      const stale = marked && ctx.now().getTime() - w.updatedAt.getTime() >= STALE_MS;
      if (owner === 'job' && !marked) {
        const error = MARK + (unmark(w.error) ?? '');
        await repo.updateWatch(ctx.tx, w.id, { status: w.status, costMicros, nextOffset: w.nextOffset, matchCount: w.matchCount, error, updatedAt: ctx.now() });
        return { done: false, more: true, marked: true, found: 0, watch: { ...w, error, updatedAt: ctx.now() } };
      }
      // Someone else's fresh mark: a page in flight (the next step fetches it). Wait until it is stale.
      if (owner === 'job' && !stale) return { done: false, more: false, found: 0, watch: w };
      if (stale && owner !== 'job-owned') {
        costMicros += price;
        note = OVERCOUNT;
      }
    }
    const cap = await signalWatch(ctx);
    let { nextOffset, matchCount } = w;
    let status: WatchStatus = 'running';
    let error: string | null = null;
    let found = 0;
    let more = false;
    let s: Awaited<ReturnType<SignalWatch['status']>> | null = null;
    try {
      s = await cap.status(NO_CTX, w.externalId, { offset: nextOffset, limit: PAGE });
    } catch (err) {
      const e = err as { code?: unknown; details?: { reason?: unknown } } | null;
      const code = String(e?.code ?? '');
      const why = String(e?.details?.reason ?? '');
      if ((code === 'budget_exceeded' || code === 'quota_exhausted') && why === 'exec_budget' && NO_AUTHORITY.test(String((err as Error).message))) {
        error = NO_AUTHORITY_NOTE;
      } else if (why.startsWith('provider_') || REFUSED.has(code)) {
        // The provider refused, for its own account or for the key: no spend limit here was reached.
        // A watch that pays by the page ends (every further try would be refused, and counted); a run at
        // Apify goes on there and is free to read, so it waits for a working key.
        const said = String((err as Error).message).slice(0, 400);
        if (price > 0) status = 'failed';
        error = price > 0 ? `${said}; the matches fetched so far are kept` : `waiting: ${said}`;
      } else if (code === 'budget_exceeded' || code === 'quota_exhausted') {
        status = 'stopped_cost_cap';
        error = budgetStop(why);
        await cap.cancel(NO_CTX, w.externalId).catch(() => {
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
      found = await repo.addMatches(ctx.tx, w.id, s.items);
      matchCount += found;
      const advanced = Math.max(0, s.nextOffset - nextOffset);
      nextOffset = Math.max(nextOffset, s.nextOffset);
      // A provider paid by the page answers with the cost of this call (0 comes with `cumulative`); one
      // that names none counts at the full price. Apify answers with the run's total so far.
      const real = Math.round(s.costMicros) || 0;
      costMicros = price > 0 ? costMicros + (real > 0 || s.cumulative === true ? real : price) : Math.max(costMicros, real);
      const terminal = TERMINAL[s.state];
      const drained = advanced < PAGE;
      if (!terminal && w.capMicros !== null && costMicros > w.capMicros) {
        status = 'stopped_cost_cap';
        error = `stopped: the run cost more than the limit of ${(w.capMicros / 1_000_000).toFixed(2)} USD; the matches fetched so far are kept`;
        await cap.cancel(NO_CTX, w.externalId).catch(() => {
          error += ' (cancelling at the provider failed; check the provider account)';
        });
      } else if (terminal && drained) {
        status = terminal;
        if (s.error) error = s.error.message.slice(0, 500);
      } else {
        more = !drained;
      }
    }
    if (note) error = error ? `${note} ${error}` : note;
    const updatedAt = ctx.now();
    const changed = await repo.updateWatch(ctx.tx, w.id, { status, costMicros, nextOffset, matchCount, error, updatedAt });
    // Signals only: nothing here creates or touches a person.
    if (found > 0) await ctx.emit('social_sourcing.signal_found', { watchId: w.id, count: found });
    if (changed && status !== 'running') {
      await ctx.emit('run.finished', { toolId: TOOL_ID, runId: w.id, kind: 'prospecting', found: matchCount, state: FINISHED_STATE[status] });
    }
    return { done: status !== 'running', more: status === 'running' && more, found, watch: { ...w, status, costMicros, nextOffset, matchCount, error, updatedAt } };
  }

  /** The web page's refresh: up to `MAX_PAGES` steps on the action's own transaction. */
  async function refresh(ctx: ActionCtx, watchId: string): Promise<WatchRow> {
    let r = await refreshStep(ctx, watchId, 'action');
    for (let page = 1; page < MAX_PAGES && r.more; page++) r = await refreshStep(ctx, watchId, 'action');
    return r.watch;
  }

  /**
   * The refresh job. Every minute it moves up to `JOB_RUNS` running watches by up to
   * `JOB_STEPS` steps each, every step in `withRun` (its own committed transaction, spending from the
   * run's authority that its start confirmed). A watch that fails a step is left for the next tick.
   */
  async function refreshJob(ctx: ActionCtx): Promise<void> {
    const jctx = ctx as RunJobCtx;
    const ids = await repo.activeWatchIds(ctx.tx, JOB_RUNS);
    for (const id of ids) {
      let owner: StepOwner = 'job';
      try {
        for (let step = 0; step < JOB_STEPS; step++) {
          const r = await jctx.withRun(id, (c) => refreshStep(c, id, owner));
          owner = r.marked === true ? 'job-owned' : 'job';
          if (r.done || !r.more) break;
        }
      } catch (err) {
        console.error(`[${TOOL_ID}] refresh of watch ${id} failed: ${String((err as { code?: unknown } | null)?.code ?? 'error')}`);
      }
    }
  }

  const refreshAction = defineAction({
    id: 'social_sourcing.watches.refresh',
    version: 2,
    title: 'Fetch new matches',
    description:
      'Fetches the posts a watch has found so far now and stores each as a match (a signal, never a person); a background job also does this every minute, under the confirmed maximum of the watch. A run that has cost more than its cost limit is stopped and keeps the matches already fetched.',
    input: RefreshInput,
    output: WatchView,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: true,
    /** Spends from the watch's authority, shared with the job's ticks. */
    usesRun: (input) => ({ runId: input.watchId }),
    async handler(ctx, input) {
      return view(await refresh(ctx, input.watchId));
    },
  });

  const watchesList = defineAction({
    id: 'social_sourcing.watches.list',
    version: 2,
    title: 'Watches',
    description: 'Lists social watches, newest first. A running watch moves forward on the server every minute. `runs` lists them as prospecting runs (runId, title, state, found).',
    input: WatchesListInput,
    output: WatchesListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.listWatches(ctx.tx, input.limit);
      return { watches: rows.map(view), runs: rows.map(runOf) };
    },
  });

  const matchesList = defineAction({
    id: 'social_sourcing.matches.list',
    version: 2,
    title: 'Matches',
    description:
      'Lists the matches (signals) of a watch (runId; without it, of all watches), newest first, as prospecting rows with the person each was saved as (savedAs). Page with nextCursor. `matches` repeats them in the version 1 shape.',
    input: MatchesListInput,
    output: MatchesListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const watchId = input.runId ?? input.watchId;
      const offset = input.cursor ? Number(input.cursor) : 0;
      // One extra row tells whether another page follows.
      const rows = await repo.listMatches(ctx.tx, { watchId, status: input.status, limit: input.limit + 1, offset });
      const page = rows.slice(0, input.limit);
      return { rows: page.map(prospectRow), nextCursor: rows.length > input.limit ? String(offset + input.limit) : null, matches: page.map(matchView) };
    },
  });

  const matchesImport = defineAction({
    id: 'social_sourcing.matches.import',
    version: 2,
    title: 'Save matches to Contacts',
    description:
      'Saves the chosen matches of a watch (runId, 1-500 resultIds) to Contacts as people, named by the post author and recording the post url and the watch they came from (people.list with sourceRun finds them). Requires a source-rights attestation (attestation: attest true, statement, lawful basis), stored with every saved match. Returns what happened to each match: saved (created false when the person was already in Contacts), skipped (dismissed, not in this watch, no author) or failed with a reason. This is the only way a match becomes a person.',
    input: ImportInput,
    output: ImportOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: false,
    async handler(ctx, input) {
      const runId = (input.runId ?? input.watchId)!;
      const w = await repo.getWatch(ctx.tx, runId);
      if (!w) throw new ZtrError('not_found', `watch "${runId}" not found`);
      const ids = [...new Set(input.resultIds)];
      const found = new Map((await repo.matchesByIds(ctx.tx, runId, ids)).map((m) => [m.id, m]));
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
        const m = found.get(id);
        if (!m) {
          out.skipped.push({ resultId: id, reason: 'not a match of this watch' });
          continue;
        }
        if (m.importedPersonId !== null) {
          out.saved.push({ resultId: id, kind: 'person', id: m.importedPersonId, created: false });
          continue;
        }
        if (m.status === 'dismissed') {
          out.skipped.push({ resultId: id, reason: 'dismissed' });
          continue;
        }
        if (!m.author?.trim()) {
          out.skipped.push({ resultId: id, reason: 'the post has no author to save as a person' });
          continue;
        }
        try {
          const res = await ctx.run<unknown, { personId: string; created: boolean }>('people.create', {
            fields: { source: TOOL_ID, name: m.author, social_url: m.url, social_author: m.author },
            source: { toolId: TOOL_ID, sourceId: SOURCE_ID, runId, resultId: m.id, rights: 'user_attested' },
          });
          await repo.markImported(ctx.tx, m.id, res.personId, attestation, ctx.now());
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
      const counts = { imported: out.saved.length, skipped: out.skipped.length, failed: out.failed.length };
      await ctx.emit('social_sourcing.imported', { watchId: runId, ...counts, rights: 'user_attested' });
      return { ...out, runId, watchId: runId, imported: counts.imported, counts };
    },
  });

  const matchesDismiss = defineAction({
    id: 'social_sourcing.matches.dismiss',
    version: 1,
    title: 'Dismiss matches',
    description: 'Marks new matches as dismissed so they no longer show as new. Does not delete them and never creates a person.',
    input: DismissInput,
    output: DismissOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      return { dismissed: await repo.dismiss(ctx.tx, input.matchIds) };
    },
  });

  const settingsUpdate = defineAction({
    id: 'social_sourcing.settings.update',
    version: 1,
    title: 'Social sourcing settings',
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
    actions: [create, refreshAction, watchesList, matchesList, matchesImport, matchesDismiss, settingsUpdate],
    providers: { apify: createApifyProvider(), scrapecreators: createScrapecreatorsProvider() },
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
