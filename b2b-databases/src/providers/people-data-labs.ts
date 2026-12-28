// People Data Labs Person Search (alternative, user key in `X-Api-Key`). Every record returned is
// one credit, a count call returns one record (size 1) and so costs one credit. Paged with `from`.
// Read on 2026-12-25: https://docs.peopledatalabs.com/docs/reference-person-search-api and its pages on
// fields, errors, job-title-levels, job-title-roles and location-countries. A search that matches nobody
// is answered with HTTP 404 and costs nothing; 402 means the plan's credits are used up.
import { ZtrError, type PeopleSearchFilters } from '@ztr/sdk';
import { departmentWords, makeProvider, paidProbe, num, person, plainCountryName, rec, unexpected, type Api, type Backend } from '../common.js';

export const PDL_ID = 'people-data-labs';
export const PDL_BASE = 'https://api.peopledatalabs.com/v5';
/** What a count costs: the count call returns one record, which is one credit. */
export const countBilling: 'free' | 'metered' = 'metered';

const lower = (xs: string[] | undefined) => (xs ?? []).map((x) => x.trim().toLowerCase()).filter((x) => x !== '');

// The form's values in PDL's words. Its job_title_levels are cxo, owner, partner, vp, director, manager,
// senior, entry, training, unpaid; a level not listed here is sent lower-case as it is. It has no role
// for data, it, consulting, real_estate, media and general_management: those are refused.
const PDL_LEVEL: Record<string, string> = { c_suite: 'cxo', founder: 'owner', head: 'director', intern: 'training' };
const PDL_ROLE: Record<string, string> = {
  sales: 'sales',
  marketing: 'marketing',
  engineering: 'engineering',
  product: 'product',
  design: 'creative',
  operations: 'operations',
  finance: 'finance',
  human_resources: 'human_resources',
  legal: 'legal',
  customer_success: 'support',
  support: 'support',
  education: 'education',
  medical: 'health',
};
const OTHER_ROLES = ['advisory', 'analyst', 'fulfillment', 'hospitality', 'manufacturing', 'partnerships', 'professional_service', 'public_service', 'research', 'sales_engineering', 'trade', 'unemployed'];
/** Two of PDL's country names differ from the everyday name; it takes names, never codes. */
const PDL_COUNTRY: Record<string, string> = { GM: 'the gambia', GS: 'south georgia and the south sandwich islands' };
const countryWord = (code: string): string => PDL_COUNTRY[code.trim().toUpperCase()] ?? (plainCountryName(code) ?? code).toLowerCase();
const pdlWords = (xs: string[] | undefined, table: Record<string, string>) => [...new Set(lower(xs).map((x) => table[x] ?? x))];

/** Elasticsearch-style query PDL expects. */
export function toQuery(f: PeopleSearchFilters): Record<string, unknown> {
  const must: unknown[] = [];
  if (f.titles?.length) must.push({ bool: { should: f.titles.map((t) => ({ match: { job_title: t.toLowerCase() } })), minimum_should_match: 1 } });
  if (f.seniorities?.length) must.push({ terms: { job_title_levels: pdlWords(f.seniorities, PDL_LEVEL) } });
  if (f.departments?.length) must.push({ terms: { job_title_role: departmentWords('People Data Labs', f.departments, PDL_ROLE, OTHER_ROLES) } });
  if (f.companyDomains?.length) must.push({ terms: { job_company_website: lower(f.companyDomains) } });
  if (f.industries?.length) must.push({ terms: { job_company_industry: lower(f.industries) } });
  if (f.employeeRanges?.length) must.push({ terms: { job_company_size: f.employeeRanges } });
  if (f.countries?.length) must.push({ terms: { location_country: f.countries.map(countryWord) } });
  if (f.keywords) must.push({ match: { job_title: f.keywords.toLowerCase() } });
  return { bool: { must: must.length > 0 ? must : [{ exists: { field: 'full_name' } }] } };
}

/** One person search; a 404 is PDL's way to say that nobody matches. */
async function search(api: Api, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  try {
    return rec(await api.post('/person/search', { ...body, dataset: 'all' }));
  } catch (err) {
    if (err instanceof ZtrError && rec(err.details).status === 404) return { total: 0, data: [] };
    throw err;
  }
}

export const pdlBackend: Backend = {
  id: PDL_ID,
  label: 'People Data Labs',
  base: PDL_BASE,
  auth: { type: 'header', name: 'x-api-key' },
  exactCount: true,
  refusals: { noCredit: 'wait for the next month or choose a larger plan at People Data Labs' },
  check: (api) => api.get('/autocomplete', { query: { field: 'title', text: 'sales', size: 1 } }),
  // One search of size 1: one credit.
  probe: { cost: paidProbe(PDL_ID, 1, 'one People Data Labs search of 1 person (1 credit)'), run: async (api) => (await pdlBackend.count(api, { titles: ['sales'] })).records },
  async count(api, f) {
    const body = await search(api, { query: toQuery(f), size: 1 });
    const total = num(body.total);
    if (total === undefined) throw unexpected('People Data Labs');
    const returned = Array.isArray(body.data) ? body.data.length : 0;
    return { count: total, records: returned };
  },
  async page(api, f, { offset, limit }) {
    const body = await search(api, { query: toQuery(f), size: limit, from: offset });
    if (!Array.isArray(body.data)) throw unexpected('People Data Labs');
    const items = body.data
      .map((r) => rec(r))
      .map((r) =>
        person({
          name: r.full_name,
          title: r.job_title,
          company: r.job_company_name,
          website: r.job_company_website,
          linkedinUrl: r.linkedin_url,
          country: r.location_country,
        }),
      )
      .filter((x) => x !== null);
    return { items, returned: body.data.length };
  },
};

export const createPdlProvider = () => makeProvider(pdlBackend);
