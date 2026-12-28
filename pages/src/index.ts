// Personalized pages tool (`pages`): per-person landing pages built from templates, served
// publicly at `/p/pages.<workspaceId>.<key>` (core route from PE0-D, strict no-script CSP), with
// view tracking (`page.viewed` once per browser session).
//
// Templates are Puck-compatible JSON data rendered by src/template.ts (every value HTML-escaped).
// Every action declared here is also declared in tool.json (`actions[]`, same id and effects).
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { ZtrError, defineAction, defineTool, toolPageSlug, type ActionCtx, type ToolDef, type PageRequest, type PageResponse } from '@ztr/sdk';
import { PROVIDER_ID, createProvider } from './provider.js';
import { sqlRepo, type PagesRepo, type PageRow } from './repo.js';
import { TemplateData, firstName, gonePage, renderTemplate } from './template.js';
import { TAVUS_ID, tavusProvider } from './tavus.js';

export { PROVIDER_ID, createProvider } from './provider.js';
export { TAVUS_ID, tavusProvider, tavusCreateVideo, tavusVideoStatus } from './tavus.js';
export { TemplateData, renderTemplate, escapeHtml, substitute, safeUrl } from './template.js';
export type { PagesRepo } from './repo.js';

export const TOOL_ID = 'pages';
export const PAGE_VIEWED = 'page.viewed';
/** Page keys carry 128 random bits (base64url, 22 characters); the acceptance floor is 96. */
export const KEY_BYTES = 16;

export function newPageKey(): string {
  return randomBytes(KEY_BYTES).toString('base64url');
}

const Limit = (d: number) => z.number().int().min(1).max(500).default(d);
const VarKey = z.string().regex(/^[a-zA-Z0-9_]{1,40}$/);

export const TemplatesListInput = z.object({ limit: Limit(100) }).strict();
export const TemplatesListOutput = z.object({
  rows: z.array(z.object({ id: z.string(), name: z.string(), blocks: z.number().int(), pages: z.number().int(), updatedAt: z.date() })),
});

export const TemplateGetInput = z.object({ id: z.uuid() }).strict();
export const TemplateGetOutput = z.object({ id: z.string(), name: z.string(), data: TemplateData, updatedAt: z.date() });

export const TemplateSaveInput = z
  .object({ id: z.uuid().optional(), name: z.string().trim().min(1).max(120), data: TemplateData })
  .strict();
export const TemplateSaveOutput = z.object({ id: z.string(), name: z.string(), blocks: z.number().int(), created: z.boolean() });

export const PageCreateInput = z
  .object({
    personId: z.uuid(),
    templateId: z.uuid(),
    /** Extra values for `{{vars.<key>}}` (for example a video URL). */
    vars: z.record(VarKey, z.string().max(2000)).refine((v) => Object.keys(v).length <= 20, 'at most 20 vars').default({}),
  })
  .strict();
const PageShape = z.object({
  id: z.string(),
  personId: z.string().nullable(),
  templateId: z.string(),
  templateName: z.string(),
  slug: z.string(),
  path: z.string(),
  createdAt: z.date(),
  archivedAt: z.date().nullable(),
  views: z.number().int(),
  lastViewedAt: z.date().nullable(),
});
export const PageCreateOutput = PageShape.extend({ created: z.boolean() });

export const PagesListInput = z.object({ personId: z.uuid().optional(), limit: Limit(100) }).strict();
export const PagesListOutput = z.object({ rows: z.array(PageShape) });

export const PageArchiveInput = z.object({ pageId: z.uuid() }).strict();
export const PageArchiveOutput = z.object({ pageId: z.string(), archived: z.literal(true) });

export const ViewsListInput = z.object({ personId: z.uuid(), limit: Limit(100) }).strict();
export const ViewsListOutput = z.object({
  rows: z.array(z.object({ id: z.string(), pageId: z.string(), at: z.date(), title: z.string(), body: z.string() })),
});

export interface ToolDeps {
  repo?: PagesRepo;
  newKey?: () => string;
}

