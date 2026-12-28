// Hunter Domain Search (alternative): the people Hunter knows at one company. It needs exactly one company
// website and takes no other filter, so a search with another one is refused instead of returning (and
// charging for) everybody. Counting is free (`/email-count`); a search costs one credit per 10 addresses
// returned, rounded up, and the answer's `X-Credits-Used` header names the real cost (0 for a repeat in the
// same month). `type=personal` leaves out shared addresses such as info@, which name nobody.
// Read on 2026-12-25: https://hunter.io/api-documentation/v2 and https://hunter.io/pricing. Hunter answers
// 403 when it is asked too fast and 429 when the plan is used up, the other way round than usual. A free
// plan shows the first 10 people only and answers 400 for more.
import { ZtrError, type PeopleSearchFilters } from '@ztr/sdk';
import { makeProvider, paidProbe, num, person, rec, str, unexpected, type Api, type Backend } from '../common.js';

export const HUNTER_ID = 'hunter';
export const HUNTER_BASE = 'https://api.hunter.io/v2';
/** What a count costs: nothing (`/email-count` uses no credit). */
export const countBilling: 'free' | 'metered' = 'free';
/** The most people a free plan shows. */
const FREE_PLAN_PEOPLE = 10;

function domainOf(f: PeopleSearchFilters): string {
  const { companyDomains: d, limit: _limit, ...others } = f;
  if (!d || d.length !== 1 || !d[0]) {
    throw new ZtrError('invalid_input', 'Hunter searches one company domain at a time: give exactly one company domain');
  }
  if (Object.values(others).some((v) => (Array.isArray(v) ? v.length > 0 : v !== undefined))) {
    throw new ZtrError('invalid_input', 'Hunter lists the people of one company and takes no other filter: remove the other filters');
  }
  return d[0];
}

const domainSearch = async (api: Api, domain: string, limit: number, offset: number): Promise<Record<string, unknown>> =>
  rec(rec(await api.get('/domain-search', { query: { domain, limit, offset, type: 'personal' } })).data);
/** The credits of the last answer, from its header; undefined when it has none. */
function creditsOf(api: Api): { credits?: number } {
  const n = Number(api.header('x-credits-used') ?? NaN);
  return Number.isFinite(n) && n >= 0 ? { credits: n } : {};
}

export const hunterBackend: Backend = {
  id: HUNTER_ID,
  label: 'Hunter',
  base: HUNTER_BASE,
  auth: { type: 'header', name: 'x-api-key' },
  exactCount: true,
  refusals: { statuses: { 403: 429, 429: 402 }, noCredit: 'wait for the next month or choose a larger plan at Hunter' },
  check: (api) => api.get('/account'),
  // The smallest search: one address, one credit.
  probe: {
    cost: paidProbe(HUNTER_ID, 1, 'one Hunter domain search of 1 person (1 credit)'),
    async run(api) {
      const { emails } = await domainSearch(api, 'hunter.io', 1, 0);
      if (!Array.isArray(emails)) throw unexpected('Hunter');
      return emails.length;
    },
  },
  async count(api, f) {
    const data = rec(rec(await api.get('/email-count', { query: { domain: domainOf(f), type: 'personal' } })).data);
    const total = num(data.personal_emails) ?? num(data.total);
    if (total === undefined) throw unexpected('Hunter');
    return { count: total, records: 0 };
  },
  async page(api, f, { offset, limit }) {
    const domain = domainOf(f);
    let freePlan = false;
    const data = await domainSearch(api, domain, Math.min(limit, 100), offset).catch((err: unknown) => {
      const status = err instanceof ZtrError ? rec(err.details).status : undefined;
      if (status !== 400 || offset > 0 || limit <= FREE_PLAN_PEOPLE) throw err;
      freePlan = true;
      return domainSearch(api, domain, FREE_PLAN_PEOPLE, 0);
    });
    if (!Array.isArray(data.emails)) throw unexpected('Hunter');
    const org = str(data.organization);
    const items = data.emails
      .map((r) => rec(r))
      .map((r) =>
        person({
          name: [str(r.first_name), str(r.last_name)].filter(Boolean).join(' '),
          title: r.position,
          company: org,
          domain: data.domain ?? domain,
          linkedinUrl: r.linkedin,
        }),
      )
      .filter((x) => x !== null);
    return { items, returned: data.emails.length, ...(freePlan ? { last: true } : {}), ...creditsOf(api) };
  },
};

export const createHunterProvider = () => makeProvider(hunterBackend);
