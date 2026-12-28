// Built-in company registers: Companies House (UK, free key, HTTP basic with the key as user name)
// and GLEIF (legal entity identifiers, no key). They are company lookups, not people searches, so
// their providers declare no capability; they are free, so lookups report units and no cost.
// No action calls `lookup*` yet: the former `b2b_databases.company.lookup` used its own fetch, and
// core has no seam for an action to reach its own provider through `ctx.fetch` (follow-up).
import { ZtrError, type ProviderCtx, type ProviderImpl, type ProviderProbe } from '@ztr/sdk';
import { api, rec, str, unexpected } from '../common.js';

export const COMPANIES_HOUSE_ID = 'companies-house';
export const COMPANIES_HOUSE_BASE = 'https://api.company-information.service.gov.uk';
export const GLEIF_ID = 'gleif';
export const GLEIF_BASE = 'https://api.gleif.org/api/v1';
/** What a lookup costs at both registers: nothing (public APIs; usage is reported at 0). They count no people. */
export const countBilling: 'free' | 'metered' = 'free';

export interface CompanyRecord {
  register: string;
  name: string;
  /** Company number (Companies House) or LEI (GLEIF). */
  id: string;
  status: string | null;
  country: string | null;
  address: string | null;
}

const COMPANIES_HOUSE = { base: COMPANIES_HOUSE_BASE, auth: { type: 'basic', password: '' } as const, label: 'Companies House' };
const GLEIF = { base: GLEIF_BASE, auth: { type: 'none' } as const, label: 'GLEIF' };

export async function lookupCompaniesHouse(ctx: ProviderCtx, query: string, limit: number): Promise<CompanyRecord[]> {
  const body = rec(await api(ctx, COMPANIES_HOUSE).get('/search/companies', { query: { q: query, items_per_page: limit } }));
  if (!Array.isArray(body.items)) throw unexpected('Companies House');
  await ctx.usage({ costMicros: 0, units: 1, unit: 'lookups' });
  return body.items
    .map((r) => rec(r))
    .filter((r) => str(r.title) && str(r.company_number))
    .map((r) => ({
      register: COMPANIES_HOUSE_ID,
      name: str(r.title)!,
      id: str(r.company_number)!,
      status: str(r.company_status) ?? null,
      country: str(rec(r.address).country) ?? 'GB',
      address: str(r.address_snippet) ?? null,
    }));
}

export async function lookupGleif(ctx: ProviderCtx, query: string, limit: number): Promise<CompanyRecord[]> {
  const body = rec(await api(ctx, GLEIF).get('/lei-records', { query: { 'filter[fulltext]': query, 'page[size]': limit } }));
  if (!Array.isArray(body.data)) throw unexpected('GLEIF');
  await ctx.usage({ costMicros: 0, units: 1, unit: 'lookups' });
  return body.data
    .map((r) => rec(rec(r).attributes))
    .map((a) => ({ a, entity: rec(a.entity) }))
    .filter(({ a, entity }) => str(a.lei) && str(rec(entity.legalName).name))
    .map(({ a, entity }) => {
      const addr = rec(entity.legalAddress);
      const lines = [str(rec(addr).city), str(addr.postalCode)].filter(Boolean);
      return {
        register: GLEIF_ID,
        name: str(rec(entity.legalName).name)!,
        id: str(a.lei)!,
        status: str(entity.status) ?? null,
        country: str(addr.country) ?? null,
        address: lines.length > 0 ? lines.join(' ') : null,
      };
    });
}

export const REGISTERS = {
  [COMPANIES_HOUSE_ID]: { lookup: lookupCompaniesHouse, needsKey: true, label: 'Companies House' },
  [GLEIF_ID]: { lookup: lookupGleif, needsKey: false, label: 'GLEIF' },
} as const;
export type RegisterId = keyof typeof REGISTERS;

function checked(label: string, run: (ctx: ProviderCtx) => Promise<unknown>, needsKey: boolean): ProviderImpl['check'] {
  return async (ctx) => {
    if (needsKey && !(await ctx.secret())) return { ok: false, message: `the ${label} API key is not set` };
    try {
      await run(ctx);
      return { ok: true };
    } catch (err) {
      if (err instanceof ZtrError) return { ok: false, message: err.message };
      throw err;
    }
  };
}

/** The probe of a register: the real lookup of one company, free. */
function lookupProbe(label: string, lookup: (ctx: ProviderCtx, query: string, limit: number) => Promise<unknown>, needsKey: boolean): ProviderProbe {
  return {
    cost: 'free',
    run: async (ctx) => {
      if (needsKey && !(await ctx.secret())) return { ok: false, message: `the ${label} API key is not set` };
      try {
        await lookup(ctx, 'bank', 1);
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
  };
}

export const createCompaniesHouseProvider = (): ProviderImpl => ({
  probe: lookupProbe('Companies House', lookupCompaniesHouse, true),
  check: checked('Companies House', (ctx) => api(ctx, COMPANIES_HOUSE).get('/search/companies', { query: { q: 'a', items_per_page: 1 } }), true),
  capabilities: {},
});
export const createGleifProvider = (): ProviderImpl => ({
  probe: lookupProbe('GLEIF', lookupGleif, false),
  check: checked('GLEIF', (ctx) => api(ctx, GLEIF).get('/lei-records', { query: { 'page[size]': 1 } }), false),
  capabilities: {},
});
