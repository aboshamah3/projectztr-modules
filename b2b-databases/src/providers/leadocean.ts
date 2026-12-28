// LeadOcean (recommended): licensed B2B people data. Counting an audience is free (`count: true` with
// `limit: 1`: no rows, no records); each person returned uses one record of the plan, and the answer says
// how many it billed (`meta.credits`). Pages follow `meta.nextCursor`, kept in the provider's store.
// Read on 2026-12-25: https://api.leadocean.io/openapi.json, https://api.leadocean.io/llms-full.txt and
// https://leadocean.io/docs/search. The body is flat (no `filters` wrapper) and the key goes in `x-api-key`.
// A filter LeadOcean did not apply is named in `meta.unsupportedFilters`: that count is refused, because the
// number would be too high and the people fetched after it would be the wrong ones.
import { ZtrError, type PeopleSearchFilters } from '@ztr/sdk';
import { departmentWords, industryKey, makeProvider, num, person, placeKey, rec, str, unexpected, type Api, type Backend } from '../common.js';
import { LEADOCEAN_INDUSTRIES } from './leadocean-industries.js';

export const LEADOCEAN_ID = 'leadocean';
export const LEADOCEAN_BASE = 'https://api.leadocean.io/v1';
/** What a count costs: nothing (LeadOcean's documentation: a count request bills no records). */
export const countBilling: 'free' | 'metered' = 'free';

/** LeadOcean's own seniority values: the form's, and `unknown`. */
const SENIORITY = ['owner', 'founder', 'c_suite', 'partner', 'vp', 'head', 'director', 'manager', 'senior', 'entry', 'intern', 'unknown'];
function seniorities(values: string[]): string[] {
  const out = values.map((v) => {
    const k = v.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (!SENIORITY.includes(k)) throw new ZtrError('invalid_input', `LeadOcean has no "${v}" level; use one of ${SENIORITY.join(', ')}`);
    return k;
  });
  return [...new Set(out)];
}

/** The form's departments in LeadOcean's job functions. It has none for product, data, consulting, real estate and media. */
const JOB_FUNCTION: Record<string, string> = {
  sales: 'Sales & Business Development',
  marketing: 'Advertising & Marketing',
  engineering: 'Engineering',
  design: 'Art, Culture and Creative Professionals',
  operations: 'Operations',
  finance: 'Finance & Accounting',
  human_resources: 'Human Resources',
  legal: 'Legal',
  customer_success: 'Customer/Client Service',
  support: 'Customer/Client Service',
  it: 'Information Technology',
  education: 'Education',
  medical: 'Healthcare & Human Services',
  general_management: 'General Business & Management',
};
const OTHER_JOB_FUNCTIONS = ['Construction', 'Manufacturing & Production', 'Other', 'Public Administration & Safety', 'Purchasing', 'Research & Development', 'Science', 'Supply Chain & Logistics', 'Writing/Editing'];

const INDUSTRY_BY_KEY = new Map(LEADOCEAN_INDUSTRIES.map((v) => [industryKey(v), v]));
/**
 * Names of the form's industry list (LinkedIn's, filter-choices.ts) that differ from LeadOcean's word
 * by more than `industryKey` ignores. Each match is unambiguous (read 2026-12-12).
 */
const INDUSTRY_ALIAS: Record<string, string> = {
  'electrical electronic manufacturing': 'Electrical and Electronic Manufacturing',
  'fund raising': 'Fundraising',
  'legislative office': 'Legislative Offices',
  'medical devices': 'Medical Device',
};

/**
 * An industry in LeadOcean's own catalogue word. One LeadOcean has no word for is refused before any
 * request: never dropped and never sent raw (LeadOcean refuses or matches nothing for it).
 */
export function leadoceanIndustry(value: string): string {
  const k = industryKey(value);
  const word = INDUSTRY_BY_KEY.get(k) ?? INDUSTRY_ALIAS[k];
  if (!word) throw new ZtrError('invalid_input', `LeadOcean has no "${value.trim()}" industry: remove it, or put it in the keywords instead`);
  return word;
}

