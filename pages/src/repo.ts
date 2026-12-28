// Database access of the pages tool. Tool code runs in-process on a ztr_app transaction with
// `app.workspace_id` set (actions, and the public page route), so RLS scopes every statement.
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '@ztr/db';

export interface TemplateRow {
  id: string;
  name: string;
  data: unknown;
  blocks: number;
  pages: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface PageRow {
  id: string;
  key: string;
  personId: string | null;
  templateId: string;
  templateName: string;
  vars: Record<string, string>;
  createdAt: Date;
  archivedAt: Date | null;
  views: number;
  lastViewedAt: Date | null;
}

/** What the public route needs to render one page. */
export interface RenderRow {
  pageId: string;
  personId: string | null;
  templateId: string;
  archived: boolean;
  /** The person row is gone (deleted) or erased. */
  personGone: boolean;
  data: unknown;
  vars: Record<string, string>;
  personName: string | null;
  companyName: string | null;
  companyDomain: string | null;
}

export interface ViewRow {
  id: string;
  pageId: string;
  templateName: string;
  viewedAt: Date;
}

export type PersonState = 'ok' | 'missing' | 'erased';

export interface PagesRepo {
  listTemplates(tx: Tx, limit: number): Promise<TemplateRow[]>;
  getTemplate(tx: Tx, id: string): Promise<TemplateRow | null>;
  insertTemplate(tx: Tx, t: { name: string; data: unknown; at: Date }): Promise<TemplateRow>;
  /** Null when no template has that id (in this workspace). */
  updateTemplate(tx: Tx, t: { id: string; name: string; data: unknown; at: Date }): Promise<TemplateRow | null>;
  personState(tx: Tx, personId: string): Promise<PersonState>;
  /** The live (not archived) page of a person for a template. */
  findPage(tx: Tx, personId: string, templateId: string): Promise<PageRow | null>;
  insertPage(tx: Tx, p: { key: string; personId: string; templateId: string; vars: Record<string, string>; at: Date }): Promise<PageRow>;
  listPages(tx: Tx, q: { personId?: string; limit: number }): Promise<PageRow[]>;
  /** False when the page does not exist; archiving twice keeps the first time. */
  archivePage(tx: Tx, pageId: string, at: Date): Promise<boolean>;
  loadForRender(tx: Tx, key: string): Promise<RenderRow | null>;
  /** True only for the first view of a page in this browser session. */
  recordView(tx: Tx, pageId: string, viewId: string, at: Date): Promise<boolean>;
  views(tx: Tx, personId: string, limit: number): Promise<ViewRow[]>;
  /** Removes the person's views and unlinks the person's pages (they then answer 410). */
  purgePerson(tx: Tx, personId: string): Promise<number>;
  exportPerson(tx: Tx, personId: string): Promise<{ pages: PageRow[]; views: ViewRow[] }>;
}

type Rows<T> = { rows: T[]; rowCount?: number | null };
const exec = <T>(tx: Tx, text: SQL) => tx.execute(text) as unknown as Promise<Rows<T>>;
const clamp = (n: number, max: number) => Math.max(1, Math.min(max, Math.floor(n)));
const date = (v: Date | string) => new Date(v);
const dateOrNull = (v: Date | string | null) => (v === null ? null : new Date(v));

function stringVars(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, x] of Object.entries(v)) if (typeof x === 'string') out[k] = x;
  }
  return out;
}

function blockCount(data: unknown): number {
  const c = (data as { content?: unknown } | null)?.content;
  return Array.isArray(c) ? c.length : 0;
}

type TemplateDb = { id: string; name: string; data: unknown; pages: number | string; created_at: Date | string; updated_at: Date | string };
const toTemplate = (x: TemplateDb): TemplateRow => ({
  id: x.id,
  name: x.name,
  data: x.data,
  blocks: blockCount(x.data),
  pages: Number(x.pages),
  createdAt: date(x.created_at),
  updatedAt: date(x.updated_at),
});

