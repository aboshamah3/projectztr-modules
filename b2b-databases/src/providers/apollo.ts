// Apollo People API Search (alternative, the user's own key only: Apollo's terms do not allow
// giving other people access through your key). Search returns no emails or phones and spends no
// Apollo credits; it is rate limited by plan, so each record is reported as a record unit.
// Paged by page number: the offset is mapped to a page and the leading rows are dropped.
// Checked against https://docs.apollo.io/reference/people-api-search on 2026-12-25: POST
// /mixed_people/api_search, key in x-api-key, every filter is a QUERY parameter (arrays as `name[]`),
// 0 credits, up to 100 per page and 500 pages, response has `total_entries` and `people` (first_name,
// last_name_obfuscated, title, organization.name; no email, phone, LinkedIn URL or domain).
//
// Key check: GET /auth/health answers 200 {"healthy":true,"is_logged_in":false} for any key,
// a wrong one or none (seen 2026-12-10), so the check reads is_logged_in. Apollo keys are scoped:
// a valid key that was not given People API Search (or a free account without a work email) gets
// 403 ENDPOINT_ACCESS_DENIED from the search, which says so instead of "rejected the key".
import { ZtrError, type PeopleSearchFilters } from '@ztr/sdk';
import { clean, makeProvider, num, person, plainCountryName, rec, unexpected, type Api, type Backend } from '../common.js';

export const APOLLO_ID = 'apollo';
export const APOLLO_BASE = 'https://api.apollo.io/api/v1';
/** Apollo documents people search as 0 credits (free accounts included, with a work email). */
export const countBilling: 'free' | 'metered' = 'free';

/**
 * Our filters in Apollo's names. The form's seniority values are Apollo's own person_seniorities
 * values (owner, founder, c_suite, partner, vp, head, director, manager, senior, entry, intern), so
 * they pass unchanged. Company sizes are two numbers with a comma, places are names. Apollo's search has
 * no department parameter and its industry words are not listed: both are refused, never dropped.
 */
export function toBody(f: PeopleSearchFilters): Record<string, unknown> {
  if (clean(f.departments).length) throw new ZtrError('invalid_input', 'Apollo cannot search by department: remove it, or put it in the job titles instead');
  if (clean(f.industries).length) throw new ZtrError('invalid_input', 'Apollo cannot search by industry here: remove it, or put it in the keywords instead');
  return {
    ...(f.titles?.length ? { person_titles: f.titles } : {}),
    ...(f.seniorities?.length ? { person_seniorities: f.seniorities } : {}),
    ...(f.keywords ? { q_keywords: f.keywords } : {}),
    ...(f.companyDomains?.length ? { q_organization_domains_list: f.companyDomains } : {}),
    ...(f.employeeRanges?.length ? { organization_num_employees_ranges: f.employeeRanges.map(sizeRange) } : {}),
    ...(f.countries?.length ? { person_locations: f.countries.map((c) => plainCountryName(c) ?? c) } : {}),
  };
}

/** `11-50` → `11,50`; `10001+` → `10001,10000000` (Apollo's ranges have two ends). */
const sizeRange = (r: string): string => r.replace(/[\s,]/g, '').replace(/^(\d+)\+$/, '$1-10000000').replace('-', ',');

/** Apollo reads filters from the query string, arrays as `name[]=a&name[]=b`. */
export function toQuery(f: PeopleSearchFilters, page: number, perPage: number): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(toBody(f))) {
    if (Array.isArray(v)) for (const x of v) q.append(`${k}[]`, String(x));
    else q.set(k, String(v));
  }
  q.set('page', String(page));
  q.set('per_page', String(perPage));
  return q.toString();
}

/** What a 403 from People API Search means: the key works but may not call this endpoint. */
export const APOLLO_NO_SEARCH_ACCESS =
  'Apollo accepted the key, but it may not use People API Search (HTTP 403). In Apollo, open Settings, Integrations, API Keys, ' +
  'edit this key and select api/v1/mixed_people/api_search (or turn on "Set as master key"), then click Connect again. ' +
  'Apollo also requires a free account to be registered with a work email address.';

/** People API Search, with a 403 explained (the key is valid; its scope or plan is not). */
async function search(api: Api, query: string): Promise<Record<string, unknown>> {
  try {
    return rec(await api.post(`/mixed_people/api_search?${query}`));
  } catch (err) {
    if (err instanceof ZtrError && rec(err.details).status === 403) throw new ZtrError('invalid_credentials', APOLLO_NO_SEARCH_ACCESS, { status: 403 });
    throw err;
  }
}

export const apolloBackend: Backend = {
  id: APOLLO_ID,
  label: 'Apollo',
  base: APOLLO_BASE,
  auth: { type: 'header', name: 'x-api-key' },
  exactCount: true,
  async check(api) {
    const health = rec(await api.get('/auth/health'));
    if (health.is_logged_in !== true) throw new ZtrError('invalid_credentials', 'Apollo did not accept the API key: enter a working key for Apollo');
  },
  // One person per page, 0 credits by Apollo's documentation.
  probe: { cost: 'free', run: async (api) => (await apolloBackend.count(api, { titles: ['sales'] })).records },
  async count(api, f) {
    const body = await search(api, toQuery(f, 1, 1));
    const total = num(rec(body.pagination).total_entries ?? body.total_entries);
    if (total === undefined) throw unexpected('Apollo');
    return { count: total, records: 0 };
  },
  async page(api, f, { offset, limit }) {
    const pageNo = Math.floor(offset / limit) + 1;
    const skip = offset - (pageNo - 1) * limit;
    const body = await search(api, toQuery(f, pageNo, limit));
    const people = body.people ?? body.contacts;
    if (!Array.isArray(people)) throw unexpected('Apollo');
    const rows = people.slice(skip).map((r) => rec(r));
    const items = rows
      .map((r) => {
        const org = rec(r.organization);
        return person({
          name: r.name ?? [r.first_name, r.last_name_obfuscated ?? r.last_name].filter((x) => typeof x === 'string').join(' '),
          title: r.title,
          company: org.name,
          domain: org.primary_domain ?? org.website_url,
          linkedinUrl: r.linkedin_url,
          country: r.country,
        });
      })
      .filter((x) => x !== null);
    return { items, returned: rows.length };
  },
};

export const createApolloProvider = () => makeProvider(apolloBackend);
