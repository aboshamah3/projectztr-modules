// Database access of the research-agent tool: one cached summary per company domain.
// Tool code runs on the action's ztr_app transaction, so every statement is scoped by RLS.
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '@ztr/db';

export const CACHE_DAYS = 30;
export const CACHE_MS = CACHE_DAYS * 86_400_000;

export interface Claim {
  text: string;
  sourceUrl: string;
}
export interface Source {
  url: string;
  title: string;
}
export interface SummaryRow {
  domain: string;
  claims: Claim[];
  sources: Source[];
  provider: string;
  generatedAt: Date;
  expiresAt: Date;
}

export interface ResearchRepo {
  /** The summary for a domain when it has not expired at `now`. */
  get(tx: Tx, domain: string, now: Date): Promise<SummaryRow | null>;
  put(tx: Tx, row: SummaryRow): Promise<void>;
  /** The provider chosen for this tool in the install row (null when none is recorded). */
  providerId(tx: Tx): Promise<string | null>;
}

type Rows<T> = { rows: T[] };
const exec = <T>(tx: Tx, text: SQL) => tx.execute(text) as unknown as Promise<Rows<T>>;

const asList = <T>(v: unknown, ok: (x: unknown) => x is T): T[] => (Array.isArray(v) ? v.filter(ok) : []);
const isClaim = (x: unknown): x is Claim => typeof x === 'object' && x !== null && typeof (x as Claim).text === 'string' && typeof (x as Claim).sourceUrl === 'string';
const isSource = (x: unknown): x is Source => typeof x === 'object' && x !== null && typeof (x as Source).url === 'string' && typeof (x as Source).title === 'string';

export const sqlRepo: ResearchRepo = {
  async providerId(tx) {
    const r = await exec<{ provider_id: string | null }>(tx, sql`select provider_id from public.tool_install where tool_id = 'research-agent' limit 1`);
    return r.rows[0]?.provider_id ?? null;
  },

  async get(tx, domain, now) {
    const r = await exec<{ domain: string; claims: unknown; sources: unknown; provider: string; generated_at: Date | string; expires_at: Date | string }>(
      tx,
      sql`select domain, claims, sources, provider, generated_at, expires_at from tool_research_agent.summary
          where domain = ${domain} and expires_at > ${now}::timestamptz limit 1`,
    );
    const x = r.rows[0];
    if (!x) return null;
    return {
      domain: x.domain,
      claims: asList(x.claims, isClaim),
      sources: asList(x.sources, isSource),
      provider: x.provider,
      generatedAt: new Date(x.generated_at),
      expiresAt: new Date(x.expires_at),
    };
  },

  async put(tx, row) {
    await exec(
      tx,
      sql`insert into tool_research_agent.summary (workspace_id, domain, claims, sources, provider, generated_at, expires_at)
          values (current_setting('app.workspace_id'), ${row.domain}, ${JSON.stringify(row.claims)}::jsonb,
                  ${JSON.stringify(row.sources)}::jsonb, ${row.provider}, ${row.generatedAt}::timestamptz, ${row.expiresAt}::timestamptz)
          on conflict (workspace_id, domain) do update
            set claims = excluded.claims, sources = excluded.sources, provider = excluded.provider,
                generated_at = excluded.generated_at, expires_at = excluded.expires_at`,
    );
  },
};