type PageDb = {
  id: string;
  key: string;
  person_id: string | null;
  template_id: string;
  template_name: string;
  vars: unknown;
  created_at: Date | string;
  archived_at: Date | string | null;
  views: number | string;
  last_viewed_at: Date | string | null;
};
const toPage = (x: PageDb): PageRow => ({
  id: x.id,
  key: x.key,
  personId: x.person_id,
  templateId: x.template_id,
  templateName: x.template_name,
  vars: stringVars(x.vars),
  createdAt: date(x.created_at),
  archivedAt: dateOrNull(x.archived_at),
  views: Number(x.views),
  lastViewedAt: dateOrNull(x.last_viewed_at),
});

const PAGE_SELECT = sql`select p.id, p.key, p.person_id, p.template_id, t.name as template_name, p.vars, p.created_at, p.archived_at,
    (select count(*)::int from tool_pages.page_view v where v.page_id = p.id) as views,
    (select max(v.viewed_at) from tool_pages.page_view v where v.page_id = p.id) as last_viewed_at
  from tool_pages.page p join tool_pages.template t on t.id = p.template_id`;

type ViewDb = { id: string; page_id: string; template_name: string; viewed_at: Date | string };
const toView = (x: ViewDb): ViewRow => ({ id: x.id, pageId: x.page_id, templateName: x.template_name, viewedAt: date(x.viewed_at) });

