// Prospeo Search Person (alternative, the user's key in `X-KEY`; the same key the enrichment tool
// uses). Reference: https://prospeo.io/api-docs/search-person, /filters-documentation,
// /enum/departments and /enum/industries, read 2026-12-25. One credit per result page of up to 25 people (a page already paid for in the last 30
// days is free); emails and phones are never in the search answer. There is no separate count
// call: a count is page 1 of the search, so it costs one credit when anything matches.
// Prospeo answers most errors with HTTP 400 and an `error_code` (INVALID_API_KEY, NO_RESULTS,
// INSUFFICIENT_CREDITS, ...); `prospeoCtx` reads that code before the shared JSON client maps the
// status, so a bad key is `invalid_credentials` and "no results" is a count of 0.
import { ZtrError, type PeopleSearch, type PeopleSearchFilters, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { backendProbe, departmentWords, industryKey, makeProvider, noCreditError, paidProbe, num, person, plainCountryName, rec, str, unexpected, wrongKeyError, type Api, type Backend } from '../common.js';
import { PROSPEO_INDUSTRIES, PROSPEO_INDUSTRY_ALIAS } from './prospeo-industries.js';

export const PROSPEO_ID = 'prospeo';
export const PROSPEO_BASE = 'https://api.prospeo.io';
export const PROSPEO_EGRESS = ['api.prospeo.io'] as const;
/** Prospeo's fixed page size. */
export const PAGE_SIZE = 25;
/** Prospeo serves at most 1,000 pages (25,000 people) per query. */
export const MAX_PAGE = 1000;
/** What a count costs: page 1 of the search, one credit when anything matches. */
export const countBilling: 'free' | 'metered' = 'metered';
/** The count is Prospeo's `pagination.total_count`, the real total. */
export const countExact = true;

/** Prospeo's seniority values, keyed by the lower-case words people type. */
const SENIORITY: Record<string, string> = {
  'c-suite': 'C-Suite',
  'c suite': 'C-Suite',
  c_suite: 'C-Suite',
  csuite: 'C-Suite',
  cxo: 'C-Suite',
  'c-level': 'C-Suite',
  executive: 'C-Suite',
  director: 'Director',
  entry: 'Entry',
  'founder/owner': 'Founder/Owner',
  founder: 'Founder/Owner',
  owner: 'Founder/Owner',
  head: 'Head',
  intern: 'Intern',
  manager: 'Manager',
  partner: 'Partner',
  senior: 'Senior',
  'vice president': 'Vice President',
  vp: 'Vice President',
};

/** Prospeo's headcount buckets (`company_headcount_range`). */
const BUCKETS: [string, number, number][] = [
  ['1-10', 1, 10],
  ['11-20', 11, 20],
  ['21-50', 21, 50],
  ['51-100', 51, 100],
  ['101-200', 101, 200],
  ['201-500', 201, 500],
  ['501-1000', 501, 1000],
  ['1001-2000', 1001, 2000],
  ['2001-5000', 2001, 5000],
  ['5001-10000', 5001, 10000],
  ['10000+', 10001, Number.POSITIVE_INFINITY],
];

/** `11-50`, `10001+`, `1,000-5,000` → bounds; undefined when unreadable. */
export function parseRange(s: string): [number, number] | undefined {
  const t = s.replace(/[\s,]/g, '');
  const open = /^(\d+)\+$/.exec(t);
  if (open) return [Number(open[1]), Number.POSITIVE_INFINITY];
  const m = /^(\d+)-(\d+)$/.exec(t);
  if (m && Number(m[1]) <= Number(m[2])) return [Number(m[1]), Number(m[2])];
  return undefined;
}

/** Every Prospeo bucket that overlaps one of our ranges (so nobody in a range is left out). */
export function toBuckets(ranges: string[]): string[] {
  const out = new Set<string>();
  for (const r of ranges) {
    const b = parseRange(r);
    if (!b) throw new ZtrError('invalid_input', `Prospeo: company size "${r}" is not a range like 11-50 or 10001+`);
    for (const [name, lo, hi] of BUCKETS) if (lo <= b[1] && hi >= b[0]) out.add(name);
  }
  return [...out];
}

/** `GB` → `United Kingdom`: Prospeo's location filter takes place names, not codes. */
export function countryName(code: string): string {
  const name = plainCountryName(code);
  if (!name) throw new ZtrError('invalid_input', `Prospeo: "${code}" is not a two-letter country code`);
  return name;
}

/** The form's departments in Prospeo's words. It has none for media and general_management. */
const DEPARTMENT: Record<string, string> = {
  sales: 'Sales',
  marketing: 'Marketing',
  engineering: 'Engineering & Technical',
  product: 'Product',
  design: 'Design',
  operations: 'Operations',
  finance: 'Finance',
  human_resources: 'Human Resources',
  legal: 'Legal',
  customer_success: 'Customer Success',
  support: 'Customer Service / Support',
  it: 'Information Technology',
  data: 'Data Science & Analysis',
  consulting: 'Consulting',
  education: 'Education & Coaching',
  medical: 'Medical & Health',
  real_estate: 'Real Estate',
};
const OTHER_DEPARTMENTS = ['C-Suite', 'Public Relations'];

const INDUSTRY_BY_KEY = new Map(PROSPEO_INDUSTRIES.map((v) => [industryKey(v), v]));
/** An industry in Prospeo's own words (one name may be two of them); one it has no word for is refused. */
export function prospeoIndustries(value: string): readonly string[] {
  const k = industryKey(value);
  const own = INDUSTRY_BY_KEY.get(k);
  const words = own ? [own] : PROSPEO_INDUSTRY_ALIAS[k];
  if (!words) throw new ZtrError('invalid_input', `Prospeo has no "${value.trim()}" industry: remove it, or put it in the keywords instead`);
  return words;
}

/** Our filters in Prospeo's names. Throws invalid_input, before any request, for values it cannot take. */
export function toFilters(f: PeopleSearchFilters): Record<string, unknown> {
  const seniorities = (f.seniorities ?? []).map((s) => {
    const v = SENIORITY[s.trim().toLowerCase()];
    if (!v) throw new ZtrError('invalid_input', `Prospeo: unknown seniority "${s}"; use one of ${[...new Set(Object.values(SENIORITY))].join(', ')}`);
    return v;
  });
  if (f.keywords && (f.keywords.length < 3 || f.keywords.length > 100)) throw new ZtrError('invalid_input', 'Prospeo takes keywords of 3 to 100 characters');
  const out: Record<string, unknown> = {
    ...(f.titles?.length ? { person_job_title: { include: f.titles, match_mode: 'CONTAINS' } } : {}),
    ...(seniorities.length ? { person_seniority: { include: [...new Set(seniorities)] } } : {}),
    ...(f.departments?.length ? { person_department: { include: departmentWords('Prospeo', f.departments, DEPARTMENT, OTHER_DEPARTMENTS) } } : {}),
    ...(f.countries?.length ? { person_location_search: { include: f.countries.map(countryName) } } : {}),
    ...(f.companyDomains?.length ? { company: { websites: { include: f.companyDomains } } } : {}),
    ...(f.industries?.length ? { company_industry: { include: [...new Set(f.industries.flatMap(prospeoIndustries))] } } : {}),
    ...(f.employeeRanges?.length ? { company_headcount_range: toBuckets(f.employeeRanges) } : {}),
    ...(f.keywords ? { company_keywords: { include: [f.keywords] } } : {}),
  };
  if (Object.keys(out).length === 0) throw new ZtrError('invalid_input', 'Prospeo needs at least one filter');
  return out;
}

const emptyAnswer = () => ({ error: false, results: [], pagination: { current_page: 1, per_page: PAGE_SIZE, total_page: 0, total_count: 0 } });

/**
 * Reads Prospeo's HTTP 400 `error_code` before the shared client maps the status. No key, URL or
 * response body goes into a message; only Prospeo's own description of a rejected filter does.
 */
export function prospeoCtx(ctx: ProviderCtx): ProviderCtx {
  const wrapped = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const res = await ctx.fetch(input, init);
    if (res.status !== 400) return res;
    const text = await res.text().catch(() => '');
    let body: Record<string, unknown> = {};
    try {
      body = rec(JSON.parse(text));
    } catch {
      /* not JSON: the shared mapping below */
    }
    switch (str(body.error_code)) {
      case 'NO_RESULTS':
        return new Response(JSON.stringify(emptyAnswer()), { status: 200, headers: { 'content-type': 'application/json' } });
      case 'INVALID_API_KEY':
        throw wrongKeyError('Prospeo', 400);
      case 'INSUFFICIENT_CREDITS':
        throw noCreditError('Prospeo', { status: 400 });
      case 'PLAN_REQUIRED':
        throw new ZtrError('invalid_input', 'Prospeo: one of these filters needs a higher Prospeo plan', { status: 400 });
      case 'INVALID_FILTERS': {
        const why = str(body.filter_error)?.slice(0, 200);
        throw new ZtrError('invalid_input', `Prospeo did not accept the filters${why ? `: ${why}` : ''}`, { status: 400 });
      }
      case 'SERVICE_TEMPORARILY_UNAVAILABLE':
      case 'INTERNAL_ERROR':
        throw new ZtrError('unavailable', 'Prospeo is temporarily unavailable', { status: 400 });
      default:
        return new Response(text, { status: 400, headers: res.headers });
    }
  }) as typeof fetch;
  return { ...ctx, fetch: wrapped };
}

