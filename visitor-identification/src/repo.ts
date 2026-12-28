// Database access of the tool (`tool_visitor_identification.visiting_company` and `.visit`). Tool code
// runs in-process on the action's ztr_app transaction, so RLS scopes every statement. This file
// has no person statement on purpose: a visit is a company-level fact.
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import type { VisitorVisit } from '@ztr/sdk';

export interface CompanyRow {
  domain: string;
  visitCount: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
  lastPages: string[];
  /** The organization in Contacts this company was saved as, or null. */
  savedOrganizationId: string | null;
}

export interface Settings {
  providerId: string | null;
  trackingScriptUrl: string | null;
  consentCookie: string;
  consentValue: string;
}

export const DEFAULT_CONSENT_COOKIE = 'ztr_consent';
export const DEFAULT_CONSENT_VALUE = 'granted';

export interface VisitorRepo {
  install(tx: Tx): Promise<Settings>;
  /** Stores one visit; false when the same company, provider and time was already stored. */
  recordVisit(tx: Tx, provider: string, v: VisitorVisit): Promise<boolean>;
  listCompanies(tx: Tx, limit: number, offset?: number): Promise<CompanyRow[]>;
  /** The visiting companies with these domains. */
  companiesByDomains(tx: Tx, domains: string[]): Promise<CompanyRow[]>;
  /** How many companies visited, and when the first one did. */
  feedSummary(tx: Tx): Promise<{ companies: number; firstSeenAt: Date | null }>;
  markSaved(tx: Tx, domain: string, organizationId: string): Promise<void>;
  /** The raw body of a stored webhook receipt. */
  receiptBody(tx: Tx, receiptId: string): Promise<Uint8Array | null>;
}

type Rows<T> = { rows: T[] };
const exec = <T>(tx: Tx, text: SQL) => tx.execute(text) as unknown as Promise<Rows<T>>;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const textArray = (a: string[]) => (a.length === 0 ? sql`'{}'::text[]` : sql`array[${sql.join(a.map((x) => sql`${x}`), sql`, `)}]::text[]`);

type CompanyRaw = { domain: string; visit_count: number; first_seen_at: Date; last_seen_at: Date; pages: string[] | null; saved_organization_id: string | null };
const COMPANY_COLUMNS = sql.raw(`c.domain, c.visit_count, c.first_seen_at, c.last_seen_at, c.saved_organization_id,
       (select v.pages from tool_visitor_identification.visit v where v.company_id = c.id order by v.visited_at desc limit 1) as pages`);
const companyOf = (x: CompanyRaw): CompanyRow => ({
  domain: x.domain,
  visitCount: Number(x.visit_count),
  firstSeenAt: new Date(x.first_seen_at),
  lastSeenAt: new Date(x.last_seen_at),
  lastPages: x.pages ?? [],
  savedOrganizationId: x.saved_organization_id ?? null,
});

export const sqlRepo: VisitorRepo = {
  async install(tx) {
    const r = await exec<{ provider_id: string | null; settings: { values?: Record<string, unknown> | null } | null }>(
      tx,
      sql`select provider_id, settings from public.tool_install where tool_id = 'visitor-identification' limit 1`,
    );
    const v = r.rows[0]?.settings?.values ?? {};
    const s = (x: unknown, d: string | null) => (typeof x === 'string' && x.trim() !== '' ? x.trim() : d);
    return {
      providerId: r.rows[0]?.provider_id ?? null,
      trackingScriptUrl: s(v.trackingScriptUrl, null),
      consentCookie: s(v.consentCookie, DEFAULT_CONSENT_COOKIE)!,
      consentValue: s(v.consentValue, DEFAULT_CONSENT_VALUE)!,
    };
  },

  async recordVisit(tx, provider, v) {
    const at = new Date(v.at);
    const c = await exec<{ id: string }>(
      tx,
      sql`insert into tool_visitor_identification.visiting_company (workspace_id, domain, first_seen_at, last_seen_at)
          values (current_setting('app.workspace_id'), ${v.companyDomain}, ${at}::timestamptz, ${at}::timestamptz)
          on conflict (workspace_id, domain) do update set domain = excluded.domain
          returning id`,
    );
    const companyId = c.rows[0]!.id;
    const ins = await exec<{ id: string }>(
      tx,
      sql`insert into tool_visitor_identification.visit (workspace_id, company_id, provider, pages, visited_at)
          values (current_setting('app.workspace_id'), ${companyId}::uuid, ${provider}, ${textArray(v.pages)}, ${at}::timestamptz)
          on conflict (workspace_id, company_id, provider, visited_at) do nothing
          returning id`,
    );
    if (ins.rows.length === 0) return false;
    await exec(
      tx,
      sql`update tool_visitor_identification.visiting_company
          set visit_count = visit_count + 1,
              first_seen_at = least(first_seen_at, ${at}::timestamptz),
              last_seen_at = greatest(last_seen_at, ${at}::timestamptz)
          where id = ${companyId}::uuid`,
    );
    return true;
  },

  async listCompanies(tx, limit, offset = 0) {
    const r = await exec<CompanyRaw>(
      tx,
      sql`select ${COMPANY_COLUMNS}
          from tool_visitor_identification.visiting_company c
          order by c.last_seen_at desc, c.domain asc
          limit ${limit} offset ${offset}`,
    );
    return r.rows.map(companyOf);
  },

  async companiesByDomains(tx, domains) {
    if (domains.length === 0) return [];
    const r = await exec<CompanyRaw>(
      tx,
      sql`select ${COMPANY_COLUMNS}
          from tool_visitor_identification.visiting_company c
          where c.domain in (${sql.join(domains.map((d) => sql`${d}`), sql`, `)})`,
    );
    return r.rows.map(companyOf);
  },

  async feedSummary(tx) {
    const r = await exec<{ n: number; first: Date | null }>(
      tx,
      sql`select count(*)::int as n, min(first_seen_at) as first from tool_visitor_identification.visiting_company`,
    );
    const row = r.rows[0];
    return { companies: Number(row?.n ?? 0), firstSeenAt: row?.first ? new Date(row.first) : null };
  },

  async markSaved(tx, domain, organizationId) {
    await exec(
      tx,
      sql`update tool_visitor_identification.visiting_company set saved_organization_id = ${organizationId}::uuid where domain = ${domain}`,
    );
  },

  async receiptBody(tx, receiptId) {
    if (!UUID_RE.test(receiptId)) return null;
    const r = await exec<{ body: Uint8Array | null }>(tx, sql`select body from public.webhook_receipt where id = ${receiptId}::uuid limit 1`);
    return r.rows[0]?.body ?? null;
  },
};
