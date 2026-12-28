// Apify (alternative): named lead-database presets (`apify-presets.ts`) bound to
// people.search@1 through the SDK's `bindApifyPreset`; every call goes through `ctx.fetch`. The
// person picks a preset by id in the tool settings (`apifyPreset`); there is no free Actor id. The run
// cost is Apify's own reported usage. An Actor run cannot be counted for free, so `count` answers the
// most the run is allowed to fetch (not exact) and reports no usage.
import { ZtrError, jsonApi, type AsyncCapability, type PeopleSearch, type PeopleSearchFilters, type PeopleSearchItem, type ProviderImpl } from '@ztr/sdk';
import { bindApifyPreset, findApifyPreset } from '@ztr/sdk/providers/apify';
import { rec, unexpected } from '../common.js';
import { APIFY_PRESETS, DEFAULT_APIFY_PRESET, DEFAULT_PRESET_LIMIT, type PeoplePreset } from './apify-presets.js';

export const APIFY_ID = 'apify';
export const APIFY_BASE = 'https://api.apify.com/v2';
/**
 * What a count costs: nothing, because no Actor runs for it (the "count" is only the most a run
 * may fetch, shown as an upper bound).
 */
export const countBilling: 'free' | 'metered' = 'free';

/**
 * The preset named in the settings (`apifyPreset`). Unset: an install saved before presets whose
 * `apifyActorId` names a preset's Actor keeps it; anything else gets the default. An unknown preset
 * id is refused (invalid_input), never run as an Actor id.
 */
export function presetFor(settings: unknown): PeoplePreset {
  const v = (settings && typeof settings === 'object' ? settings : {}) as Record<string, unknown>;
  if (typeof v.apifyPreset === 'string' && v.apifyPreset.trim() !== '') return findApifyPreset(APIFY_PRESETS, v.apifyPreset.trim());
  const legacy = typeof v.apifyActorId === 'string' ? v.apifyActorId.trim().replace('~', '/') : undefined;
  return APIFY_PRESETS.find((p) => p.actorId === legacy) ?? findApifyPreset(APIFY_PRESETS, DEFAULT_APIFY_PRESET);
}

/**
 * A started run carries its preset in the external id (`apify-preset:<preset>:<run id>`), so a
 * preset changed after `start` never maps that run's rows with another preset's mapper.
 */
const PINNED = /^apify-preset:([a-z0-9-]+):(.+)$/;

/** The external id for a run of `preset`. */
export const pinRun = (presetId: string, runId: string): string => `apify-preset:${presetId}:${runId}`;

/** The preset and Apify run id of an external id; a run started before pinning uses the settings' preset. */
export function runOf(settings: unknown, externalId: string): { preset: PeoplePreset; runId: string } {
  const m = PINNED.exec(externalId);
  if (m) return { preset: findApifyPreset(APIFY_PRESETS, m[1]!), runId: m[2]! };
  return { preset: presetFor(settings), runId: externalId };
}

/** The id Apify's Console knows an Actor by, for one that needs an approval there. */
const CONSOLE_ID: Record<string, string> = { 'leads-finder': 'IoSHqwTR9YGhzccez' };

/**
 * Apify refuses an Actor that asks for full access to the account until the account holder has approved it
 * once in the Apify Console (docs.apify.com, Permissions, read 2026-12-25): no API call can do that.
 */
function explainStart(err: unknown, preset: PeoplePreset): unknown {
  const d = err instanceof ZtrError ? rec(err.details) : {};
  if (!(err instanceof ZtrError) || d.type !== 'full-permission-actor-not-approved') return err;
  const where = `https://console.apify.com/actors/${CONSOLE_ID[preset.id] ?? preset.actorId.replace('/', '~')}?approvePermissions=true`;
  return new ZtrError(err.code, `Apify wants you to approve this search once: open ${where}, approve "${preset.title}" and search again, or choose another Apify search in the settings of this tool`, d);
}

/** Binds the preset named in the settings at start, and the run's own preset after that. */
const capability: PeopleSearch = (() => {
  const bind = (preset: PeoplePreset): AsyncCapability<PeopleSearchFilters, PeopleSearchItem> => bindApifyPreset(preset).capability;
  return {
    async start(ctx, i, o) {
      const preset = presetFor(ctx.settings);
      // A run under a person's approval carries its approved maximum (`maxCostUsd`, set by
      // b2b_databases.search.start); Apify then stops charging there itself (`maxTotalChargeUsd`).
      const max = (o as { maxCostUsd?: unknown }).maxCostUsd;
      const capped =
        typeof max === 'number' && Number.isFinite(max) && max > 0
          ? { ...preset, limits: { ...(preset.limits ?? {}), maxTotalChargeUsd: Math.min(preset.limits?.maxTotalChargeUsd ?? max, max) } }
          : preset;
      const r = await bind(capped)
        .start(ctx, i, o)
        .catch((err: unknown) => {
          throw explainStart(err, preset);
        });
      // With the amount held for the run, under the run's own id: the ledger replaces it by the real cost.
      return { ...r, externalId: pinRun(preset.id, r.externalId) };
    },
    async status(ctx, id, o) {
      const run = runOf(ctx.settings, id);
      const r = await bind(run.preset).status(ctx, run.runId, o);
      // Apify's own run cost comes back in `costMicros` (router ledger); the units are the records read.
      if (r.items.length > 0) await ctx.usage({ costMicros: 0, units: r.items.length, unit: 'records' });
      return r;
    },
    async cancel(ctx, id) {
      const run = runOf(ctx.settings, id);
      return bind(run.preset).cancel(ctx, run.runId);
    },
    async count(ctx, f) {
      // Not available from any preset: the most the run may fetch, free. Unknown presets still refuse.
      presetFor(ctx.settings);
      return { count: f.limit ?? DEFAULT_PRESET_LIMIT, costMicros: 0 };
    },
  };
})();

export function createApifyProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the Apify API token is not set' };
      try {
        await jsonApi(ctx, { base: APIFY_BASE, auth: { type: 'bearer' }, label: 'Apify' }).get('/users/me');
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    // Free: read the chosen preset's Actor with this token (a run would cost money). Proves the token can see it.
    probe: {
      cost: 'free',
      async run(ctx) {
        if (!(await ctx.secret())) return { ok: false, message: 'the Apify API token is not set' };
        try {
          const preset = presetFor(ctx.settings);
          const body = await jsonApi(ctx, { base: APIFY_BASE, auth: { type: 'bearer' }, label: 'Apify' }).get(`/acts/${preset.actorId.replace('/', '~')}`);
          if (!body || typeof body !== 'object' || !('data' in body)) throw unexpected('Apify');
          return { ok: true };
        } catch (err) {
          if (err instanceof ZtrError) return { ok: false, message: err.message };
          throw err;
        }
      },
    },
    capabilities: { 'people.search@1': capability },
  };
}

export { APIFY_PRESETS, DEFAULT_APIFY_PRESET };
