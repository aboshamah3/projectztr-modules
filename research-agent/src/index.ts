// Research agent tool (connector, provides `web.search@1`). Providers: `exa` (recommended),
// `brave-search`, `apify`.
//
// `research_agent.research` finds what the web says about a person's company: one search through the
// core capability router (egress, credential, budget and usage handled by core; a missing key is
// `needs_key`, never a swap to another paid provider), the company home page through `page.fetch@1`
// when the scraping tool is active, then a summary written by the workspace's own model through
// `runStructured` (no tools). Every claim keeps the URL of the page that states it. The summary is
// cached per company domain for 30 days, so a second person at the same company costs nothing.
import { z } from 'zod';
import { aiStepMaxMicros, resolveModel } from '@ztr/ai';
import { ZtrError, defineAction, defineTool, servedProvider, type ActionCtx, type CostEstimate, type ToolDef } from '@ztr/sdk';
import { PRICE_MICROS, PROVIDER_ID, createProviders } from './providers/index.js';
import { CACHE_DAYS, CACHE_MS, sqlRepo, type ResearchRepo, type SummaryRow } from './repo.js';
import { aiConfigured, aiModel, summarize, type ModelFor, type Page } from './summarize.js';

export { BILLING, PRICE_MICROS, PROVIDER_ID, createProviders, exaSearch, braveSearch, apifySearch } from './providers/index.js';
export { CACHE_DAYS, CACHE_MS, sqlRepo } from './repo.js';
export type { ResearchRepo, SummaryRow, Claim, Source } from './repo.js';
export { summarize, groundClaims, RESEARCH_SYSTEM, MAX_CLAIMS } from './summarize.js';

export const TOOL_ID = 'research-agent';
export const SEARCH_LIMIT = 6;
/** The most reading the home page can cost: one page with the dearest connection of the scraping tool. */
export const PAGE_MAX_MICROS = 50_000;
const PROVIDER_NAMES: Record<string, string> = { exa: 'Exa', 'brave-search': 'Brave Search', apify: 'Apify' };
const NO_AI_KEY = 'no AI key is set, and your AI model writes the summary. Add an AI key in the settings first.';

/** The slice of `people.get` the tool reads. */
const PersonShape = z.object({
  id: z.string(),
  values: z.record(z.string(), z.unknown()).default({}),
  organizations: z.array(z.object({ domain: z.string().nullable().optional(), isPrimary: z.boolean().optional() })).default([]),
});

const val = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

/** The company domain of a person: primary organization first, then a website-like field. */
export function companyDomain(p: z.infer<typeof PersonShape>): string | null {
  const org = p.organizations.find((o) => o.isPrimary && o.domain) ?? p.organizations.find((o) => o.domain);
  const raw = val(org?.domain) ?? val(p.values.domain) ?? val(p.values.website) ?? val(p.values.companyDomain);
  const d = raw?.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
  return d && /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(d) ? d : null;
}

const State = z.enum(['researched', 'cached', 'no_domain', 'ai_not_configured', 'no_findings']);
const ClaimOut = z.object({ text: z.string(), sourceUrl: z.string() });
const SourceOut = z.object({ url: z.string(), title: z.string() });

export const ResearchInput = z.object({ personId: z.uuid(), force: z.boolean().default(false) });
export const ResearchOutput = z.object({
  personId: z.string(),
  domain: z.string().nullable(),
  state: State,
  claims: z.array(ClaimOut),
  sources: z.array(SourceOut),
  generatedAt: z.date().nullable(),
  expiresAt: z.date().nullable(),
});
export type ResearchOutput = z.infer<typeof ResearchOutput>;

export const StatusInput = z.object({ personId: z.uuid() });
export const StatusOutput = z.object({ state: z.enum(['ready', 'fresh', 'no_domain', 'ai_not_configured']), message: z.string(), domain: z.string().nullable() });

export const ClaimsInput = z.object({ personId: z.uuid() });
export const ClaimsOutput = z.object({ rows: z.array(z.object({ claim: z.string(), source: z.string(), at: z.date() })) });

export interface ResearchOptions {
  repo?: ResearchRepo;
  modelFor?: ModelFor;
}

