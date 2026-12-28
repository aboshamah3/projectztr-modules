// Visitor identification tool (`visitor-identification`). Capability visitor.identify@1 from Snitcher
// (recommended) or Leadfeeder: the provider POSTs identified website visits to a webhook; the
// tool keeps one row per company and one per visit. Company level only: no person is created
// from a visit, and the tracking script is only injected after the visitor accepted the consent
// banner.
//
// Every action declared here is also declared in tool.json (`actions[]`, same id and effects).
import { z } from 'zod';
import {
  ZtrError,
  defineAction,
  defineTool,
  ProspectRowSchema,
  SaveOutcomeSchema,
  type ActionCtx,
  type ProspectRow,
  type SaveOutcome,
  type ToolDef,
  type VisitorIdentify,
} from '@ztr/sdk';
import { TOOL_ID, buildConsentSnippet, COOKIE_RE, VALUE_RE } from './common.js';
import { LEADFEEDER_ID, LEADFEEDER_WEBHOOK_SLUG, createLeadfeederProvider, leadfeederIdentify } from './leadfeeder.js';
import { SNITCHER_ID, SNITCHER_WEBHOOK_SLUG, createSnitcherProvider, snitcherIdentify } from './snitcher.js';
import { sqlRepo, type CompanyRow, type VisitorRepo } from './repo.js';

export { TOOL_ID, buildConsentSnippet } from './common.js';
export { SNITCHER_ID, LEADFEEDER_ID };

/** The recommended provider. */
export const PROVIDER_ID = SNITCHER_ID;
/** The prospecting source this tool declares (`prospecting.sources[].id`). */
export const SOURCE_ID = 'visitors';
/**
 * A `feed` source has one ongoing run: every company that visits lands in it. This is its id
 * (`runs`, `results` and `save` take it as `runId`).
 */
export const FEED_RUN_ID = 'visits' as const;

const PARSERS: Record<string, { provider: string; identify: VisitorIdentify }> = {
  [SNITCHER_WEBHOOK_SLUG]: { provider: SNITCHER_ID, identify: snitcherIdentify },
  [LEADFEEDER_WEBHOOK_SLUG]: { provider: LEADFEEDER_ID, identify: leadfeederIdentify },
};

export const IngestInput = z.object({ provider: z.enum([SNITCHER_ID, LEADFEEDER_ID]), payload: z.unknown() }).strict();
export const IngestOutput = z.object({ received: z.number().int(), stored: z.number().int() });

const FeedRun = z.literal(FEED_RUN_ID);
export const ListInput = z
  .object({
    /** The feed's one run (`visits`); optional. */
    runId: FeedRun.optional(),
    /** `nextCursor` of the previous page. */
    cursor: z.string().regex(/^\d{1,7}$/).optional(),
    limit: z.number().int().min(1).max(500).default(100),
  })
  .strict();
export const ListOutput = z.object({
  /** The visiting companies as prospecting rows (`resultId` is the domain); `savedAs` is the company they were saved as. */
  rows: z.array(ProspectRowSchema),
  nextCursor: z.string().nullable(),
  /** The same companies in the version 1 shape. */
  companies: z.array(
    z.object({
      domain: z.string(),
      visitCount: z.number().int(),
      pages: z.string(),
      firstSeenAt: z.date(),
      lastSeenAt: z.date(),
    }),
  ),
});