export function createTool(deps: ToolDeps = {}): ToolDef {
  const repo = deps.repo ?? sqlRepo;
  const newKey = deps.newKey ?? newPageKey;

  const pageOut = (ctx: ActionCtx, p: PageRow): z.infer<typeof PageShape> => {
    const slug = toolPageSlug(TOOL_ID, ctx.workspaceId, p.key);
    return {
      id: p.id,
      personId: p.personId,
      templateId: p.templateId,
      templateName: p.templateName,
      slug,
      path: `/p/${slug}`,
      createdAt: p.createdAt,
      archivedAt: p.archivedAt,
      views: p.views,
      lastViewedAt: p.lastViewedAt,
    };
  };

  const templatesList = defineAction({
    id: 'pages.templates.list',
    version: 1,
    title: 'Page templates',
    description: 'Lists the page templates with their block and page counts.',
    input: TemplatesListInput,
    output: TemplatesListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.listTemplates(ctx.tx, input.limit);
      return { rows: rows.map((t) => ({ id: t.id, name: t.name, blocks: t.blocks, pages: t.pages, updatedAt: t.updatedAt })) };
    },
  });

  const templateGet = defineAction({
    id: 'pages.templates.get',
    version: 1,
    title: 'Page template',
    description: 'Returns one page template with its Puck-compatible JSON data.',
    input: TemplateGetInput,
    output: TemplateGetOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const t = await repo.getTemplate(ctx.tx, input.id);
      if (!t) throw new ZtrError('not_found', 'no such page template');
      const data = TemplateData.safeParse(t.data);
      if (!data.success) throw new ZtrError('unavailable', 'the stored template is damaged; save it again');
      return { id: t.id, name: t.name, data: data.data, updatedAt: t.updatedAt };
    },
  });

  const templateSave = defineAction({
    id: 'pages.templates.save',
    version: 1,
    title: 'Save page template',
    description:
      'Creates a page template (no id) or replaces one. `data` is Puck-compatible JSON: { root: { props: { title, accent } }, content: [{ type, props }] } with the block types Heading, Text, Button, Image, Video, Divider and Spacer. Text may use {{person.firstName}}, {{person.name}}, {{company.name}}, {{company.domain}} and {{vars.<key>}}, with an optional fallback ({{person.firstName|there}}).',
    input: TemplateSaveInput,
    output: TemplateSaveOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: false,
    async handler(ctx, input) {
      const at = ctx.now();
      if (input.id) {
        const t = await repo.updateTemplate(ctx.tx, { id: input.id, name: input.name, data: input.data, at });
        if (!t) throw new ZtrError('not_found', 'no such page template');
        return { id: t.id, name: t.name, blocks: t.blocks, created: false };
      }
      const t = await repo.insertTemplate(ctx.tx, { name: input.name, data: input.data, at });
      return { id: t.id, name: t.name, blocks: t.blocks, created: true };
    },
  });

  const pageCreate = defineAction({
    id: 'pages.create',
    version: 1,
    title: 'Create personal page',
    description:
      "Creates the person's page for a template (or returns the live one that exists) and returns its public path /p/<slug>. The slug holds 128 random bits; anyone with the link can open the page.",
    input: PageCreateInput,
    output: PageCreateOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      const state = await repo.personState(ctx.tx, input.personId);
      if (state === 'missing') throw new ZtrError('not_found', 'no such person');
      if (state === 'erased') throw new ZtrError('invalid_input', 'the person was erased; no page can be made');
      if (!(await repo.getTemplate(ctx.tx, input.templateId))) throw new ZtrError('not_found', 'no such page template');
      const existing = await repo.findPage(ctx.tx, input.personId, input.templateId);
      if (existing) return { ...pageOut(ctx, existing), created: false };
      const p = await repo.insertPage(ctx.tx, { key: newKey(), personId: input.personId, templateId: input.templateId, vars: input.vars, at: ctx.now() });
      return { ...pageOut(ctx, p), created: true };
    },
  });

  const pagesList = defineAction({
    id: 'pages.list',
    version: 1,
    title: 'Personal pages',
    description: 'Lists personal pages (all, or one person’s) with their public paths and view counts.',
    input: PagesListInput,
    output: PagesListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.listPages(ctx.tx, { ...(input.personId ? { personId: input.personId } : {}), limit: input.limit });
      return { rows: rows.map((p) => pageOut(ctx, p)) };
    },
  });

  const pageArchive = defineAction({
    id: 'pages.archive',
    version: 1,
    title: 'Archive personal page',
    description: 'Turns a personal page off: its link then answers 410 (gone).',
    input: PageArchiveInput,
    output: PageArchiveOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      if (!(await repo.archivePage(ctx.tx, input.pageId, ctx.now()))) throw new ZtrError('not_found', 'no such page');
      return { pageId: input.pageId, archived: true as const };
    },
  });

  const viewsList = defineAction({
    id: 'pages.views.list',
    version: 1,
    title: 'Page views',
    description: "The person's page views, newest first (one per page and browser session).",
    input: ViewsListInput,
    output: ViewsListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.views(ctx.tx, input.personId, input.limit);
      return { rows: rows.map((v) => ({ id: v.id, pageId: v.pageId, at: v.viewedAt, title: `Viewed "${v.templateName}"`, body: 'Personal page opened' })) };
    },
  });

  return defineTool({
    actions: [templatesList, templateGet, templateSave, pageCreate, pagesList, pageArchive, viewsList],
    providers: { [PROVIDER_ID]: createProvider(), [TAVUS_ID]: tavusProvider() },
    async renderPage(ctx: ActionCtx, req: PageRequest): Promise<PageResponse | null> {
      const row = await repo.loadForRender(ctx.tx, req.key);
      if (!row) return null;
      if (row.archived || row.personGone) return { status: 410, html: gonePage() };
      if (await repo.recordView(ctx.tx, row.pageId, req.viewId, ctx.now())) {
        await ctx.emit(PAGE_VIEWED, { pageId: row.pageId, personId: row.personId, templateId: row.templateId });
      }
      return {
        html: renderTemplate(row.data, {
          person: { name: row.personName, firstName: firstName(row.personName) },
          company: { name: row.companyName, domain: row.companyDomain },
          vars: row.vars,
        }),
      };
    },
    async exportPerson(ctx, personId) {
      const { pages, views } = await repo.exportPerson(ctx.tx, personId);
      return { pages: pages.map((p) => ({ ...pageOut(ctx, p), vars: p.vars })), views };
    },
    async purgePerson(ctx, personId) {
      // The loader records a returned count in the erasure receipt (ToolDef types it as void).
      return (await repo.purgePerson(ctx.tx, personId)) as unknown as void;
    },
  });
}

export default createTool();
