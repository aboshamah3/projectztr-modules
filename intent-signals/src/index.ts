// Intent and signals tool (`intent-signals`, connector, provides `signal.watch@1`). Providers:
// `apify` (recommended: a hiring and a technology Actor), `exa` and `builtwith` (alternatives).
// A watch runs one source (hiring, technology or news) over keywords; every item it finds is a
// signal. A signal that belongs to a person is handed to the scoring tool as `signal.recorded`
// (the intent score input); one older than 90 days no longer counts. With no key for the
// recommended provider the core marks the tool `needs_key` and its actions return that error
// naming the provider and its signup URL; nothing falls back to a paid alternative.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ZtrError, defineAction, defineTool, ProspectRowSchema, type ActionCtx, type ToolDef, type ProspectRow, type ProviderImpl, type SignalWatch } from '@ztr/sdk';
import { BILLING, BUILTWITH_REQUEST_MICROS, MAX_ITEMS, MAX_KEYWORDS, PAGE_PRICE_MICROS, SIGNAL_WINDOW_DAYS, SOURCES, SOURCE_KIND, checkSearchLimit, intentFromSignals, isFresh, parseSettings } from './common.js';
import { APIFY_ID, checkTechnologyActor, createApifyProvider } from './providers/apify.js';
import { EXA_ID, createExaProvider, resultsPerSearch, searchPriceMicros } from './providers/exa.js';
import { BUILTWITH_ID, createBuiltwithProvider } from './providers/builtwith.js';
import { sqlRepo, type SignalRow, type SignalsRepo, type WatchRow, type WatchStatus } from './repo.js';

export const TOOL_ID = 'intent-signals';
/** The prospecting source this tool declares (`prospecting.sources[].id`); a watch is its run. Signals have no save: they attach to contacts you already have. */
export const SOURCE_ID = 'signals';
export const RECOMMENDED_PROVIDER = APIFY_ID;
export const PROVIDER_IDS = [APIFY_ID, EXA_ID, BUILTWITH_ID] as const;
export { APIFY_ID, EXA_ID, BUILTWITH_ID };
export { SIGNAL_WINDOW_DAYS, SOURCES, SOURCE_KIND, intentFromSignals, isFresh } from './common.js';
export type { SignalsRepo } from './repo.js';

export function createProviders(): Record<string, ProviderImpl> {
  return { [APIFY_ID]: createApifyProvider(), [EXA_ID]: createExaProvider(), [BUILTWITH_ID]: createBuiltwithProvider() };
}

const WatchStatusEnum = z.enum(['running', 'succeeded', 'failed', 'timed_out', 'cancelled', 'stopped_cost_cap']);
const TERMINAL: Record<string, WatchStatus | undefined> = { succeeded: 'succeeded', failed: 'failed', timed_out: 'timed_out', cancelled: 'cancelled' };
const PAGE = 100;
const MAX_PAGES = 5;
/** The refresh job's queue, and how much one tick does. */
export const REFRESH_QUEUE = 'intent-signals.refresh';
const JOB_RUNS = 5;
const JOB_STEPS = 4;
/** A fetching mark older than this, that nobody owns, is a poll that was paid for and lost. */
const STALE_MS = 5 * 60_000;
/** Errors of a provider that no later poll of the same watch can get past. */
const REFUSED = new Set(['invalid_credentials', 'auth_expired', 'invalid_input']);
/** The fetching mark is kept in the watch's error column (the status column has no such value). */
const MARK = 'fetching|';
const isMarked = (e: string | null) => e !== null && e.startsWith(MARK);
const unmark = (e: string | null) => (e !== null && e.startsWith(MARK) ? e.slice(MARK.length) || null : e);
const OVERCOUNT = 'A page fetch was interrupted and counted again: the recorded cost may be higher than the provider charged.';
const hasOvercount = (e: string | null) => unmark(e)?.startsWith(OVERCOUNT) === true;
/** Core refuses a priced call of a run it holds no authority for (started by an older version, or a free start). */
const NO_AUTHORITY = /no execution budget|no authority/;
const NO_AUTHORITY_NOTE = 'waiting: no confirmed maximum is recorded for this run on the server; call intent_signals.watches.refresh to move it';
const budgetStop = (reason: string) =>
  reason === 'exec_budget' || reason === 'approved_max'
    ? 'stopped at budget: the watch reached its confirmed maximum; the signals fetched so far are kept'
    : `stopped at budget: the workspace's ${reason === 'per_month' ? 'monthly' : reason === 'per_hour' ? 'hourly' : 'daily'} spending limit is reached; the signals fetched so far are kept`;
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
  watch: WatchRow;
}
/** What the job runner gives a job handler (core `JobCtx`; the SDK's ActionCtx has no withRun). */
type RunJobCtx = ActionCtx & { withRun<T>(runId: string, fn: (ctx: ActionCtx) => Promise<T>): Promise<T> };
/** A maximum in words: a part of a cent counts as a whole one, so the words never name less than may be spent. */
const usd = (micros: number) => `$${(Math.ceil(micros / 10_000) / 100).toFixed(2)}`;
/** The cost limit of a new watch in micro-USD: asked, else the setting; never above the setting. */
const limitMicros = (settingUsd: number, askedUsd: number | undefined): number => Math.round(Math.min(askedUsd ?? settingUsd, settingUsd) * 1_000_000);

