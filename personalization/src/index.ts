// Personalization tool (API only: the workspace's own AI provider with our prompts). It
// provides no capability; its one provider `ai` has no key of its own and its check passes only
// once `ai.status` reports a configured AI key, so the tool stays `needs_key` until then.
// Both actions call the model through `runStructured` (no tools, schema-checked output); person
// data is passed as untrusted text.
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { resolveModel, runStructured, type AiConfig, type RunHooks, type RunStructuredInput } from '@ztr/ai';
import { ZtrError, defineAction, defineTool, type ActionCtx, type ToolDef } from '@ztr/sdk';
import firstLinePrompt from '../prompts/first-line.md';
import variantsPrompt from '../prompts/variants.md';

export const AI_CREDENTIAL = 'ai.default';
type Model = RunStructuredInput<unknown>['model'];

export const FirstLineInput = z.object({ personId: z.uuid() });
export const FirstLineOutput = z.object({ line: z.string(), groundedIn: z.array(z.string()) });
export const VariantsInput = z.object({
  subject: z.string().min(1).max(300),
  text: z.string().min(1).max(10_000),
  count: z.number().int().min(1).max(3).default(3),
});
export const VariantsOutput = z.object({ variants: z.array(z.object({ subject: z.string(), text: z.string() })) });

const FirstLineSchema = z.object({ line: z.string().min(1).max(400), groundedIn: z.array(z.string()) });
const VariantsSchema = z.object({ variants: z.array(z.object({ subject: z.string().min(1), text: z.string().min(1) })).min(1) });

interface AiStatus {
  configured: boolean;
  provider: AiConfig['provider'] | null;
  model: string | null;
}

export interface PersonalizationOptions {
  /** How a stored AI config becomes a model (tests pass a mock). */
  modelFor?: (cfg: AiConfig) => Model;
}

/** Flattens `people.get` into `key → value` facts; only these keys may appear in `groundedIn`. */
export function personFacts(p: {
  displayName?: string | null;
  country?: string | null;
  values?: Record<string, unknown>;
  organizations?: { name: string; domain: string | null; title: string | null; isPrimary: boolean }[];
}): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (k: string, v: unknown) => {
    if (typeof v === 'string' && v.trim() !== '') out[k] = v.trim().slice(0, 500);
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
  };
  put('name', p.displayName);
  put('country', p.country);
  for (const [k, v] of Object.entries(p.values ?? {})) put(k, v);
  const org = (p.organizations ?? []).find((o) => o.isPrimary) ?? p.organizations?.[0];
  if (org) {
    put('organization.name', org.name);
    put('organization.domain', org.domain);
    put('title', org.title ?? out.title);
  }
  return out;
}

export function createPersonalizationTool(o: PersonalizationOptions = {}): ToolDef {
  const modelFor = o.modelFor ?? resolveModel;

  /** The workspace model from `ai.status` and the `ai.default` credential; never returned or logged. */
  async function workspaceModel(ctx: ActionCtx): Promise<{ model: Model; provider: string }> {
    const status = await ctx.run<unknown, AiStatus>('ai.status', {});
    if (!status.configured || !status.provider || !status.model) {
      throw new ZtrError('tool_inactive', 'AI is not configured', { hint: 'run ai.configure' });
    }
    const apiKey = await ctx.secrets.get(AI_CREDENTIAL);
    if (!apiKey) throw new ZtrError('tool_inactive', 'AI is not configured', { hint: 'run ai.configure' });
    const meta = await ctx.tx.execute<{ base_url: string | null }>(
      sql`select meta->>'baseUrl' as base_url from public.credential where name = ${AI_CREDENTIAL} limit 1`,
    );
    const baseUrl = meta.rows[0]?.base_url ?? undefined;
    const cfg: AiConfig = { provider: status.provider, model: status.model, apiKey, ...(baseUrl ? { baseUrl } : {}) };
    return { model: modelFor(cfg), provider: status.provider };
  }

  /**
   * Core's spend breakers (per run, hour and month) are asked before every model call; usage goes
   * to the core ledger as `kind = 'ai'`, attributed to this tool.
   */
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
          values (current_setting('app.workspace_id'), 'ai', 'personalization', ${provider},
                  ${JSON.stringify({ inputTokens: u.inputTokens, outputTokens: u.outputTokens })}::jsonb,
                  ${Math.max(0, Math.round(u.costMicros))}, ${runId})`);
      },
      // Each attempt holds money first (usage.reserve, its own committed connection) and is
      // settled once with the reported usage, else the held amount (never zero); then `record` is unused.
      async reserve(estimateMicros) {
        const r = await ctx.run<unknown, { ok: boolean; reservationId?: string; micros?: number; reason?: string; remainingMicros?: number }>('usage.reserve', {
          kind: 'ai',
          micros: Math.max(0, Math.ceil(estimateMicros)),
          toolId: 'personalization',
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

  const firstLine = defineAction({
    id: 'personalization.first_line',
    version: 1,
    title: 'Write a first line',
    description:
      'Writes one grounded opening line for a person from their stored fields. Returns the line and the field keys it is grounded in.',
    input: FirstLineInput,
    output: FirstLineOutput,
    effects: ['read', 'spend'],
    permissions: ['people:read'],
    idempotent: false,
    async handler(ctx, input) {
      const person = await ctx.run<unknown, Parameters<typeof personFacts>[0]>('people.get', { personId: input.personId });
      const facts = personFacts(person);
      const { model, provider } = await workspaceModel(ctx);
      const out = await runStructured({
        model,
        task: 'personalization.first_line',
        system: firstLinePrompt.trim(),
        trusted: `Write the opening line. Allowed keys for groundedIn: ${Object.keys(facts).join(', ') || '(none)'}.`,
        untrusted: [{ label: 'person data', text: JSON.stringify(facts, null, 2) }],
        schema: FirstLineSchema,
        maxOutputTokens: 300,
        hooks: hooks(ctx, provider, randomUUID()),
      });
      const allowed = new Set(Object.keys(facts));
      return { line: out.line.trim(), groundedIn: [...new Set(out.groundedIn.filter((k) => allowed.has(k)))] };
    },
  });

  const variants = defineAction({
    id: 'personalization.variants',
    version: 1,
    title: 'Write variants',
    description: 'Rewrites an email (subject and text) into up to 3 variants with the same meaning for an A/B test.',
    input: VariantsInput,
    output: VariantsOutput,
    effects: ['read', 'spend'],
    permissions: ['messages:draft'],
    idempotent: false,
    async handler(ctx, input) {
      const { model, provider } = await workspaceModel(ctx);
      const out = await runStructured({
        model,
        task: 'personalization.variants',
        system: variantsPrompt.trim(),
        trusted: `Write exactly ${input.count} variant(s) of this email.\n\nSubject: ${input.subject}\n\n${input.text}`,
        schema: VariantsSchema,
        maxOutputTokens: 2000,
        hooks: hooks(ctx, provider, randomUUID()),
      });
      return { variants: out.variants.slice(0, input.count) };
    },
  });

  return defineTool({
    actions: [firstLine, variants],
    providers: {
      ai: {
        // ok only when ai.status reports a configured key; the core keeps the tool needs_key until then.
        async check(ctx) {
          const status = ctx.ai ? await ctx.ai.status() : null;
          return status?.configured
            ? { ok: true }
            : { ok: false, message: 'AI key required: connect one with ai.configure' };
        },
        capabilities: {},
      },
    },
  });
}

export default createPersonalizationTool();
