// RocketReach People Search (alternative, user key in the `Api-Key` header). Search returns
// profiles without contact details and spends no lookup credits; it counts against the plan's
// search quota, so a fetch costs nothing here. (An account on RocketReach's Universal Credits pays one
// credit per page of up to 100; the price of those is agreed with RocketReach and not published.) The documented response is a bare
// array of profiles with no total, so an audience cannot be counted before a search: `count`
// answers "not available" without calling RocketReach. Paged with a 1-based `start` index
// (1 to 10,000) and `page_size` (1 to 100).
// Reference: https://docs.rocketreach.co/reference/people-search-api (read 2026-12-25).
import { ZtrError, type PeopleSearchFilters } from '@ztr/sdk';
import { clean, departmentWords, makeProvider, person, plainCountryName, rec, str, unexpected, type Backend } from '../common.js';

export const ROCKETREACH_ID = 'rocketreach';
export const ROCKETREACH_BASE = 'https://api.rocketreach.co/api/v2';
export const ROCKETREACH_EGRESS = ['api.rocketreach.co'] as const;
export const ROCKETREACH_SIGNUP_URL = 'https://rocketreach.co/signup';
export const ROCKETREACH_KEY_URL = 'https://rocketreach.co/account?section=nav_gen_api';
/** No count call is made (the API has no total), so counting costs nothing. */
export const countBilling: 'free' | 'metered' = 'free';
/** RocketReach's search response carries no total: an audience cannot be sized before a search. */
export const countAvailable = false;
/** The deepest result RocketReach serves for one query (`start` is at most 10,000). */
export const MAX_START = 10_000;
export const MAX_PAGE_SIZE = 100;

/** `GB` → `United Kingdom`: RocketReach's `geo` filter takes place names. */
export const countryName = (code: string): string => plainCountryName(code) ?? code.trim();

/**
 * RocketReach's management levels, from the list its People Search reference links to
 * (docs.rocketreach.co/reference/people-search-api, "full list of management levels" spreadsheet,
 * read 2026-12-12): Founder/Owner, C-Level, Vice President (formerly VP), Head, Director, Manager,
 * Senior, Individual Contributor, Entry, Intern, Volunteer. Keyed by the form's canonical values and
 * by those words themselves (lower case). RocketReach has no partner level, so a partner seniority is
 * refused rather than guessed: a search uses the plan's quota.
 */
const MANAGEMENT_LEVEL: Record<string, string> = {
  owner: 'Founder/Owner',
  founder: 'Founder/Owner',
  'founder/owner': 'Founder/Owner',
  c_suite: 'C-Level',
  'c-level': 'C-Level',
  vp: 'Vice President',
  'vice president': 'Vice President',
  head: 'Head',
  director: 'Director',
  manager: 'Manager',
  senior: 'Senior',
  'individual contributor': 'Individual Contributor',
  entry: 'Entry',
  intern: 'Intern',
  volunteer: 'Volunteer',
};

/** Each seniority in RocketReach's word; one it has no level for is refused before any request. */
export function managementLevels(values: string[]): string[] {
  const out = values.map((v) => {
    const hit = MANAGEMENT_LEVEL[v.trim().toLowerCase()];
    if (!hit) throw new ZtrError('invalid_input', `RocketReach has no "${v}" level; use one of ${[...new Set(Object.values(MANAGEMENT_LEVEL))].join(', ')}`);
    return hit;
  });
  return [...new Set(out)];
}

/**
 * The form's departments in RocketReach's words, from the same spreadsheet (read 2026-12-25). It has none
 * for consulting, media and general_management.
 */
const DEPARTMENT: Record<string, string | readonly string[]> = {
  sales: 'Sales',
  marketing: 'Marketing',
  engineering: ['Product & Engineering', 'Software Development', 'Web Development', 'DevOps', 'Mechanical Engineering', 'Electrical Engineering', 'Project Engineering', 'Quality Assurance'],
  product: 'Product Management',
  design: ['Graphic Design', 'Product Design', 'Web Design'],
  operations: 'Operations',
  finance: 'Finance',
  human_resources: 'HR',
  legal: 'Legal',
  customer_success: 'Customer Success',
  support: 'Customer Service / Support',
  it: 'Information Technology',
  data: 'Data Science',
  education: 'Education',
  medical: 'Health',
  real_estate: 'Real Estate',
};
const OTHER_DEPARTMENTS = ['C-Suite', 'Public Relations (PR)', 'Accounting', 'Recruiting', 'Information Security', 'Artificial Intelligence / Machine Learning'];

/** Our filters in RocketReach's `query` names; every filter is an array except `keyword`. */
export function toQuery(f: PeopleSearchFilters): Record<string, unknown> {
  const q: Record<string, unknown> = {};
  const set = (k: string, v: string[]) => {
    if (v.length > 0) q[k] = v;
  };
  set('current_title', clean(f.titles));
  set('management_levels', managementLevels(clean(f.seniorities)));
  set('department', departmentWords('RocketReach', f.departments, DEPARTMENT, OTHER_DEPARTMENTS));
  set('company_domain', clean(f.companyDomains).map((d) => d.toLowerCase()));
  set('company_industry', clean(f.industries));
  set('company_size', clean(f.employeeRanges));
  set('geo', clean(f.countries).map(countryName));
  const kw = f.keywords?.trim();
  if (kw) q.keyword = kw;
  return q;
}

/** The documented 201 body is a bare array; a `{ profiles: [...] }` wrapper is accepted as well. */
function profilesOf(body: unknown): unknown[] | null {
  if (Array.isArray(body)) return body;
  const p = rec(body).profiles;
  return Array.isArray(p) ? p : null;
}

export const rocketreachBackend: Backend = {
  id: ROCKETREACH_ID,
  label: 'RocketReach',
  base: ROCKETREACH_BASE,
  auth: { type: 'header', name: 'Api-Key' },
  exactCount: false,
  // The account call checks the key and uses no credits.
  check: (api) => api.get('/account/'),
  // One profile per page: a search request of the plan's quota, no lookup credits.
  probe: {
    cost: 'free',
    async run(api) {
      if (!profilesOf(await api.post('/person/search', { query: toQuery({ titles: ['sales'] }), start: 1, page_size: 1 }))) throw unexpected('RocketReach');
      return 0;
    },
  },
  async count() {
    throw new ZtrError('unavailable', 'RocketReach cannot count an audience before a search: run the search with a limit instead', {
      countAvailable: false,
    });
  },
  async page(api, f, { offset, limit }) {
    const start = offset + 1;
    if (start > MAX_START) return { items: [], returned: 0, last: true };
    const pageSize = Math.max(1, Math.min(limit, MAX_PAGE_SIZE, MAX_START - offset));
    const body = await api.post('/person/search', { query: toQuery(f), start, page_size: pageSize });
    const profiles = profilesOf(body);
    if (!profiles) throw unexpected('RocketReach');
    const items = profiles
      .map((r) => rec(r))
      .map((r) =>
        person({
          name: r.name,
          title: r.current_title,
          company: r.current_employer,
          domain: str(r.current_employer_domain) ?? r.current_employer_website,
          linkedinUrl: r.linkedin_url,
          country: str(r.country_code) ?? r.country,
        }),
      )
      .filter((x) => x !== null);
    return { items, returned: profiles.length, ...(offset + profiles.length >= MAX_START ? { last: true } : {}) };
  },
};

export const createRocketreachProvider = () => makeProvider(rocketreachBackend);
