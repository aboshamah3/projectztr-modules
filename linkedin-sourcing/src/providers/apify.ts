// Apify (recommended): a logged-out LinkedIn profile-search Actor bound to people.search@1 through
// `apifyCapability`; every call goes through `ctx.fetch`. The Actor id is a setting because Actors
// change. Only public (logged-out) profile data is requested: the input never carries a cookie or
// session. An Actor run cannot be counted for free, so `count` answers the most a run may fetch.
import { ZtrError, type AsyncCapability, type PeopleSearch, type PeopleSearchFilters, type PeopleSearchItem, type ProviderImpl } from '@ztr/sdk';
import { apifyCapability, bindApifyPreset, findApifyPreset } from '@ztr/sdk/providers/apify';
import { DEFAULT_APIFY_ACTOR, countryName, parseSettings, person, plainApi, profileFilters, rec, requireKey, str } from '../common.js';
import { ENGAGERS_PRESETS, PROBE_POST_URL, postReactions, presetsForKind, type PostEngagersInput } from './apify-engagers.js';

export const APIFY_ID = 'apify';
export const APIFY_BASE = 'https://api.apify.com/v2';
/** The most one run may cost: the highest limit sent with a start, and its price in `tool.json`. */
export const MAX_JOB_COST_USD = 25;

/** The default Actor's price in `Short` mode: per search page of up to 25 profiles, nothing per profile (read 2026-12-25). */
export const PROFILE_SEARCH_PRICE = { perPageUsd: 0.1, pageSize: 25 } as const;
const searchPages = (limit: number) => Math.max(1, Math.ceil(limit / PROFILE_SEARCH_PRICE.pageSize));
/** The most one profile search with the default Actor may cost: its pages. $0.10 is also the smallest limit the Actor takes. */
export const searchCapUsd = (limit: number): number => Math.round(searchPages(limit) * PROFILE_SEARCH_PRICE.perPageUsd * 100) / 100;

/**
 * Actor input (input schema of the default Actor, read 2026-12-25). Places are names, not codes
 * ("UK" finds Ukraine), and `takePages` stops a narrow search from paging on. Companies can be given
 * as LinkedIn company links only, so a company website is refused.
 */
export function mapInput(f: PeopleSearchFilters): Record<string, unknown> {
  const { titles, countries, keywords } = profileFilters('Apify', f);
  const limit = f.limit ?? 100;
  return {
    profileScraperMode: 'Short',
    maxItems: limit,
    startPage: 1,
    takePages: searchPages(limit),
    ...(titles.length ? { currentJobTitles: titles } : {}),
    ...(countries.length ? { locations: countries.map(countryName) } : {}),
    ...(keywords ? { searchQuery: keywords } : {}),
  };
}

export function mapItem(raw: Record<string, unknown>): PeopleSearchItem | null {
  const positions = raw.currentPosition ?? raw.currentPositions;
  const position = rec(Array.isArray(positions) ? positions[0] : positions);
  const location = rec(raw.location);
  return person({
    name: str(raw.fullName) ?? [str(raw.firstName), str(raw.lastName)].filter(Boolean).join(' '),
    title: raw.position ?? position.title ?? raw.headline,
    company: position.companyName ?? raw.companyName,
    linkedinUrl: raw.linkedinUrl ?? raw.profileUrl,
    country: rec(location.parsed).countryCode ?? location.countryCode,
  });
}

const capability: PeopleSearch = (() => {
  const bound = (ctx: { settings: unknown }, limit = 0) => {
    const actor = parseSettings(ctx.settings).apifyActorId;
    // The price of another Actor is not known here: it keeps the highest limit.
    const maxTotalChargeUsd = actor === DEFAULT_APIFY_ACTOR ? searchCapUsd(limit) : MAX_JOB_COST_USD;
    return apifyCapability<PeopleSearchFilters, PeopleSearchItem>(actor, mapInput, mapItem, {
      limits: { timeoutSecs: 900, maxTotalChargeUsd, startPriceUsd: MAX_JOB_COST_USD },
    });
  };
  return {
    async start(ctx, i, o) {
      await requireKey(ctx, 'Apify');
      const limit = Math.min(i.limit ?? Infinity, parseSettings(ctx.settings).maxRecordsPerRun);
      return bound(ctx, limit).start(ctx, { ...i, limit }, o);
    },
    async status(ctx, id, o) {
      await requireKey(ctx, 'Apify');
      const r = await bound(ctx).status(ctx, id, o);
      // Apify's own run cost comes back in `costMicros` (router ledger); the units are the records read.
      if (r.items.length > 0) await ctx.usage({ costMicros: 0, units: r.items.length, unit: 'records' });
      return r;
    },
    async cancel(ctx, id) {
      await requireKey(ctx, 'Apify');
      return bound(ctx).cancel(ctx, id);
    },
    async count(_ctx, f) {
      return { count: f.limit ?? 100, costMicros: 0 };
    },
  };
})();

/** The capability of the post-engagers source (this tool's own; no other tool provides it). */
export const ENGAGERS_CAPABILITY = 'post.engagers@1';
/** Input of one engagers job: one kind per job (the tool starts two jobs for `both`) and the job's cost cap. */
export type EngagersJobInput = PostEngagersInput & {
  /** The most this job may cost, in USD (Apify: the run's `maxTotalChargeUsd`). */
  maxCostUsd?: number;
};
export type PostEngagers = AsyncCapability<EngagersJobInput, PeopleSearchItem>;