export const sqlRepo: PagesRepo = {
  async listTemplates(tx, limit) {
    const r = await exec<TemplateDb>(
      tx,
      sql`select t.id, t.name, t.data, t.created_at, t.updated_at,
            (select count(*)::int from tool_pages.page p where p.template_id = t.id) as pages
          from tool_pages.template t order by t.updated_at desc, t.id limit ${clamp(limit, 500)}`,
    );
    return r.rows.map(toTemplate);
  },

  async getTemplate(tx, id) {
    const r = await exec<TemplateDb>(
      tx,
      sql`select t.id, t.name, t.data, t.created_at, t.updated_at,
            (select count(*)::int from tool_pages.page p where p.template_id = t.id) as pages
          from tool_pages.template t where t.id = ${id}::uuid limit 1`,
    );
    return r.rows[0] ? toTemplate(r.rows[0]) : null;
  },

  async insertTemplate(tx, t) {
    const r = await exec<TemplateDb>(
      tx,
      sql`insert into tool_pages.template (workspace_id, name, data, created_at, updated_at)
          values (current_setting('app.workspace_id'), ${t.name}, ${JSON.stringify(t.data)}::jsonb, ${t.at}::timestamptz, ${t.at}::timestamptz)
          returning id, name, data, created_at, updated_at, 0 as pages`,
    );
    return toTemplate(r.rows[0]!);
  },

  async updateTemplate(tx, t) {
    const r = await exec<TemplateDb>(
      tx,
      sql`update tool_pages.template set name = ${t.name}, data = ${JSON.stringify(t.data)}::jsonb, updated_at = ${t.at}::timestamptz
          where id = ${t.id}::uuid
          returning id, name, data, created_at, updated_at,
            (select count(*)::int from tool_pages.page p where p.template_id = ${t.id}::uuid) as pages`,
    );
    return r.rows[0] ? toTemplate(r.rows[0]) : null;
  },

  async personState(tx, personId) {
    const r = await exec<{ erased_at: Date | string | null }>(tx, sql`select erased_at from public.person where id = ${personId}::uuid limit 1`);
    if (!r.rows[0]) return 'missing';
    return r.rows[0].erased_at === null ? 'ok' : 'erased';
  },

  async findPage(tx, personId, templateId) {
    const r = await exec<PageDb>(
      tx,
      sql`${PAGE_SELECT} where p.person_id = ${personId}::uuid and p.template_id = ${templateId}::uuid and p.archived_at is null
          order by p.created_at desc limit 1`,
    );
    return r.rows[0] ? toPage(r.rows[0]) : null;
  },

  async insertPage(tx, p) {
    const r = await exec<{ id: string }>(
      tx,
      sql`insert into tool_pages.page (workspace_id, key, person_id, template_id, vars, created_at)
          values (current_setting('app.workspace_id'), ${p.key}, ${p.personId}::uuid, ${p.templateId}::uuid, ${JSON.stringify(p.vars)}::jsonb, ${p.at}::timestamptz)
          returning id`,
    );
    const got = await exec<PageDb>(tx, sql`${PAGE_SELECT} where p.id = ${r.rows[0]!.id}::uuid`);
    return toPage(got.rows[0]!);
  },

  async listPages(tx, q) {
    const where = q.personId ? sql`where p.person_id = ${q.personId}::uuid` : sql``;
    const r = await exec<PageDb>(tx, sql`${PAGE_SELECT} ${where} order by p.created_at desc, p.id limit ${clamp(q.limit, 500)}`);
    return r.rows.map(toPage);
  },

  async archivePage(tx, pageId, at) {
    const r = await exec<{ id: string }>(
      tx,
      sql`update tool_pages.page set archived_at = coalesce(archived_at, ${at}::timestamptz) where id = ${pageId}::uuid returning id`,
    );
    return r.rows.length > 0;
  },

  async loadForRender(tx, key) {
    const r = await exec<{
      page_id: string;
      person_id: string | null;
      template_id: string;
      archived_at: Date | string | null;
      data: unknown;
      vars: unknown;
      person_found: string | null;
      erased_at: Date | string | null;
      display_name: string | null;
      company_name: string | null;
      company_domain: string | null;
    }>(
      tx,
      sql`select p.id as page_id, p.person_id, p.template_id, p.archived_at, t.data, p.vars,
            pe.id as person_found, pe.erased_at, pe.display_name, o.name as company_name, o.domain as company_domain
          from tool_pages.page p
          join tool_pages.template t on t.id = p.template_id
          left join public.person pe on pe.id = p.person_id
          left join lateral (
            select org.name, org.domain from public.affiliation a
            join public.organization_record org on org.id = a.organization_id
            where a.person_id = p.person_id order by a.is_primary desc limit 1
          ) o on true
          where p.key = ${key} limit 1`,
    );
    const x = r.rows[0];
    if (!x) return null;
    return {
      pageId: x.page_id,
      personId: x.person_id,
      templateId: x.template_id,
      archived: x.archived_at !== null,
      personGone: x.person_id === null || x.person_found === null || x.erased_at !== null,
      data: x.data,
      vars: stringVars(x.vars),
      personName: x.display_name,
      companyName: x.company_name,
      companyDomain: x.company_domain,
    };
  },

  async recordView(tx, pageId, viewId, at) {
    const r = await exec<{ id: string }>(
      tx,
      sql`insert into tool_pages.page_view (workspace_id, page_id, view_id, viewed_at)
          values (current_setting('app.workspace_id'), ${pageId}::uuid, ${viewId}, ${at}::timestamptz)
          on conflict (workspace_id, page_id, view_id) do nothing returning id`,
    );
    return r.rows.length > 0;
  },

  async views(tx, personId, limit) {
    const r = await exec<ViewDb>(
      tx,
      sql`select v.id, v.page_id, t.name as template_name, v.viewed_at
          from tool_pages.page_view v join tool_pages.page p on p.id = v.page_id join tool_pages.template t on t.id = p.template_id
          where p.person_id = ${personId}::uuid order by v.viewed_at desc, v.id limit ${clamp(limit, 500)}`,
    );
    return r.rows.map(toView);
  },

  async purgePerson(tx, personId) {
    const a = await exec(
      tx,
      sql`delete from tool_pages.page_view v using tool_pages.page p where v.page_id = p.id and p.person_id = ${personId}::uuid`,
    );
    const b = await exec(
      tx,
      sql`update tool_pages.page set person_id = null, vars = '{}'::jsonb, archived_at = coalesce(archived_at, now())
          where person_id = ${personId}::uuid`,
    );
    return (a.rowCount ?? 0) + (b.rowCount ?? 0);
  },

  async exportPerson(tx, personId) {
    return { pages: await this.listPages(tx, { personId, limit: 500 }), views: await this.views(tx, personId, 500) };
  },
};