export const WatchView = z.object({
  id: z.string(),
  name: z.string(),
  source: z.enum(SOURCES),
  keywords: z.array(z.string()),
  personId: z.string().nullable(),
  status: WatchStatusEnum,
  signalCount: z.number().int(),
  costUsd: z.number(),
  capUsd: z.number().nullable(),
  error: z.string().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const CreateInput = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  source: z.enum(SOURCES),
  keywords: z.array(z.string().trim().min(1).max(200)).min(1).max(MAX_KEYWORDS),
  personId: z.uuid().optional(),
  /** The most this watch may cost, in USD; default, and never above, the tool's `maxCostUsdPerRun` setting. */
  maxCostUsd: z.number().min(0.01).max(100).optional(),
});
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

const SignalView = z.object({
  id: z.string(),
  watchId: z.string(),
  kind: z.string(),
  title: z.string(),
  body: z.string(),
  url: z.string(),
  author: z.string().nullable(),
  at: z.date(),
  counts: z.boolean(),
  personId: z.string().nullable(),
});
export const SignalsListInput = z.object({
  personId: z.uuid().optional(),
  /** The watch (run) whose signals to list; the same as `watchId`. */
  runId: z.uuid().optional(),
  watchId: z.uuid().optional(),
  unassigned: z.boolean().optional(),
  /** `nextCursor` of the previous page. */
  cursor: z.string().regex(/^\d{1,7}$/).optional(),
  limit: z.number().int().min(1).max(500).default(100),
});
export const SignalsListOutput = z.object({
  signals: z.array(SignalView),
  /**
   * The same signals as prospecting rows (kind `signal`): `savedAs` is the contact a signal is
   * attached to, `facts.contactName` that contact's name, `facts.company` / `facts.domain` the
   * company to search for when no contact matches.
   */
  rows: z.array(ProspectRowSchema),
  nextCursor: z.string().nullable(),
});
export const AttachInput = z.object({ signalId: z.uuid(), personId: z.uuid() });
export const AttachOutput = z.object({ signalId: z.string(), personId: z.string(), recorded: z.boolean() });
export const ScoreInput = z.object({ personId: z.uuid() });
export const ScoreOutput = z.object({ personId: z.string(), intent: z.number().int(), counted: z.number().int(), expired: z.number().int(), windowDays: z.number().int() });

export const SettingsInput = z
  .object({
    providerId: z.enum(PROVIDER_IDS),
    maxCostUsdPerRun: z.number().positive().max(100).optional(),
    hiringActorId: z.string().trim().min(3).max(200).optional(),
    technologyActorId: z.string().trim().min(3).max(200).optional(),
  })
  .strict();
export const SettingsOutput = z.object({ providerId: z.string(), maxCostUsdPerRun: z.number(), hiringActorId: z.string(), technologyActorId: z.string(), state: z.string() });

const view = (w: WatchRow): z.infer<typeof WatchView> => ({
  id: w.id,
  name: w.name,
  source: w.source,
  keywords: w.keywords,
  personId: w.personId,
  status: w.status,
  signalCount: w.signalCount,
  costUsd: w.costMicros / 1_000_000,
  capUsd: w.capMicros === null ? null : w.capMicros / 1_000_000,
  error: unmark(w.error),
  createdAt: w.createdAt,
  updatedAt: w.updatedAt,
});