/** The cost cap of a job in USD: the asked one, within one cent and the presets' own limit. */
export function jobCapUsd(maxCostUsd: unknown): number {
  const v = typeof maxCostUsd === 'number' && Number.isFinite(maxCostUsd) ? maxCostUsd : MAX_JOB_COST_USD;
  return Math.min(MAX_JOB_COST_USD, Math.max(0.01, Math.round(v * 100) / 100));
}

/**
 * Post engagers on Apify: one preset run per job (`post-comments` or `post-reactions`), with the
 * job's cost cap as the run's `maxTotalChargeUsd`. The external id carries the preset id
 * (`<preset>:<run id>`), so `status` maps rows with the right preset.
 */
export const apifyEngagers: PostEngagers = (() => {
  const parse = (externalId: string) => {
    const i = externalId.indexOf(':');
    if (i <= 0) throw new ZtrError('not_found', `apify engagers run "${externalId.slice(0, 80)}" not found`);
    return { preset: findApifyPreset(ENGAGERS_PRESETS, externalId.slice(0, i)), runId: externalId.slice(i + 1) };
  };
  return {
    async start(ctx, i, o) {
      await requireKey(ctx, 'Apify');
      const presets = presetsForKind(i.kind);
      if (presets.length !== 1) throw new ZtrError('invalid_input', 'one kind per job: comments or reactions');
      const preset = presets[0]!;
      const limits = { ...(preset.limits ?? {}), maxTotalChargeUsd: jobCapUsd(i.maxCostUsd), startPriceUsd: MAX_JOB_COST_USD };
      const r = await bindApifyPreset({ ...preset, limits }).capability.start(ctx, i, o);
      return { ...r, externalId: `${preset.id}:${r.externalId}` };
    },
    async status(ctx, externalId, o) {
      await requireKey(ctx, 'Apify');
      const { preset, runId } = parse(externalId);
      const r = await bindApifyPreset(preset).capability.status(ctx, runId, o);
      if (r.items.length > 0) await ctx.usage({ costMicros: 0, units: r.items.length, unit: 'records' });
      return r;
    },
    async cancel(ctx, externalId) {
      await requireKey(ctx, 'Apify');
      const { preset, runId } = parse(externalId);
      return bindApifyPreset(preset).capability.cancel(ctx, runId);
    },
  };
})();

/** The most the Apify test call may cost, in USD: also the run's own charge limit. */
export const PROBE_MAX_USD = 0.01;
/** How long the test call waits for its run to finish, in total. */
const PROBE_WAIT_MS = 9_000;

export interface ApifyProviderOptions {
  /** Pause between polls of the test run (default 1500 ms). Tests shorten it. */
  probePollMs?: number;
}

/**
 * The test call: one real Actor run (the reactions preset, one post, one person at most) with a
 * charge limit of one cent, so a key that signs in but has no credit, or cannot start Actors, is
 * found out now. It waits a few seconds for the run; a run still going is stopped and counts as
 * accepted. Its real cost goes through `ctx.usage`.
 */
function apifyProbe(o: ApifyProviderOptions): NonNullable<ProviderImpl['probe']> {
  const pollMs = o.probePollMs ?? 1500;
  return {
    cost: { maxMicros: Math.round(PROBE_MAX_USD * 1_000_000), basis: 'one Apify run on a single post, limited to $0.01' },
    async run(ctx) {
      const cap = bindApifyPreset({ ...postReactions, limits: { ...(postReactions.limits ?? {}), maxTotalChargeUsd: PROBE_MAX_USD, timeoutSecs: 60 } }).capability;
      let costMicros = 0;
      try {
        const { externalId } = await cap.start(ctx, { postUrls: [PROBE_POST_URL], kind: 'reactions', limit: 1 }, { idempotencyKey: `probe-${Date.now()}` });
        const until = Date.now() + PROBE_WAIT_MS;
        for (;;) {
          const s = await cap.status(ctx, externalId, { offset: 0, limit: 1 });
          costMicros = Math.max(costMicros, s.costMicros);
          if (s.state === 'succeeded') return { ok: true, message: 'Apify ran the test and finished' };
          if (s.state === 'failed' || s.state === 'timed_out' || s.state === 'cancelled') {
            return { ok: false, message: s.error?.message ?? `the Apify test run ${s.state === 'cancelled' ? 'was cancelled' : s.state.replace('_', ' ')}` };
          }
          if (Date.now() >= until) {
            // Still running: it started, which is what the key had to prove. Stop it so it costs no more.
            await cap.cancel(ctx, externalId).catch(() => undefined);
            return { ok: true, message: 'Apify accepted and started the test run (stopped before it finished)' };
          }
          await new Promise((r) => setTimeout(r, pollMs));
        }
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      } finally {
        if (costMicros > 0) await ctx.usage({ costMicros, units: 1, unit: 'probe' });
      }
    },
  };
}

export function createApifyProvider(o: ApifyProviderOptions = {}): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the Apify API token is not set' };
      try {
        await plainApi(ctx, { base: APIFY_BASE, auth: { type: 'bearer' }, label: 'Apify' }, 'add credit or choose a larger plan at Apify').get('/users/me');
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    probe: apifyProbe(o),
    // `post.engagers@1` is this tool's own capability (not in the SDK's typed map).
    capabilities: { 'people.search@1': capability, ...({ [ENGAGERS_CAPABILITY]: apifyEngagers } as object) },
  };
}
