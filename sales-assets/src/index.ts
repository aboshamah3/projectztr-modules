// Sales assets tool (`sales-assets`, actions only). The workspace's own AI model drafts a one-pager,
// case study or proposal outline as Marp markdown from a brief; the markdown is cleaned (no HTML,
// images, links or web addresses) and rendered to a PDF offline with pdfkit (no headless browser).
// The reading model gets no tools: it goes through `runStructured` (schema-checked output, the brief
// passed as untrusted text). An asset can be attached to an email step of a campaign; the attachment
// is recorded here (see docs/tools/sales-assets.md for what core's sender does with it).
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { runStructured, resolveModel, type AiConfig, type RunHooks, type RunStructuredInput } from '@ztr/ai';
import { ZtrError, defineAction, defineTool, type ActionCtx, type ToolDef } from '@ztr/sdk';
import draftPrompt from '../prompts/draft.md';
import { PROVIDER_ID, createProvider } from './provider.js';
import { renderPdf, sanitizeMarkdown } from './render.js';
import { sqlRepo, type AssetRepo } from './repo.js';

export { PROVIDER_ID, createProvider } from './provider.js';
export { renderPdf, sanitizeMarkdown, parseSlides } from './render.js';
export type { AssetRepo } from './repo.js';

export const TOOL_ID = 'sales-assets';
export const AI_CREDENTIAL = 'ai.default';
type Model = RunStructuredInput<unknown>['model'];

const Kind = z.enum(['one_pager', 'case_study', 'proposal']);
const KIND_WORDS = { one_pager: 'a one-page overview', case_study: 'a case study', proposal: 'a proposal outline' } as const;

export const DraftInput = z.object({
  kind: Kind.default('one_pager'),
  title: z.string().min(1).max(200),
  brief: z.string().min(10).max(8000),
});
const AssetView = z.object({
  id: z.string(),
  kind: Kind,
  title: z.string(),
  pages: z.number().int(),
  pdfBytes: z.number().int(),
  origin: z.enum(['ai', 'edited']),
  createdAt: z.date(),
  updatedAt: z.date(),
});
export const DraftOutput = AssetView.extend({ markdown: z.string() });
export const UpdateInput = z.object({
  assetId: z.uuid(),
  title: z.string().min(1).max(200).optional(),
  markdown: z.string().min(1).max(40_000),
});
export const ListInput = z.object({ limit: z.number().int().min(1).max(200).default(50) });
export const ListOutput = z.object({ assets: z.array(AssetView) });
export const GetInput = z.object({ assetId: z.uuid() });
export const GetOutput = DraftOutput.extend({ brief: z.string() });
export const DownloadOutput = z.object({ filename: z.string(), contentType: z.literal('application/pdf'), base64: z.string() });
export const AttachInput = z.object({ assetId: z.uuid(), campaignId: z.uuid(), stepPosition: z.number().int().min(1).max(30) });
export const AttachOutput = z.object({ attachmentId: z.string(), assetId: z.string(), campaignId: z.string(), stepPosition: z.number().int() });
export const DetachInput = z.object({ attachmentId: z.uuid() });
export const DetachOutput = z.object({ detached: z.boolean() });
export const AttachmentsInput = z.object({ campaignId: z.uuid().optional(), assetId: z.uuid().optional() });
export const AttachmentsOutput = z.object({
  attachments: z.array(
    z.object({ id: z.string(), assetId: z.string(), assetTitle: z.string(), campaignId: z.string(), stepPosition: z.number().int(), createdAt: z.date() }),
  ),
});

const DraftSchema = z.object({ markdown: z.string().min(1).max(20_000) });

interface AiStatus {
  configured: boolean;
  provider: AiConfig['provider'] | null;
  model: string | null;
}

export interface SalesAssetsOptions {
  repo?: AssetRepo;
  /** How a stored AI config becomes a model (tests pass a mock). */
  modelFor?: (cfg: AiConfig) => Model;
}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'asset';

