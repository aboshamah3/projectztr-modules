// Lusha Prospecting Contacts (alternative, user key in the `api_key` header, API v3). A search
// returns contact previews (no emails or phones) and is charged per result through Lusha's
// `api_search` action, so every result returned is reported as a record. The response carries
// `pagination.total` (exact when `totalGuaranteed`), so `count` is one smallest page (10 results,
// Lusha's minimum page size) and is metered. Paged with `pagination.page` (0 to 1000) and
// `pagination.size` (10 to 100): the offset is mapped to a page and the leading rows are dropped.
// Reference: https://docs.lusha.com/api-reference/prospecting/prospecting-contacts.md (read 2026-12-25).
// `billing.creditsCharged` is what a call really took.
import { DEPARTMENTS, ZtrError, type PeopleSearchFilters } from '@ztr/sdk';
import { clean, makeProvider, paidProbe, num, person, rec, str, unexpected, type Api, type Backend } from '../common.js';
import { LUSHA_MIN_PAGE, PAGE_PEOPLE, pageSizeFor } from '../prices.js';

export const LUSHA_ID = 'lusha';
export const LUSHA_BASE = 'https://api.lusha.com/v3';
export const LUSHA_EGRESS = ['api.lusha.com'] as const;
export const LUSHA_SIGNUP_URL = 'https://www.lusha.com/';
export const LUSHA_KEY_URL = 'https://dashboard.lusha.com/api/manage-api-keys';
/** What a count costs: the count call returns one smallest page, and each result is charged. */
export const countBilling: 'free' | 'metered' = 'metered';
export const countAvailable = true;
export const MIN_PAGE_SIZE = LUSHA_MIN_PAGE;
export const MAX_PAGE_SIZE = PAGE_PEOPLE;
export { pageSizeFor };
export const MAX_PAGE = 1000;

/** `11-50` → `{ min: 11, max: 50 }`, `10001+` → `{ min: 10001 }`. */
export function sizeRange(r: string): { min: number; max?: number } {
  const m = /^\s*(\d+)\s*(?:-\s*(\d+)|\+)\s*$/.exec(r);
  if (!m) throw new ZtrError('invalid_input', `Lusha needs company sizes like 11-50 or 10001+ (got "${r}")`);
  const min = Number(m[1]);
  return m[2] !== undefined ? { min, max: Number(m[2]) } : { min };
}

const titleCase = (s: string) => s.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
const DEPARTMENT: Record<string, string> = { it: 'Information Technology' };

/**
 * Our filters in Lusha's names. Lusha's seniority filter takes its own numeric ids, so only
 * numeric seniorities are passed; a named one (for example "director") is refused rather than
 * dropped, because dropping it would widen a paid search.
 */
export function toFilters(f: PeopleSearchFilters): Record<string, unknown> {
  const contacts: Record<string, unknown> = {};
  const companies: Record<string, unknown> = {};
  const titles = clean(f.titles);
  if (titles.length) contacts.jobTitles = titles;
  const seniorities = clean(f.seniorities);
  if (seniorities.length) {
    if (!seniorities.every((s) => /^\d+$/.test(s))) {
      throw new ZtrError('invalid_input', 'Lusha filters seniority by its own level numbers: remove the seniority filter or use job titles instead');
    }
    contacts.seniorityIds = seniorities.map(Number);
  }
  // Lusha shows its list of departments only with a key. Its documentation writes them as
  // names (Sales, Business Development), so the form's go as names too.
  const departments = clean(f.departments).map((d) => DEPARTMENT[d.toLowerCase()] ?? titleCase(DEPARTMENTS.find((x) => x.value === d)?.label ?? d));
  if (departments.length) contacts.departments = departments;
  const countries = clean(f.countries).map((c) => c.toUpperCase());
  if (countries.length) contacts.countries = countries;
  const kw = f.keywords?.trim();
  if (kw && kw.length > 200) throw new ZtrError('invalid_input', 'Lusha takes keywords of at most 200 characters');
  if (kw) contacts.searchText = kw;
  const domains = clean(f.companyDomains).map((d) => d.toLowerCase());
  if (domains.length) companies.domains = domains;
  const industries = clean(f.industries);
  if (industries.length) companies.industriesLabels = industries;
  const sizes = clean(f.employeeRanges);
  if (sizes.length) companies.sizes = sizes.map(sizeRange);
  return {
    ...(Object.keys(contacts).length ? { contacts: { include: contacts } } : {}),
    ...(Object.keys(companies).length ? { companies: { include: companies } } : {}),
  };
}

/** One prospecting call. */
const search = async (api: Api, f: PeopleSearchFilters, page: number, size: number): Promise<Record<string, unknown>> =>
  rec(await api.post('/contacts/prospecting', { pagination: { page, size }, filters: toFilters(f) }));

/** The credits an answer says it took; undefined when it does not say (then the people returned are counted). */
function creditsOf(body: Record<string, unknown>): { credits?: number } {
  const n = rec(body.billing).creditsCharged;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? { credits: n } : {};
}

export const lushaBackend: Backend = {
  id: LUSHA_ID,
  label: 'Lusha',
  base: LUSHA_BASE,
  auth: { type: 'header', name: 'api_key' },
  // `total` is exact only when Lusha says `totalGuaranteed`; treated as an estimate.
  exactCount: false,
  refusals: { noAccess: 'check at Lusha that the account is active and its plan includes the API' },
  check: (api) => api.get('/account/usage'),
  // The smallest page Lusha serves is MIN_PAGE_SIZE people, one credit each.
  probe: { cost: paidProbe(LUSHA_ID, 1, `one Lusha search page of ${MIN_PAGE_SIZE} people (${MIN_PAGE_SIZE} credits)`), run: async (api) => (await lushaBackend.count(api, { titles: ['sales'] })).records },
  async count(api, f) {
    const body = await search(api, f, 0, MIN_PAGE_SIZE);
    const total = num(rec(body.pagination).total);
    if (total === undefined || !Array.isArray(body.results)) throw unexpected('Lusha');
    return { count: total, records: body.results.length, ...creditsOf(body) };
  },
  async page(api, f, { offset, limit }) {
    const size = pageSizeFor(offset, limit);
    const pageNo = Math.floor(offset / size);
    if (pageNo > MAX_PAGE) return { items: [], returned: 0, last: true };
    const skip = offset - pageNo * size;
    const body = await search(api, f, pageNo, size);
    const results = body.results;
    if (!Array.isArray(results)) throw unexpected('Lusha');
    const rows = results.slice(skip, skip + limit).map((r) => rec(r));
    const items = rows
      .map((r) => {
        const job = r.jobTitle;
        const company = rec(r.company);
        return person({
          name: str(r.fullName) ?? [str(r.firstName), str(r.lastName)].filter(Boolean).join(' '),
          title: typeof job === 'string' ? job : rec(job).title,
          company: company.name,
          domain: company.domain,
          linkedinUrl: rec(r.socialLinks).linkedin,
          country: rec(r.location).country,
        });
      })
      .filter((x) => x !== null);
    const total = num(rec(body.pagination).total);
    const last = results.length < size || pageNo >= MAX_PAGE || (total !== undefined && offset + rows.length >= total);
    return { items, returned: rows.length, ...(last ? { last: true } : {}), ...creditsOf(body) };
  },
};

export const createLushaProvider = () => makeProvider(lushaBackend);