export const FeedInput = z.object({}).passthrough();
export const FeedOutput = z.object({
  runId: FeedRun,
  runs: z.array(
    z.object({
      runId: z.string(),
      title: z.string(),
      state: z.enum(['queued', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled']),
      found: z.number().int(),
      createdAt: z.date(),
    }),
  ),
});

/** What the person saving confirms; asked for on every save, never pre-filled. */
export const Attestation = z.object({
  /** Must be `true`: the person saving confirms they may use these company records for B2B outreach. */
  attest: z.literal(true),
  lawfulBasis: z.enum(['consent', 'legitimate_interest']),
});
export const SaveInput = z
  .object({
    runId: FeedRun.default(FEED_RUN_ID),
    /** Domains of visiting companies (the rows' `resultId`). */
    resultIds: z.array(z.string().trim().min(1).max(253)).min(1).max(500),
    attestation: Attestation,
  })
  .strict();
export const SaveOutput = SaveOutcomeSchema.extend({ runId: z.string() });

export const SnippetInput = z.object({}).strict();
export const SnippetOutput = z.object({ script: z.string(), html: z.string(), consentCookie: z.string(), consentValue: z.string() });

export const SettingsInput = z
  .object({
    trackingScriptUrl: z.string().url().startsWith('https://').optional(),
    consentCookie: z.string().regex(COOKIE_RE).optional(),
    consentValue: z.string().regex(VALUE_RE).optional(),
  })
  .strict();
export const SettingsOutput = z.object({ state: z.string() });

/** Parses one provider payload and stores every visit with a company domain. Never touches a person. */
export async function ingestPayload(
  ctx: ActionCtx,
  repo: VisitorRepo,
  provider: string,
  identify: VisitorIdentify,
  payload: unknown,
): Promise<{ received: number; stored: number }> {
  // The provider contexts are not used by `parse` (the webhook carries the company already).
  const visits = await identify.parse(undefined as never, payload);
  let stored = 0;
  for (const v of visits) if (await repo.recordVisit(ctx.tx, provider, v)) stored++;
  return { received: visits.length, stored };
}

/** `webhook.received` for this tool's slugs. Core verified the signature before it stored the receipt. */
export async function onWebhook(ctx: ActionCtx, repo: VisitorRepo, payload: unknown): Promise<{ received: number; stored: number } | null> {
  const p = payload as { receiptId?: unknown; slug?: unknown } | null;
  const entry = typeof p?.slug === 'string' ? PARSERS[p.slug] : undefined;
  if (!entry || typeof p?.receiptId !== 'string') return null;
  const raw = await repo.receiptBody(ctx.tx, p.receiptId);
  if (!raw) return null;
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(raw).toString('utf8'));
  } catch {
    return null;
  }
  return ingestPayload(ctx, repo, entry.provider, entry.identify, body);
}