async function searchPage(api: Api, f: PeopleSearchFilters, page: number) {
  const body = rec(await api.post('/search-person', { page, filters: toFilters(f) }));
  if (body.error === true || !Array.isArray(body.results)) throw unexpected('Prospeo');
  // `free: true`: this page was paid for in the last 30 days and costs nothing now.
  return { results: body.results as unknown[], pagination: rec(body.pagination), credits: body.free === true || body.results.length === 0 ? 0 : 1 };
}

export const prospeoBackend: Backend = {
  id: PROSPEO_ID,
  label: 'Prospeo',
  base: PROSPEO_BASE,
  auth: { type: 'header', name: 'x-key' },
  exactCount: countExact,
  // Free by Prospeo's documentation.
  check: (api) => api.get('/account-information'),
  // Page 1 of a search: one credit when anyone matches.
  probe: { cost: paidProbe(PROSPEO_ID, 1, 'one Prospeo search page (1 credit)'), run: async (api) => (await prospeoBackend.count(api, { titles: ['sales'] })).records },
  async count(api, f) {
    const { results, pagination, credits } = await searchPage(api, f, 1);
    const total = num(pagination.total_count);
    if (total === undefined) throw unexpected('Prospeo');
    // One credit for the page when it holds anyone; reported as one record.
    return { count: total, records: results.length > 0 ? 1 : 0, credits };
  },
  async page(api, f, { offset, limit }) {
    const rows: Record<string, unknown>[] = [];
    let page = Math.floor(offset / PAGE_SIZE) + 1;
    let skip = offset % PAGE_SIZE;
    let last = page > MAX_PAGE;
    let credits = 0;
    while (!last && rows.length < limit) {
      const { results, pagination, credits: paid } = await searchPage(api, f, page);
      credits += paid;
      rows.push(...results.slice(skip, skip + (limit - rows.length)).map((r) => rec(r)));
      const totalPages = num(pagination.total_page);
      if (results.length < PAGE_SIZE || totalPages === undefined || page >= totalPages || page >= MAX_PAGE) last = true;
      page += 1;
      skip = 0;
    }
    const items = rows
      .map((r) => {
        const p = rec(r.person);
        const c = rec(r.company);
        return person({
          name: p.full_name ?? [str(p.first_name), str(p.last_name)].filter(Boolean).join(' '),
          title: p.current_job_title,
          company: c.name,
          domain: c.domain ?? c.website,
          linkedinUrl: p.linkedin_url,
          country: str(rec(p.location).country_code) ?? rec(p.location).country,
        });
      })
      .filter((x) => x !== null);
    return { items, returned: rows.length, last, credits };
  },
};

/** The provider, with Prospeo's HTTP 400 error codes read on every call. */
export function createProspeoProvider(): ProviderImpl {
  const base = makeProvider(prospeoBackend);
  const cap = base.capabilities['people.search@1'] as PeopleSearch;
  const search: PeopleSearch = {
    count: (ctx, f) => cap.count(prospeoCtx(ctx), f),
    start: (ctx, i, o) => cap.start(prospeoCtx(ctx), i, o),
    status: (ctx, id, o) => cap.status(prospeoCtx(ctx), id, o),
    cancel: (ctx, id) => cap.cancel(prospeoCtx(ctx), id),
  };
  const probe = backendProbe(prospeoBackend);
  return {
    check: (ctx) => base.check(prospeoCtx(ctx)),
    ...(probe ? { probe: { cost: probe.cost, run: (ctx: ProviderCtx) => probe.run(prospeoCtx(ctx)) } } : {}),
    capabilities: { 'people.search@1': search },
  };
}
