// Icypeas Find People (alternative, the user's key as is in `Authorization`, no scheme; the same
// key the enrichment tool uses). Reference: https://api-doc.icypeas.com/reference/find-people and
// https://api-doc.icypeas.com/openapi.json, read 2026-12-25. Counting (`/find-people/count`) is free
// by the documentation; each person fetched costs 0.02 Icypeas credit. Pages are chained with a
// `pagination.token` (valid 15 minutes from the answer that issued it), kept in the provider's store
// under the run id and offset. Icypeas answers validation problems (and running out of credits)
// with HTTP 200, `success: false` and `validationErrors`.
// Icypeas has no seniority or department filter: a search that asks for one is refused before any
// request instead of silently returning a wider audience.
import { ZtrError, type PeopleSearchFilters } from '@ztr/sdk';
import { PROVIDER_CREDIT, countryCodeOf, makeProvider, noCreditError, paidProbe, num, person, placeKey, rec, str, unexpected, type Api, type Backend } from '../common.js';

export const ICYPEAS_ID = 'icypeas';
export const ICYPEAS_BASE = 'https://app.icypeas.com/api';
export const ICYPEAS_EGRESS = ['app.icypeas.com'] as const;
/** Icypeas's largest page. */
export const MAX_PAGE_SIZE = 200;
/** What a count costs: nothing (Icypeas's documentation of `/find-people/count`). */
export const countBilling: 'free' | 'metered' = 'free';
/** The count is Icypeas's `total`, the real total. */
export const countExact = true;

/** `11-50`, `10001+` → bounds; undefined when unreadable. */
function parseRange(s: string): [number, number | undefined] | undefined {
  const t = s.replace(/[\s,]/g, '');
  const open = /^(\d+)\+$/.exec(t);
  if (open) return [Number(open[1]), undefined];
  const m = /^(\d+)-(\d+)$/.exec(t);
  if (m && Number(m[1]) <= Number(m[2])) return [Number(m[1]), Number(m[2])];
  return undefined;
}

/**
 * Icypeas takes one headcount range per search, so several ranges become the one range that covers
 * them all (from the smallest lower bound to the largest upper bound).
 */
export function toHeadcount(ranges: string[]): Record<string, number> {
  let lo = Number.POSITIVE_INFINITY;
  let hi: number | undefined = 0;
  for (const r of ranges) {
    const b = parseRange(r);
    if (!b) throw new ZtrError('invalid_input', `Icypeas: company size "${r}" is not a range like 11-50 or 10001+`);
    lo = Math.min(lo, b[0]);
    hi = hi === undefined || b[1] === undefined ? undefined : Math.max(hi, b[1]);
  }
  return { '>=': lo, ...(hi !== undefined ? { '<=': hi } : {}) };
}

/** Our filters as an Icypeas query. Throws invalid_input, before any request, for what it cannot filter on. */
export function toQuery(f: PeopleSearchFilters): Record<string, unknown> {
  if (f.seniorities?.length) throw new ZtrError('invalid_input', 'Icypeas cannot filter by seniority: put the level in the job titles instead (for example "VP Sales")');
  if (f.departments?.length) throw new ZtrError('invalid_input', 'Icypeas cannot filter by department: put it in the job titles or keywords instead');
  const q: Record<string, unknown> = {
    ...(f.titles?.length ? { currentJobTitle: { include: f.titles } } : {}),
    ...(f.countries?.length ? { location: { include: f.countries.map((c) => c.trim().toUpperCase()) } } : {}),
    ...(f.companyDomains?.length ? { currentCompanyWebsite: { include: f.companyDomains } } : {}),
    ...(f.industries?.length ? { 'currentCompany.industry': { include: f.industries } } : {}),
    ...(f.employeeRanges?.length ? { 'currentCompany.headcount': toHeadcount(f.employeeRanges) } : {}),
    ...(f.keywords ? { keyword: { include: [f.keywords] } } : {}),
  };
  if (Object.keys(q).length === 0) throw new ZtrError('invalid_input', 'Icypeas needs at least one filter');
  return q;
}