export function createTool(repo: VisitorRepo = sqlRepo): ToolDef {
  const ingest = defineAction({
    id: 'visitor_identification.ingest',
    version: 1,
    title: 'Record identified visits',
    description: 'Parses a provider webhook payload and stores each identified company visit. Creates no person.',
    input: IngestInput,
    output: IngestOutput,
    effects: ['write'],
    permissions: ['modules:manage'],
    idempotent: true,
    mcp: 'hidden',
    async handler(ctx, input) {
      const entry = Object.values(PARSERS).find((e) => e.provider === input.provider)!;
      return ingestPayload(ctx, repo, entry.provider, entry.identify, input.payload);
    },
  });

  const prospectRow = (r: CompanyRow): ProspectRow => ({
    resultId: r.domain,
    kind: 'company',
    title: r.domain,
    subtitle: `${r.visitCount.toLocaleString('en-US')} visit${r.visitCount === 1 ? '' : 's'}`,
    savedAs: r.savedOrganizationId !== null ? { kind: 'company', id: r.savedOrganizationId } : null,
    facts: {
      domain: r.domain,
      visitCount: r.visitCount,
      pages: r.lastPages.join(', '),
      lastSeenAt: r.lastSeenAt.toISOString(),
      firstSeenAt: r.firstSeenAt.toISOString(),
    },
  });

  const companiesList = defineAction({
    id: 'visitor_identification.companies.list',
    version: 2,
    title: 'Visiting companies',
    description:
      'Companies that visited the website, newest first, as prospecting rows (resultId is the domain; savedAs is the company in Contacts it was saved as) with their visit count and the pages of the latest visit. Page with nextCursor. `companies` repeats them in the version 1 shape.',
    input: ListInput,
    output: ListOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx, input) {
      const offset = input.cursor ? Number(input.cursor) : 0;
      // One extra row tells whether another page follows.
      const rows = await repo.listCompanies(ctx.tx, input.limit + 1, offset);
      const page = rows.slice(0, input.limit);
      return {
        rows: page.map(prospectRow),
        nextCursor: rows.length > input.limit ? String(offset + input.limit) : null,
        companies: page.map((r) => ({
          domain: r.domain,
          visitCount: r.visitCount,
          pages: r.lastPages.join(', '),
          firstSeenAt: r.firstSeenAt,
          lastSeenAt: r.lastSeenAt,
        })),
      };
    },
  });

  const feed = defineAction({
    id: 'visitor_identification.feed',
    version: 1,
    title: 'Website visitors feed',
    description:
      'The visiting companies as one ongoing prospecting run (runId "visits"): visits arrive from the provider webhook, so there is nothing to start. Returns that run with how many companies it holds.',
    input: FeedInput,
    output: FeedOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx) {
      const f = await repo.feedSummary(ctx.tx);
      return {
        runId: FEED_RUN_ID as typeof FEED_RUN_ID,
        runs: [{ runId: FEED_RUN_ID, title: 'Website visitors', state: 'succeeded' as const, found: f.companies, createdAt: f.firstSeenAt ?? ctx.now() }],
      };
    },
  });

  const companiesSave = defineAction({
    id: 'visitor_identification.companies.save',
    version: 1,
    title: 'Save companies to Contacts',
    description:
      'Saves the chosen visiting companies (resultIds: their domains) as companies in Contacts, never as people, each recording that it came from the website visitors feed (organizations.list with sourceRun finds them). The caller attests the right to use them for B2B outreach (attestation: attest true, lawful basis). Returns what happened to each: saved (kind company; created false when the company was already in Contacts), skipped or failed with a reason.',
    input: SaveInput,
    output: SaveOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: false,
    async handler(ctx, input) {
      const ids = [...new Set(input.resultIds)];
      const found = new Map((await repo.companiesByDomains(ctx.tx, ids)).map((c) => [c.domain, c]));
      const out: SaveOutcome = { saved: [], skipped: [], failed: [] };
      for (const id of ids) {
        const c = found.get(id);
        if (!c) {
          out.skipped.push({ resultId: id, reason: 'not a visiting company' });
          continue;
        }
        if (c.savedOrganizationId !== null) {
          out.saved.push({ resultId: id, kind: 'company', id: c.savedOrganizationId, created: false });
          continue;
        }
        try {
          const res = await ctx.run<unknown, { organizationId: string; created: boolean }>('organizations.create', {
            name: c.domain,
            domain: c.domain,
            source: { toolId: TOOL_ID, sourceId: SOURCE_ID, runId: FEED_RUN_ID, resultId: c.domain, rights: 'provider_licensed' },
          });
          await repo.markSaved(ctx.tx, c.domain, res.organizationId);
          out.saved.push({ resultId: id, kind: 'company', id: res.organizationId, created: res.created !== false });
        } catch (err) {
          const e = err as { code?: unknown; message?: unknown } | null;
          if (String(e?.code) === 'invalid_input') {
            out.failed.push({ resultId: id, error: String(e?.message ?? 'refused by Contacts').slice(0, 300) });
            continue;
          }
          throw err;
        }
      }
      return { ...out, runId: FEED_RUN_ID };
    },
  });

  const snippet = defineAction({
    id: 'visitor_identification.snippet',
    version: 1,
    title: 'Website tracking snippet',
    description:
      'Returns the snippet to paste into the website. It loads the provider tracking script only after the visitor accepted the consent banner (cookie, window.ztrConsent or the ztr:consent event).',
    input: SnippetInput,
    output: SnippetOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx) {
      const s = await repo.install(ctx.tx);
      if (!s.trackingScriptUrl) {
        throw new ZtrError('invalid_input', 'set the tracking script URL from your provider dashboard in the tool settings first');
      }
      const script = buildConsentSnippet({ scriptUrl: s.trackingScriptUrl, consentCookie: s.consentCookie, consentValue: s.consentValue });
      return { script, html: `<script>\n${script}\n</script>`, consentCookie: s.consentCookie, consentValue: s.consentValue };
    },
  });

  const settingsUpdate = defineAction({
    id: 'visitor_identification.settings.update',
    version: 1,
    title: 'Visitor identification settings',
    description: 'Saves the tracking script URL and the consent cookie the snippet waits for, through tools.configure on the current provider.',
    input: SettingsInput,
    output: SettingsOutput,
    effects: ['admin'],
    permissions: ['modules:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const cur = await repo.install(ctx.tx);
      if (!cur.providerId) throw new ZtrError('invalid_input', 'choose a provider with tools.configure first');
      const settings = {
        trackingScriptUrl: input.trackingScriptUrl ?? cur.trackingScriptUrl ?? undefined,
        consentCookie: input.consentCookie ?? cur.consentCookie,
        consentValue: input.consentValue ?? cur.consentValue,
      };
      const v = await ctx.run<unknown, { state: string }>('tools.configure', { id: TOOL_ID, providerId: cur.providerId, settings });
      return { state: v.state };
    },
  });

  return defineTool({
    actions: [ingest, companiesList, feed, companiesSave, snippet, settingsUpdate],
    providers: { [SNITCHER_ID]: createSnitcherProvider(), [LEADFEEDER_ID]: createLeadfeederProvider() },
    subscribers: {
      'webhook.received': async (ctx, ev) => {
        await onWebhook(ctx, repo, ev.payload);
      },
    },
  });
}

export default createTool();