export function createTool(o: SalesAssetsOptions = {}): ToolDef {
  const repo = o.repo ?? sqlRepo;
  const modelFor = o.modelFor ?? resolveModel;

  const needsKey = () =>
    new ZtrError('needs_key', 'the Sales assets tool needs the workspace AI key', {
      provider: PROVIDER_ID,
      hint: 'run ai.configure',
    });

  /** The workspace model from `ai.status` and the `ai.default` credential; never returned or logged. */
  async function workspaceModel(ctx: ActionCtx): Promise<{ model: Model; provider: string }> {
    const status = await ctx.run<unknown, AiStatus>('ai.status', {});
    if (!status.configured || !status.provider || !status.model) throw needsKey();
    const apiKey = await ctx.secrets.get(AI_CREDENTIAL);
    if (!apiKey) throw needsKey();
    const meta = await ctx.tx.execute<{ base_url: string | null }>(
      sql`select meta->>'baseUrl' as base_url from public.credential where name = ${AI_CREDENTIAL} limit 1`,
    );
    const baseUrl = meta.rows[0]?.base_url ?? undefined;
    return { model: modelFor({ provider: status.provider, model: status.model, apiKey, ...(baseUrl ? { baseUrl } : {}) }), provider: status.provider };
  }

  /** Core's spend breakers are asked before every model call; usage goes to the ledger as `ai`. */
  function hooks(ctx: ActionCtx, provider: string, runId: string): RunHooks {
    return {
      async checkBudget(estimateMicros) {
        const r = await ctx.run<unknown, { ok: boolean; reason?: string }>('usage.check_budget', {
          kind: 'ai',
          runId,
          costMicros: Math.max(0, Math.ceil(estimateMicros)),
        });
        if (!r.ok) throw new ZtrError('quota_exhausted', 'the AI budget is exhausted', { reason: 'budget_exceeded', ...(r.reason ? { breaker: r.reason } : {}) });
      },
      async record(u) {
        await ctx.tx.execute(sql`
          insert into public.usage_ledger (workspace_id, kind, tool_id, provider, units, cost_micros, run_id)
          values (current_setting('app.workspace_id'), 'ai', ${TOOL_ID}, ${provider},
                  ${JSON.stringify({ inputTokens: u.inputTokens, outputTokens: u.outputTokens })}::jsonb,
                  ${Math.max(0, Math.round(u.costMicros))}, ${runId})`);
      },
      // Each attempt holds money first (usage.reserve, its own committed connection) and is
      // settled once with the reported usage, else the held amount (never zero); then `record` is unused.
      async reserve(estimateMicros) {
        const r = await ctx.run<unknown, { ok: boolean; reservationId?: string; micros?: number; reason?: string; remainingMicros?: number }>('usage.reserve', {
          kind: 'ai',
          micros: Math.max(0, Math.ceil(estimateMicros)),
          toolId: TOOL_ID,
          provider,
          runId,
        });
        if (!r.ok || !r.reservationId) {
          throw new ZtrError('budget_exceeded', `the ${r.reason ?? 'spend'} limit is reached`, {
            reason: r.reason ?? 'per_day',
            estimateMicros: Math.max(0, Math.ceil(estimateMicros)),
            remainingMicros: r.remainingMicros ?? 0,
          });
        }
        const reservationId = r.reservationId;
        return {
          micros: r.micros ?? Math.max(0, Math.ceil(estimateMicros)),
          settle: async (u) => {
            await ctx.run('usage.settle', {
              reservationId,
              costMicros: Math.max(0, Math.round(u.costMicros)),
              units: { inputTokens: u.inputTokens, outputTokens: u.outputTokens },
            });
          },
        };
      },
    };
  }

  const view = (a: Awaited<ReturnType<AssetRepo['get']>> & object) => ({
    id: a.id,
    kind: a.kind,
    title: a.title,
    pages: a.pages,
    pdfBytes: a.pdfBytes,
    origin: a.origin,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  });

  const draft = defineAction({
    id: 'sales_assets.draft',
    version: 1,
    title: 'Draft a sales asset',
    description:
      'Drafts a one-pager, case study or proposal outline from a brief with the workspace AI model, and renders it to a PDF. The model has no tools and the PDF contains no links or images.',
    input: DraftInput,
    output: DraftOutput,
    effects: ['write', 'spend'],
    permissions: ['messages:draft'],
    idempotent: false,
    async handler(ctx, input) {
      const { model, provider } = await workspaceModel(ctx);
      const out = await runStructured({
        model,
        task: 'sales-assets.draft',
        system: draftPrompt.trim(),
        trusted: `Write ${KIND_WORDS[input.kind]} titled "${input.title.replace(/["\n\r]/g, ' ')}" from the brief.`,
        untrusted: [{ label: 'brief', text: input.brief }],
        schema: DraftSchema,
        maxOutputTokens: 3000,
        hooks: hooks(ctx, provider, randomUUID()),
      });
      const markdown = sanitizeMarkdown(out.markdown);
      if (markdown === '') throw new ZtrError('unavailable', 'the model returned no usable slides', { hint: 'try again with a fuller brief' });
      const { pdf, pages } = await renderPdf(markdown, input.title);
      const id = await repo.insert(ctx.tx, { kind: input.kind, title: input.title, brief: input.brief, markdown, pdf, pages, origin: 'ai' });
      const now = ctx.now();
      await ctx.emit('sales_assets.drafted', { assetId: id, kind: input.kind });
      return { id, kind: input.kind, title: input.title, pages, pdfBytes: pdf.length, origin: 'ai' as const, createdAt: now, updatedAt: now, markdown };
    },
  });

  const update = defineAction({
    id: 'sales_assets.update',
    version: 1,
    title: 'Edit a sales asset',
    description: 'Replaces the markdown (and optionally the title) of an asset and renders the PDF again.',
    input: UpdateInput,
    output: DraftOutput,
    effects: ['write'],
    permissions: ['messages:draft'],
    idempotent: true,
    async handler(ctx, input) {
      const cur = await repo.get(ctx.tx, input.assetId);
      if (!cur) throw new ZtrError('not_found', `asset "${input.assetId}" not found`);
      const markdown = sanitizeMarkdown(input.markdown);
      if (markdown === '') throw new ZtrError('invalid_input', 'the markdown has no content after cleaning (HTML, images, links and web addresses are removed)');
      const title = input.title ?? cur.title;
      const { pdf, pages } = await renderPdf(markdown, title);
      await repo.update(ctx.tx, cur.id, { title, markdown, pdf, pages });
      return { ...view(cur), title, pages, pdfBytes: pdf.length, origin: 'edited' as const, updatedAt: ctx.now(), markdown };
    },
  });

  const list = defineAction({
    id: 'sales_assets.list',
    version: 1,
    title: 'Sales assets',
    description: 'Lists generated sales assets, newest first.',
    input: ListInput,
    output: ListOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx, input) {
      return { assets: (await repo.list(ctx.tx, input.limit)).map(view) };
    },
  });

  const get = defineAction({
    id: 'sales_assets.get',
    version: 1,
    title: 'Get a sales asset',
    description: 'Returns one asset with its brief and markdown.',
    input: GetInput,
    output: GetOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx, input) {
      const a = await repo.get(ctx.tx, input.assetId);
      if (!a) throw new ZtrError('not_found', `asset "${input.assetId}" not found`);
      return { ...view(a), brief: a.brief, markdown: a.markdown };
    },
  });

  const download = defineAction({
    id: 'sales_assets.download',
    version: 1,
    title: 'Download the PDF',
    description: 'Returns the asset PDF as base64.',
    input: GetInput,
    output: DownloadOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx, input) {
      const f = await repo.pdf(ctx.tx, input.assetId);
      if (!f) throw new ZtrError('not_found', `asset "${input.assetId}" not found`);
      return { filename: `${slug(f.title)}.pdf`, contentType: 'application/pdf' as const, base64: f.pdf.toString('base64') };
    },
  });

  const attach = defineAction({
    id: 'sales_assets.attach',
    version: 1,
    title: 'Attach to a campaign step',
    description: 'Notes an asset on an email step of a campaign (steps are numbered from 1). The email does not carry the PDF: download it and send it yourself. Attaching twice keeps one attachment.',
    input: AttachInput,
    output: AttachOutput,
    effects: ['write'],
    permissions: ['journeys:write'],
    idempotent: true,
    async handler(ctx, input) {
      if (!(await repo.get(ctx.tx, input.assetId))) throw new ZtrError('not_found', `asset "${input.assetId}" not found`);
      const j = await ctx.run<unknown, { steps: { kind: string }[] }>('campaigns.get', { campaignId: input.campaignId });
      const step = j.steps[input.stepPosition - 1];
      if (!step) throw new ZtrError('invalid_input', `the campaign has no step ${input.stepPosition}`);
      if (step.kind !== 'email') throw new ZtrError('invalid_input', `step ${input.stepPosition} is not an email step`);
      const attachmentId = await repo.attach(ctx.tx, input.assetId, input.campaignId, input.stepPosition);
      return { attachmentId, assetId: input.assetId, campaignId: input.campaignId, stepPosition: input.stepPosition };
    },
  });

  const detach = defineAction({
    id: 'sales_assets.detach',
    version: 1,
    title: 'Remove an attachment',
    description: 'Removes an asset from a campaign step.',
    input: DetachInput,
    output: DetachOutput,
    effects: ['write'],
    permissions: ['journeys:write'],
    idempotent: true,
    async handler(ctx, input) {
      return { detached: await repo.detach(ctx.tx, input.attachmentId) };
    },
  });

  const attachments = defineAction({
    id: 'sales_assets.attachments.list',
    version: 1,
    title: 'Campaign attachments',
    description: 'Lists asset attachments, optionally for one campaign or one asset.',
    input: AttachmentsInput,
    output: AttachmentsOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx, input) {
      return { attachments: await repo.attachments(ctx.tx, input) };
    },
  });

  return defineTool({
    actions: [draft, update, list, get, download, attach, detach, attachments],
    providers: { [PROVIDER_ID]: createProvider() },
  });
}

export default createTool();