/** Our filters in LeadOcean's names; `keywords` reads the person's own profile text. */
export function toFilters(f: PeopleSearchFilters): Record<string, unknown> {
  return {
    ...(f.titles?.length ? { title: f.titles } : {}),
    ...(f.seniorities?.length ? { seniority: seniorities(f.seniorities) } : {}),
    ...(f.departments?.length ? { jobFunction: departmentWords('LeadOcean', f.departments, JOB_FUNCTION, OTHER_JOB_FUNCTIONS) } : {}),
    ...(f.keywords ? { keywords: [f.keywords] } : {}),
    ...(f.companyDomains?.length ? { domain: f.companyDomains } : {}),
    ...(f.industries?.length ? { industry: [...new Set(f.industries.map(leadoceanIndustry))] } : {}),
    ...(f.employeeRanges?.length ? { employeeRange: f.employeeRanges } : {}),
    ...(f.countries?.length ? { country: f.countries } : {}),
  };
}

/** One people search, with the filters LeadOcean says it did not apply refused. */
async function search(api: Api, f: PeopleSearchFilters, o: Record<string, unknown>): Promise<{ data: unknown[]; meta: Record<string, unknown> }> {
  const body = rec(await api.post('/people/search', { ...toFilters(f), ...o }));
  const meta = rec(body.meta);
  const ignored = Array.isArray(meta.unsupportedFilters) ? meta.unsupportedFilters.map(str).filter(Boolean) : [];
  if (ignored.length > 0) throw new ZtrError('invalid_input', `LeadOcean did not apply these filters: ${ignored.join(', ')}. Remove them and count again`);
  if (!Array.isArray(body.data)) throw unexpected('LeadOcean');
  return { data: body.data, meta };
}

async function countOf(api: Api, f: PeopleSearchFilters): Promise<number> {
  const { meta } = await search(api, f, { count: true, limit: 1 });
  const total = num(meta.total);
  if (total === undefined) throw unexpected('LeadOcean');
  return total;
}

/** The credits an answer names; undefined when it names none (then the people returned are counted). */
const creditsOf = (v: unknown): { credits?: number } => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? { credits: v } : {});

export const leadoceanBackend: Backend = {
  id: LEADOCEAN_ID,
  label: 'LeadOcean',
  base: LEADOCEAN_BASE,
  auth: { type: 'header', name: 'x-api-key' },
  exactCount: true,
  refusals: {
    unit: 'records',
    noCredit: 'choose a paid plan at LeadOcean, then search again',
    noAccess: 'give the key the "search" right at LeadOcean, or check that the account is active',
  },
  check: (api) => api.get('/account'),
  // A count: the real search address and the right to search, without using a record.
  probe: {
    cost: 'free',
    async run(api) {
      await countOf(api, { titles: ['sales'] });
      return 0;
    },
  },
  async count(api, f) {
    return { count: await countOf(api, f), records: 0 };
  },
  async page(api, f, { offset, limit, ctx, runId }) {
    let cursor: string | undefined;
    if (offset > 0) {
      cursor = str(await ctx.store.get(placeKey('cursor', runId, offset)));
      if (!cursor) throw new ZtrError('unavailable', 'LeadOcean paging was interrupted; start a new search');
    }
    const { data, meta } = await search(api, f, { limit, ...(cursor ? { cursor } : {}) });
    const items = data
      .map((r) => {
        const profile = rec(rec(r).profile_data);
        const address = rec(profile.profile_address);
        const jobs = rec(rec(r).contact_data).contact_current_experiences;
        const job = rec(Array.isArray(jobs) ? jobs[0] : undefined);
        return person({
          name: str(profile.profile_full_name) ?? [str(profile.profile_first_name), str(profile.profile_last_name)].filter(Boolean).join(' '),
          title: job.job_title,
          company: job.company_name,
          domain: job.company_domain,
          linkedinUrl: profile.profile_url,
          country: str(address.country_code) ?? address.country,
        });
      })
      .filter((x) => x !== null);
    const next = str(meta.nextCursor);
    if (next) await ctx.store.set(placeKey('cursor', runId, offset + data.length), next);
    return { items, returned: data.length, last: !next, ...creditsOf(meta.credits) };
  },
};

export const createLeadoceanProvider = () => makeProvider(leadoceanBackend);