const titleOf = (text: string): string => {
  const first = text.split('\n', 1)[0]!.trim();
  return first.length > 120 ? `${first.slice(0, 117)}...` : first;
};

/** Hosts that carry other companies' posts: a signal from one of them names no company domain. */
const AGGREGATOR_HOSTS = ['linkedin.com', 'indeed.com', 'glassdoor.com', 'reddit.com', 'twitter.com', 'x.com', 'news.ycombinator.com', 'google.com', 'medium.com', 'youtube.com', 'facebook.com'];

/** The company domain a signal's link points at, or null for a job board, social site or a bad URL. */
export function signalDomain(url: string): string | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  host = host.replace(/^www\./, '');
  if (!host.includes('.') || /^[\d.]+$/.test(host)) return null;
  if (AGGREGATOR_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return null;
  return host;
}

const runOf = (w: WatchRow): z.infer<typeof RunItem> => ({
  runId: w.id,
  title: w.name,
  state: w.status === 'stopped_cost_cap' ? 'cancelled' : w.status,
  found: w.signalCount,
  createdAt: w.createdAt,
  ...(w.status === 'stopped_cost_cap' ? { stoppedAtBudget: true as const } : {}),
});

export interface SignalsOptions {
  repo?: SignalsRepo;
}

export function createTool(o: SignalsOptions = {}): ToolDef {
  const repo = o.repo ?? sqlRepo;
  // Raises `needs_key` (naming the provider and its signup URL) while the tool has no key.
  const signalWatch = (ctx: ActionCtx) => ctx.capability('signal.watch@1') as unknown as Promise<SignalWatch>;
  // The router builds each provider's context itself; the argument is ignored.
  const NO_CTX = undefined as never;

  /** Hands one person's signal to the scoring tool (its `signal.recorded` hook). Old signals are not sent. */
  async function record(ctx: ActionCtx, s: SignalRow, source: keyof typeof SOURCE_KIND | string): Promise<boolean> {
    if (!s.personId || !isFresh(s.observedAt, ctx.now())) return false;
    const weight = (SOURCE_KIND as Record<string, { weight: number } | undefined>)[source]?.weight ?? 10;
    await ctx.emit('signal.recorded', {
      personId: s.personId,
      kind: s.kind,
      weight,
      detail: { url: s.url, author: s.author, title: titleOf(s.text) },
      title: titleOf(s.text),
      observedAt: s.observedAt.toISOString(),
    });
    return true;
  }

  /** The names of the contacts these signals are attached to (people.get; a person that is gone has no name). */
  async function contactNames(ctx: ActionCtx, rows: SignalRow[]): Promise<Map<string, string | null>> {
    const names = new Map<string, string | null>();
    for (const id of new Set(rows.map((r) => r.personId).filter((x): x is string => x !== null))) {
      try {
        const p = await ctx.run<unknown, { displayName?: string | null }>('people.get', { personId: id });
        names.set(id, p.displayName ?? null);
      } catch {
        names.set(id, null);
      }
    }
    return names;
  }

  const prospectRow = (r: SignalRow, names: Map<string, string | null>, now: Date): ProspectRow => ({
    resultId: r.id,
    kind: 'signal',
    title: titleOf(r.text),
    subtitle: r.author,
    savedAs: r.personId !== null ? { kind: 'person', id: r.personId } : null,
    facts: {
      kind: r.kind,
      url: r.url,
      at: r.observedAt.toISOString(),
      counts: isFresh(r.observedAt, now) ? 'yes' : 'no',
      company: r.author,
      domain: signalDomain(r.url),
      contactName: r.personId !== null ? (names.get(r.personId) ?? null) : null,
    },
  });

  const watchCreate = defineAction({
    id: 'intent_signals.watches.create',
    version: 1,
    title: 'Watch for buying signals',
    description:
      'Starts a watch for keywords on one source (hiring, technology or news) with the active provider and records it. Spends provider credit up to the cost limit (maxCostUsd, default and at most the maxCostUsdPerRun setting; an Apify run carries it as maxTotalChargeUsd), so a key waits for approval. Pass a small maxCostUsd: the default limit is the tool setting, and an approval for that amount can be refused by the daily or monthly spend limit of the workspace. The watch collects on the server: a background job fetches its signals about every minute under the confirmed maximum of this watch; intent_signals.watches.refresh fetches sooner. Without a key for the chosen provider it answers needs_key. Give a personId to attach what it finds to that person\'s intent score.',
    input: CreateInput,
    output: WatchView,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: false,
    /** The watch moves forward on the server (the refresh job) under this start's authority. */
    opensRun: (out) => ({ runId: out.id }),
    /** For the approval ticket: the most the run may cost is its cost limit. Only Apify is given that limit itself. */
    async estimateCost(ctx, input) {
      const inst = await repo.install(ctx.tx);
      // Refused before a person is asked to approve a run that could find nothing.
      if (inst.providerId === APIFY_ID) checkTechnologyActor(input.source, inst.settings.technologyActorId);
      const max = limitMicros(inst.settings.maxCostUsdPerRun, input.maxCostUsd);
      if (inst.providerId === EXA_ID) checkSearchLimit('Exa', searchPriceMicros(resultsPerSearch(input.keywords.length)), max);
      if (inst.providerId === BUILTWITH_ID) checkSearchLimit('BuiltWith', BUILTWITH_REQUEST_MICROS, max);
      const from = input.maxCostUsd !== undefined && max === Math.round(input.maxCostUsd * 1_000_000) ? 'maxCostUsd' : 'the maxCostUsdPerRun setting';
      const how = inst.providerId === 'apify' ? 'a hard limit sent to Apify with the run' : 'checked when results are fetched; the provider itself is given no limit';
      return { maxMicros: max, ...(BILLING[inst.providerId ?? ''] === 'credits' ? { moneyMicros: 0 } : {}), currency: 'USD', basis: `cost limit of ${usd(max)} (${from}): ${how}` };
    },
    async handler(ctx, input) {
      const inst = await repo.install(ctx.tx);
      // Never above what a person approved (the setting may have changed since the ticket).
      const limit = limitMicros(inst.settings.maxCostUsdPerRun, input.maxCostUsd);
      const approved = ctx.approvedMaxMicros;
      const capMicros = approved !== undefined && approved > 0 ? Math.min(limit, approved) : limit;
      const cap = await signalWatch(ctx);
      // The limit travels to the provider as a hard limit where it has one (Apify's
      // maxTotalChargeUsd); a provider without one ignores it and the next refresh stops the run.
      const startOpts: { idempotencyKey: string; maxCostUsd: number } = { idempotencyKey: ctx.idempotencyKey ?? randomUUID(), maxCostUsd: capMicros / 1_000_000 };
      const started = await cap.start(NO_CTX, { keywords: input.keywords, sources: [input.source] }, startOpts);
      const w = await repo.createWatch(ctx.tx, {
        name: input.name ?? `${input.source}: ${input.keywords.join(', ')}`.slice(0, 200),
        source: input.source,
        keywords: input.keywords,
        personId: input.personId ?? null,
        externalId: started.externalId,
        providerId: inst.providerId,
        maxItems: MAX_ITEMS,
        capMicros,
        now: ctx.now(),
      });
      await ctx.emit('intent_signals.watch_started', { watchId: w.id, source: w.source, keywords: w.keywords });
      return view(w);
    },
  });

  /**
   * One bounded step of a watch, on the caller's transaction (the job's `withRun`, or the
   * refresh action's own). At most one provider page: its signals and the new cursor are written
   * together. A poll of an Exa or BuiltWith watch can run paid searches (`PAGE_PRICE_MICROS`; mostly the
   * first one, later pages come from what the provider stored), so it is not idempotent: the watch is first marked
   * fetching (with its cursor) in a step of its own that commits before the vendor call. `owner` is
   * `job-owned` when the job made that mark in its previous step, `action` for the refresh action (one
   * transaction holds the row for the whole call). A mark older than `STALE_MS` that nobody owns is a
   * poll that was paid for and lost: its price is counted as spent on top of what the provider reports
   * (the recorded cost may then be higher than the provider charged, never lower) and the poll runs
   * again. A refused page (the run's confirmed maximum or a spend cap) stops the watch at budget. When
   * the watch leaves `running`, `run.finished` is emitted in the same transaction as that change, which
   * the guarded update makes happen once.
   */
  async function refreshStep(ctx: ActionCtx, watchId: string, owner: StepOwner = 'job'): Promise<StepResult> {
    const w = await repo.getWatch(ctx.tx, watchId, true);
    if (!w) throw new ZtrError('not_found', `watch "${watchId}" not found`);
    if (w.status !== 'running') return { done: true, more: false, watch: w };
    const price = PAGE_PRICE_MICROS[w.providerId ?? ''] ?? 0;
    let extra = 0;
    let note = hasOvercount(w.error) ? OVERCOUNT : null;
    if (price > 0) {
      const marked = isMarked(w.error);
      const stale = marked && ctx.now().getTime() - w.updatedAt.getTime() >= STALE_MS;
      if (owner === 'job' && !marked) {
        const error = MARK + (unmark(w.error) ?? '');
        await repo.updateWatch(ctx.tx, w.id, { status: w.status, costMicros: w.costMicros, nextOffset: w.nextOffset, signalCount: w.signalCount, error, updatedAt: ctx.now() });
        return { done: false, more: true, marked: true, watch: { ...w, error, updatedAt: ctx.now() } };
      }
      // Someone else's fresh mark: a poll in flight (the next step runs it). Wait until it is stale.
      if (owner === 'job' && !stale) return { done: false, more: false, watch: w };
      if (stale && owner !== 'job-owned') {
        extra = price;
        note = OVERCOUNT;
      }
    }
    const cap = await signalWatch(ctx);
    const kind = SOURCE_KIND[w.source];
    let { costMicros, nextOffset, signalCount } = w;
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
        // A watch that pays by the search ends (every further try would be refused, and counted); a run
        // at Apify goes on there and is free to read, so it waits for a working key.
        const said = String((err as Error).message).slice(0, 400);
        if (price > 0) status = 'failed';
        error = price > 0 ? `${said}; the signals fetched so far are kept` : `waiting: ${said}`;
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
      const added = await repo.addSignals(ctx.tx, { id: w.id, kind: kind.kind, personId: w.personId }, s.items);
      for (const sig of added) await record(ctx, sig, w.source);
      found = added.length;
      signalCount += added.length;
      const advanced = Math.max(0, s.nextOffset - nextOffset);
      nextOffset = Math.max(nextOffset, s.nextOffset);
      // A provider paid by the search answers with the cost of this call (0 comes with `cumulative`); one
      // that names none counts at the full price. Apify answers with the run's total so far.
      const real = Math.round(s.costMicros) || 0;
      costMicros = price > 0 ? costMicros + (real > 0 || s.cumulative === true ? real : price) : Math.max(costMicros, real);
      const terminal = TERMINAL[s.state];
      const drained = advanced < PAGE;
      if (!terminal && w.capMicros !== null && costMicros + extra > w.capMicros) {
        status = 'stopped_cost_cap';
        error = `stopped: the run cost more than the limit of ${(w.capMicros / 1_000_000).toFixed(2)} USD; the signals fetched so far are kept`;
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
    costMicros += extra;
    if (note) error = error ? `${note} ${error}` : note;
    const updatedAt = ctx.now();
    const changed = await repo.updateWatch(ctx.tx, w.id, { status, costMicros, nextOffset, signalCount, error, updatedAt });
    if (found > 0) await ctx.emit('intent_signals.signal_found', { watchId: w.id, count: found });
    if (changed && status !== 'running') {
      await ctx.emit('run.finished', { toolId: TOOL_ID, runId: w.id, kind: 'prospecting', found: signalCount, state: FINISHED_STATE[status] });
    }
    return { done: status !== 'running', more: status === 'running' && more, watch: { ...w, status, costMicros, nextOffset, signalCount, error, updatedAt } };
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

  const watchRefresh = defineAction({
    id: 'intent_signals.watches.refresh',
    version: 2,
    title: 'Fetch new signals',
    description:
      'Fetches what a watch has found so far now and stores each item as a signal (a background job also does this every minute, under the confirmed maximum of the watch). Signals of a person inside the 90-day window are sent to the scoring tool as intent. A run that has cost more than its cost limit is stopped and keeps the signals already fetched.',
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
    id: 'intent_signals.watches.list',
    version: 1,
    title: 'Signal watches',
    description: 'Lists signal watches, newest first. A running watch moves forward on the server every minute. `runs` lists them as prospecting runs (runId, title, state, found).',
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

  const signalsList = defineAction({
    id: 'intent_signals.signals.list',
    version: 1,
    title: 'Signals',
    description:
      'Lists signals, newest first, for a person, a watch (runId or watchId), or those not yet attached to anyone. `counts` is false once a signal is older than 90 days. `rows` repeats them as prospecting rows with the contact each is attached to (name and id) or, when none matches, the company to search for. Page with nextCursor.',
    input: SignalsListInput,
    output: SignalsListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const now = ctx.now();
      const offset = input.cursor ? Number(input.cursor) : 0;
      // One extra row tells whether another page follows.
      const limit = input.limit ?? 100;
      const all = await repo.listSignals(ctx.tx, { ...input, watchId: input.runId ?? input.watchId, limit: limit + 1, offset });
      const rows = all.slice(0, limit);
      const names = await contactNames(ctx, rows);
      return {
        signals: rows.map((r) => ({
          id: r.id,
          watchId: r.watchId,
          kind: r.kind,
          title: titleOf(r.text),
          body: r.text.length > 400 ? `${r.text.slice(0, 400)}...` : r.text,
          url: r.url,
          author: r.author,
          at: r.observedAt,
          counts: isFresh(r.observedAt, now),
          personId: r.personId,
        })),
        rows: rows.map((r) => prospectRow(r, names, now)),
        nextCursor: all.length > limit ? String(offset + limit) : null,
      };
    },
  });

  const signalAttach = defineAction({
    id: 'intent_signals.signals.attach',
    version: 1,
    title: 'Attach a signal to a person',
    description: 'Links a signal to a person so it feeds that person\'s intent score (when it is not older than 90 days).',
    input: AttachInput,
    output: AttachOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      const s = await repo.getSignal(ctx.tx, input.signalId);
      if (!s) throw new ZtrError('not_found', `signal "${input.signalId}" not found`);
      if (s.personId === input.personId) return { signalId: s.id, personId: input.personId, recorded: false };
      if (s.personId) throw new ZtrError('conflict', 'this signal already belongs to another person');
      await repo.attach(ctx.tx, s.id, input.personId);
      const source = (Object.entries(SOURCE_KIND).find(([, v]) => v.kind === s.kind)?.[0]) ?? 'news';
      const recorded = await record(ctx, { ...s, personId: input.personId }, source);
      return { signalId: s.id, personId: input.personId, recorded };
    },
  });

  const scoreAction = defineAction({
    id: 'intent_signals.score',
    version: 1,
    title: 'Intent from signals',
    description: 'The intent a person\'s signals add up to (0-100), counting only signals from the last 90 days and halving a weight every 30 days.',
    input: ScoreInput,
    output: ScoreOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.listSignals(ctx.tx, { personId: input.personId, limit: 500 });
      const sig = rows.map((r) => ({
        kind: r.kind,
        weight: Object.values(SOURCE_KIND).find((v) => v.kind === r.kind)?.weight ?? 10,
        observedAt: r.observedAt,
      }));
      const r = intentFromSignals(sig, ctx.now());
      return { personId: input.personId, intent: r.score, counted: r.counted, expired: r.expired, windowDays: SIGNAL_WINDOW_DAYS };
    },
  });

  const settingsUpdate = defineAction({
    id: 'intent_signals.settings.update',
    version: 1,
    title: 'Intent and signals settings',
    description: 'Saves the provider and the settings (most a run may cost in USD, the Apify hiring and technology Actor ids) through tools.configure.',
    input: SettingsInput,
    output: SettingsOutput,
    effects: ['admin'],
    permissions: ['modules:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const { providerId, ...rest } = input;
      const s = parseSettings(rest);
      const v = await ctx.run<unknown, { state: string }>('tools.configure', { id: TOOL_ID, providerId, settings: s });
      return { providerId, ...s, state: v.state };
    },
  });

  /** Background jobs (core `tools/background.ts` runs them as this tool, per workspace, while it is active). */
  const jobs = {
    [REFRESH_QUEUE]: { queue: REFRESH_QUEUE, everyMinutes: 1, singleton: true, handler: (ctx: ActionCtx) => refreshJob(ctx) },
  };

  const tool = defineTool({
    actions: [watchCreate, watchRefresh, watchesList, signalsList, signalAttach, scoreAction, settingsUpdate],
    providers: createProviders(),
    async exportPerson(ctx, personId) {
      return { signals: (await repo.listSignals(ctx.tx, { personId, limit: 10_000 })).map((r) => ({ kind: r.kind, url: r.url, author: r.author, text: r.text, observedAt: r.observedAt })) };
    },
    async purgePerson(ctx, personId) {
      return (await repo.purgePerson(ctx.tx, personId)) as unknown as void;
    },
  });
  return Object.assign(tool, { jobs });
}

export default createTool();
