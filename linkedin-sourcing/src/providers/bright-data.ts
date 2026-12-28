// Bright Data (alternative, never recommended): its ready dataset of public LinkedIn people, read
// through the Marketplace Dataset API. Public (logged-out) data only. `start` sends a filter and a
// record limit (`POST /datasets/filter`), `status` reads the snapshot's state and then its records.
// The LinkedIn people SCRAPERS take profile links only, so they cannot find anybody by job title.
// Shapes read on 2026-12-25 from https://docs.brightdata.com/api-reference/marketplace-dataset-api/
// (filter-dataset, filter-syntax, get-snapshot-meta, download-the-file-by-snapshot_id).
import { ZtrError, type JobState, type PeopleSearch, type PeopleSearchFilters, type PeopleSearchItem, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { countryName, parseSettings, person, plainApi, profileFilters, rec, requireKey, str } from '../common.js';

export const BRIGHT_DATA_ID = 'bright-data';
export const BRIGHT_DATA_BASE = 'https://api.brightdata.com/datasets';
/** Bright Data's dataset "LinkedIn people profiles"; the setting names another one. */
export const BRIGHT_DATA_DATASET = 'gd_l1viktl72bvl7bjuj0';
/** Per 1,000 records, pay as you go; a filter that matches nobody costs nothing (read 2026-12-25). */
export const BRIGHT_DATA_PRICE = { perThousandUsd: 2.5 } as const;
const recordsMicros = (records: number) => Math.round(records * BRIGHT_DATA_PRICE.perThousandUsd * 1000);
/** The id of a search nobody matched: Bright Data makes no snapshot for it (HTTP 422). */
const NOBODY = 'nobody';

const api = (ctx: ProviderCtx) =>
  plainApi(ctx, { base: BRIGHT_DATA_BASE, auth: { type: 'bearer' }, label: 'Bright Data' }, 'add money to your account at Bright Data');

/** The dataset filter: one of the job titles, one of the countries, and the search words in the title or the profile text. */
export function mapFilter(f: PeopleSearchFilters): Record<string, unknown> {
  const { titles, countries, keywords } = profileFilters('Bright Data', f);
  countries.forEach(countryName); // refuses anything but a two-letter code
  const filters: Record<string, unknown>[] = [
    ...(titles.length ? [{ name: 'position', operator: 'includes', value: titles }] : []),
    ...(countries.length ? [{ name: 'country_code', operator: 'in', value: countries }] : []),
    ...(keywords ? [{ operator: 'or', filters: ['position', 'about'].map((name) => ({ name, operator: 'includes', value: keywords })) }] : []),
  ];
  return filters.length === 1 ? filters[0]! : { operator: 'and', filters };
}

export function mapItem(raw: Record<string, unknown>): PeopleSearchItem | null {
  const id = str(raw.id);
  return person({
    name: raw.name ?? raw.full_name,
    title: raw.position ?? raw.headline,
    company: raw.current_company_name ?? rec(raw.current_company).name,
    // `id` is the last part of the profile link.
    linkedinUrl: raw.url ?? raw.input_url ?? (id && /^[\w%-]{3,150}$/.test(id) ? `https://www.linkedin.com/in/${id}` : undefined),
    country: raw.country_code,
  });
}

const STATUS: Record<string, JobState> = { scheduled: 'queued', building: 'running', ready: 'succeeded', failed: 'failed' };

/** The cost of one snapshot so far: core records only what was not recorded for it before. */
const snapshotCost = (id: string, costMicros: number) => ({ costMicros, cumulative: true as const, providerRunId: id });

const capability: PeopleSearch = {
  async start(ctx, i) {
    await requireKey(ctx, 'Bright Data');
    const settings = parseSettings(ctx.settings);
    const limit = Math.min(i.limit ?? Infinity, settings.maxRecordsPerRun);
    let out: Record<string, unknown>;
    try {
      out = rec(await api(ctx).post('/filter', { dataset_id: settings.brightDataDatasetId ?? BRIGHT_DATA_DATASET, records_limit: limit, filter: mapFilter(i) }));
    } catch (err) {
      if ((err as { details?: { status?: unknown } } | null)?.details?.status === 422) return { externalId: NOBODY, ...snapshotCost(NOBODY, 0) };
      throw err;
    }
    const id = str(out.snapshot_id);
    if (!id) throw new ZtrError('outcome_unknown', 'Bright Data returned no snapshot id; the search may have started');
    // Bright Data bills the records when it makes the snapshot: hold the most they can cost.
    return { externalId: id, ...snapshotCost(id, recordsMicros(limit)) };
  },
  async status(ctx, id, { offset, limit }) {
    await requireKey(ctx, 'Bright Data');
    if (id === NOBODY) return { state: 'succeeded', items: [], nextOffset: offset, ...snapshotCost(id, 0) };
    const meta = rec(await api(ctx).get(`/snapshots/${encodeURIComponent(id)}`));
    const state = STATUS[String(meta.status)] ?? 'running';
    // The unit of `cost` is not documented: read as dollars, and never above the price of the records.
    const records = typeof meta.dataset_size === 'number' && meta.dataset_size > 0 ? meta.dataset_size : 0;
    const cost = typeof meta.cost === 'number' && meta.cost > 0 ? Math.min(Math.round(meta.cost * 1_000_000), recordsMicros(records)) : 0;
    if (state !== 'succeeded') {
      const error = state === 'failed' ? { error: { code: 'unavailable' as const, message: 'Bright Data could not finish the search: try again later' } } : {};
      return { state, items: [], nextOffset: offset, ...snapshotCost(id, cost), ...error };
    }
    const body = await api(ctx).get<unknown>(`/snapshots/${encodeURIComponent(id)}/download`, { query: { format: 'json' } });
    if (!Array.isArray(body)) throw new ZtrError('unavailable', 'Bright Data returned an unexpected snapshot');
    const page = body.slice(offset, offset + Math.max(0, limit));
    const items = page.map((r) => mapItem(rec(r))).filter((x): x is PeopleSearchItem => x !== null);
    if (items.length > 0) await ctx.usage({ costMicros: 0, units: items.length, unit: 'records' });
    return { state, items, nextOffset: offset + page.length, ...snapshotCost(id, cost) };
  },
  /** Bright Data documents no way to stop a filter job; its record limit bounds what it costs. */
  async cancel(ctx) {
    await requireKey(ctx, 'Bright Data');
  },
  async count(_ctx, f) {
    return { count: f.limit ?? 100, costMicros: 0 };
  },
};

export function createBrightDataProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the Bright Data API key is not set' };
      try {
        await api(ctx).get('/list');
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'people.search@1': capability },
  };
}