/** `success: false` answers (HTTP 200) as errors; messages carry only Icypeas's error type and field. */
function failed(body: Record<string, unknown>): ZtrError {
  const errs = Array.isArray(body.validationErrors) ? body.validationErrors.map((e) => rec(e)) : [];
  const types = errs.map((e) => str(e.type) ?? '');
  if (types.includes('InsufficientCredits')) return noCreditError('Icypeas');
  if (types.includes('UnpaidSubscriptionError')) return new ZtrError('quota_exhausted', 'Icypeas is waiting for a payment for your plan: pay it at Icypeas, then search again', { reason: PROVIDER_CREDIT });
  if (types.includes('InvalidPaginationTokenError')) return new ZtrError('unavailable', 'Icypeas paging expired; start a new search');
  if (errs.length === 0) return unexpected('Icypeas');
  const what = errs
    .slice(0, 3)
    .map((e) => [str(e.field), str(e.type)].filter(Boolean).join(': '))
    .join('; ');
  return new ZtrError('invalid_input', `Icypeas did not accept the search (${what})`);
}

const answer = (raw: unknown): Record<string, unknown> => {
  const body = rec(raw);
  if (body.success === false) throw failed(body);
  if (body.success !== true) throw unexpected('Icypeas');
  return body;
};

/** `Paris, Ile-de-France, France` → `FR`; nothing when the address does not end with a country (`Austin, Texas`). */
const countryOf = (address: unknown): string | undefined => countryCodeOf(str(address)?.split(',').pop() ?? '');

async function countOf(api: Api, f: PeopleSearchFilters): Promise<number> {
  const total = num(answer(await api.post('/find-people/count', { query: toQuery(f) })).total);
  if (total === undefined) throw unexpected('Icypeas');
  return total;
}

export const icypeasBackend: Backend = {
  id: ICYPEAS_ID,
  label: 'Icypeas',
  base: ICYPEAS_BASE,
  auth: { type: 'header', name: 'authorization' },
  exactCount: countExact,
  // A free count of a broad audience proves the key without spending a credit.
  check: (api) => countOf(api, { titles: ['sales'] }),
  // The smallest search: one person. The free count is the key check above, so this one runs the search itself.
  probe: {
    cost: paidProbe(ICYPEAS_ID, 1, 'one Icypeas search of 1 person (0.02 credit)'),
    async run(api) {
      const body = answer(await api.post('/find-people', { query: toQuery({ titles: ['sales'] }), pagination: { size: 1 } }));
      if (!Array.isArray(body.leads)) throw unexpected('Icypeas');
      return body.leads.length;
    },
  },
  async count(api, f) {
    // Free by the documentation; reported as one call with no records.
    return { count: await countOf(api, f), records: 0 };
  },
  async page(api, f, { offset, limit, ctx, runId }) {
    let token: string | undefined;
    if (offset > 0) {
      token = str(await ctx.store.get(placeKey('icypeas-token', runId, offset)));
      if (!token) throw new ZtrError('unavailable', 'Icypeas paging was interrupted; start a new search');
    }
    const size = Math.max(1, Math.min(limit, MAX_PAGE_SIZE));
    const body = answer(await api.post('/find-people', { query: toQuery(f), pagination: token ? { token, size } : { size } }));
    if (!Array.isArray(body.leads)) throw unexpected('Icypeas');
    const leads = body.leads.map((r) => rec(r));
    const items = leads
      .map((r) =>
        person({
          name: [str(r.firstname), str(r.lastname)].filter(Boolean).join(' '),
          title: r.lastJobTitle,
          company: r.lastCompanyName,
          website: r.lastCompanyWebsite,
          linkedinUrl: r.profileUrl,
          country: countryOf(r.address),
        }),
      )
      .filter((x) => x !== null);
    const next = str(rec(body.pagination).token);
    if (next) await ctx.store.set(placeKey('icypeas-token', runId, offset + leads.length), next);
    return { items, returned: leads.length, last: !next };
  },
};

export const createIcypeasProvider = () => makeProvider(icypeasBackend);