export function createTool(o: ResearchOptions = {}): ToolDef {
  const repo = o.repo ?? sqlRepo;
  const modelFor = o.modelFor ?? resolveModel;

  async function personDomain(ctx: Pick<ActionCtx, 'run'>, personId: string): Promise<string | null> {
    return companyDomain(PersonShape.parse(await ctx.run('people.get', { personId })));
  }

  const view = (personId: string, domain: string | null, state: z.infer<typeof State>, row: SummaryRow | null): ResearchOutput => ({
    personId,
    domain,
    state,
    claims: row?.claims ?? [],
    sources: row?.sources ?? [],
    generatedAt: row?.generatedAt ?? null,
    expiresAt: row?.expiresAt ?? null,
  });

  /** Search results as citable pages, plus the company home page when `page.fetch@1` is active. */
  async function gatherPages(ctx: ActionCtx, domain: string): Promise<{ pages: Page[]; provider: string | null }> {
    const search = await ctx.capability('web.search@1');
    const found = await search(undefined as never, { query: `${domain} company what they do`, limit: SEARCH_LIMIT });
    const pages: Page[] = found.results.map((r) => ({ url: r.url, title: r.title, text: r.snippet }));
    const fetchPage = await ctx.capability('page.fetch@1').catch(() => null);
    if (fetchPage) {
      try {
        const home = await fetchPage(undefined as never, { url: `https://${domain}/` });
        if (home.status < 400 && home.text.trim()) pages.unshift({ url: home.url || `https://${domain}/`, title: home.title, text: home.text });
      } catch (err) {
        // A page that fails is skipped, also when the page reader's own account is empty; a spend limit is not swallowed.
        // Read by its code: core's error is no instance of the `ZtrError` bundled into an installed module.
        const e = err as { code?: unknown; details?: { reason?: unknown } | null } | null;
        const reason = e?.details?.reason;
        if (e?.code === 'budget_exceeded' || (e?.code === 'quota_exhausted' && reason !== 'provider_credit' && reason !== 'provider_limit')) throw err;
      }
    }
    return { pages, provider: servedProvider(search)?.providerId ?? null };
  }

  /** What the ticket shows: the most the search, the home page and the summary can cost, or why nothing would happen. */
  async function estimate(ctx: Pick<ActionCtx, 'tx' | 'run'>, input: { personId: string; force: boolean }): Promise<CostEstimate> {
    const nothing = (basis: string): CostEstimate => ({ maxMicros: 0, currency: 'USD', basis });
    const domain = await personDomain(ctx, input.personId);
    if (!domain) return nothing('Nothing would be researched: this person has no company website.');
    if (!input.force && (await repo.get(ctx.tx, domain, new Date()))) return nothing(`Free: ${domain} was already researched, and that summary is used again.`);
    const model = await aiModel(ctx);
    if (!model) return nothing(`Nothing would be researched: ${NO_AI_KEY}`);
    const provider = (await repo.providerId(ctx.tx)) ?? PROVIDER_ID;
    const search = PRICE_MICROS[provider];
    if (search === undefined) throw new ZtrError('unavailable', `no price is known for "${provider}"`);
    const ai = aiStepMaxMicros(undefined, model);
    const usd = (micros: number) => `$${(Math.ceil(micros / 10_000) / 100).toFixed(2)}`;
    return {
      maxMicros: search + PAGE_MAX_MICROS + ai,
      currency: 'USD',
      basis: `One web search with ${PROVIDER_NAMES[provider] ?? provider} (at most ${usd(search)}), the company's home page (at most ${usd(PAGE_MAX_MICROS)}) and one summary by your AI model (at most ${usd(ai)})`,
    };
  }

  const research = defineAction({
    id: 'research_agent.research',
    version: 1,
    title: 'Research company',
    description:
      "Searches the web for the person's company and summarises it as short claims, each with the URL of the page that states it. The summary is reused for 30 days per company domain; `force` researches again.",
    input: ResearchInput,
    output: ResearchOutput,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: false,
    estimateCost: (ctx, input) => estimate(ctx, input),
    async handler(ctx, input) {
      const domain = await personDomain(ctx, input.personId);
      if (!domain) return view(input.personId, null, 'no_domain', null);
      const now = ctx.now();
      if (!input.force) {
        const hit = await repo.get(ctx.tx, domain, now);
        if (hit) return view(input.personId, domain, 'cached', hit);
      }
      // No AI key: stop before anything is searched or spent.
      if (!(await aiConfigured(ctx))) return view(input.personId, domain, 'ai_not_configured', null);
      const { pages, provider } = await gatherPages(ctx, domain);
      if (pages.length === 0) return view(input.personId, domain, 'no_findings', null);
      const out = await summarize(ctx, modelFor, domain, pages);
      if (!out) return view(input.personId, domain, 'ai_not_configured', null);
      if (out.claims.length === 0) return view(input.personId, domain, 'no_findings', null);
      const row: SummaryRow = {
        domain,
        claims: out.claims,
        sources: out.sources,
        provider: provider ?? (await repo.providerId(ctx.tx)) ?? PROVIDER_ID,
        generatedAt: now,
        expiresAt: new Date(now.getTime() + CACHE_MS),
      };
      await repo.put(ctx.tx, row);
      await ctx.emit('research_agent.completed', { personId: input.personId, domain, claims: row.claims.length });
      return view(input.personId, domain, 'researched', row);
    },
  });

  const status = defineAction({
    id: 'research_agent.status',
    version: 1,
    title: 'Research status',
    description: "Whether a fresh research summary exists for the person's company. Never searches.",
    input: StatusInput,
    output: StatusOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const domain = await personDomain(ctx, input.personId);
      if (!domain) return { state: 'no_domain' as const, message: 'This person has no company website, so there is nothing to research.', domain: null };
      const hit = await repo.get(ctx.tx, domain, ctx.now());
      if (hit) return { state: 'fresh' as const, message: `Researched ${hit.generatedAt.toISOString().slice(0, 10)}; reused until ${hit.expiresAt.toISOString().slice(0, 10)}.`, domain };
      if (!(await aiConfigured(ctx))) return { state: 'ai_not_configured' as const, message: `Nothing can be researched yet: ${NO_AI_KEY}`, domain };
      return { state: 'ready' as const, message: `No research for ${domain} yet. It searches the web once and reads a few pages.`, domain };
    },
  });

  const claims = defineAction({
    id: 'research_agent.claims',
    version: 1,
    title: 'Research claims',
    description: "The claims of the person's company summary, each with its source URL. Never searches.",
    input: ClaimsInput,
    output: ClaimsOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const domain = await personDomain(ctx, input.personId);
      const hit = domain ? await repo.get(ctx.tx, domain, ctx.now()) : null;
      return { rows: (hit?.claims ?? []).map((c) => ({ claim: c.text, source: c.sourceUrl, at: hit!.generatedAt })) };
    },
  });

  return defineTool({
    actions: [research, status, claims],
    providers: createProviders(),
  });
}

export default createTool();
