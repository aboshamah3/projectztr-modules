// Database access of the scraping tool. Tool code runs in-process on the action's ztr_app
// transaction, so every statement is scoped by RLS to the workspace, and `workspace_id` is taken
// from the same `app.workspace_id` setting the tenant policy checks. Values travel as bind
// parameters through the drizzle `sql` tag; nothing caller-supplied is spliced into the text.
import { createHash } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '@ztr/db';

export interface CachedPage {
  url: string;
  host: string;
  finalUrl: string;
  provider: string;
  status: number;
  title: string;
  text: string;
  links: string[];
  fetchedAt: Date;
}

export interface ScrapingRepo {
  /** The cached copy of `url` (normalized href), or null. */
  get(tx: Tx, url: string): Promise<CachedPage | null>;
  /** Inserts or replaces the cached copy of `page.url`. */
  put(tx: Tx, page: CachedPage): Promise<void>;
  /** The most recent cached page of `host`, or null. */
  latestForHost(tx: Tx, host: string): Promise<CachedPage | null>;
  /** The website domain of the person's primary (else most recent) organization, or null. */
  personDomain(tx: Tx, personId: string): Promise<string | null>;
  /** The provider chosen for this tool in the workspace, or null. */
  activeProvider(tx: Tx): Promise<string | null>;
}

export const urlKey = (url: string): string => createHash('sha256').update(url).digest('hex');

/** Text without NUL bytes (Postgres text cannot hold them). */
const clean = (v: string): string => v.replace(/\u0000/g, '');

type Row = {
  url: string;
  host: string;
  final_url: string;
  provider: string;
  status: number;
  title: string;
  body_text: string;
  links: unknown;
  fetched_at: Date | string;
};

const COLUMNS = sql.raw('url, host, final_url, provider, status, title, body_text, links, fetched_at');

function toPage(r: Row): CachedPage {
  return {
    url: r.url,
    host: r.host,
    finalUrl: r.final_url,
    provider: r.provider,
    status: Number(r.status),
    title: r.title,
    text: r.body_text,
    links: Array.isArray(r.links) ? r.links.filter((x): x is string => typeof x === 'string') : [],
    fetchedAt: r.fetched_at instanceof Date ? r.fetched_at : new Date(r.fetched_at),
  };
}

const run = <T>(tx: Tx, text: SQL) => tx.execute(text) as unknown as Promise<{ rows: T[] }>;

export const sqlRepo: ScrapingRepo = {
  async get(tx, url) {
    const r = await run<Row>(tx, sql`select ${COLUMNS} from tool_scraping.page_cache where url_hash = ${urlKey(url)} limit 1`);
    const row = r.rows[0];
    return row ? toPage(row) : null;
  },

  async put(tx, p) {
    if (!Number.isSafeInteger(p.status)) throw new Error('not an integer');
    if (Number.isNaN(p.fetchedAt.getTime())) throw new Error('invalid date');
    await run(
      tx,
      sql`
      insert into tool_scraping.page_cache
        (workspace_id, url_hash, url, host, final_url, provider, status, title, body_text, links, fetched_at)
      values (
        nullif(current_setting('app.workspace_id', true), ''), ${urlKey(p.url)}, ${clean(p.url)}, ${clean(p.host)},
        ${clean(p.finalUrl)}, ${clean(p.provider)}, ${p.status}, ${clean(p.title)}, ${clean(p.text)},
        ${clean(JSON.stringify(p.links))}::jsonb, ${p.fetchedAt.toISOString()}::timestamptz
      )
      on conflict (workspace_id, url_hash) do update set
        final_url = excluded.final_url, provider = excluded.provider, status = excluded.status, title = excluded.title,
        body_text = excluded.body_text, links = excluded.links, fetched_at = excluded.fetched_at`,
    );
  },

  async latestForHost(tx, host) {
    const r = await run<Row>(
      tx,
      sql`select ${COLUMNS} from tool_scraping.page_cache where host = ${clean(host)} order by fetched_at desc limit 1`,
    );
    const row = r.rows[0];
    return row ? toPage(row) : null;
  },

  async personDomain(tx, personId) {
    const r = await run<{ domain: string | null }>(
      tx,
      sql`
      select o.domain from public.affiliation a
        join public.organization_record o on o.id = a.organization_id
       where a.person_id = ${personId}::uuid and o.domain is not null
       order by a.is_primary desc, a.ended_at is null desc, a.created_at desc
       limit 1`,
    );
    return r.rows[0]?.domain ?? null;
  },

  async activeProvider(tx) {
    const r = await run<{ provider_id: string | null }>(
      tx,
      sql`select provider_id from public.tool_install where tool_id = 'scraping' limit 1`,
    );
    return r.rows[0]?.provider_id ?? null;
  },
};
