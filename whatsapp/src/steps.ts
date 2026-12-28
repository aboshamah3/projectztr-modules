// Campaign step `whatsapp_template` (manifest `outreach.steps[]`). Core's launch
// review calls `whatsapp.steps.eligibility` for every recipient, then `whatsapp.steps.prepare` for each
// eligible one. Both only read: nothing is sent here. Sending stays core's dispatch (gate + approval).
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { StepEligibilityInput, StepEligibilityOutput, StepPrepareInput, StepPrepareOutput, defineAction, fillStepVariables, type ActionCtx } from '@ztr/sdk';
import type { Tx } from '@ztr/db';
import { templateBody } from './common.js';
import type { WhatsAppRepo } from './repo.js';

/** The step's config (mirrors `settings.schema.json#/$defs/whatsappTemplateStep`). */
export const WhatsAppStepConfig = z
  .object({
    templateId: z.string().min(1).max(100),
    /** Values for the template's {{1}}, {{2}}, … in order; each may use {{first_name}}, {{company}}, {{sender_name}}. Not sent yet: a template with variables is flagged at review. */
    variables: z.array(z.string().max(1024)).max(20).default([]),
  })
  .strict();

/** Channel rule shown next to the step (exact text, the same as in tool.json). */
export const WHATSAPP_STEP_WARNING =
  'The first message must be an approved template. Meta charges per message and asks that the person opted in.';
export const NO_WHATSAPP_NUMBER = 'no WhatsApp number';
/** Review flag for a template with {{n}} variables: they are not sent yet (follow-up), so the message could not be delivered. */
export const TEMPLATE_VARIABLES_NOT_SUPPORTED = 'template_variables_not_supported';

export interface StepsRepo {
  /** The people among `personIds` who have a phone contact point (the number WhatsApp sends to). */
  withPhone(tx: Tx, personIds: string[]): Promise<Set<string>>;
}

const uuidArray = (ids: string[]) => `{${ids.join(',')}}`;

export const sqlStepsRepo: StepsRepo = {
  async withPhone(tx, personIds) {
    const r = (await tx.execute(
      sql`select distinct person_id::text as person_id from public.contact_point
           where kind = 'phone' and person_id = any(${uuidArray(personIds)}::uuid[])`,
    )) as unknown as { rows: { person_id: string }[] };
    return new Set(r.rows.map((x) => x.person_id));
  },
};

const POSITIONAL = /\{\{\s*(\d+)\s*\}\}/g;

export function whatsappStepActions(repo: Pick<WhatsAppRepo, 'templateById'>, steps: StepsRepo = sqlStepsRepo) {
  const eligibility = defineAction({
    id: 'whatsapp.steps.eligibility',
    version: 1,
    title: 'WhatsApp step eligibility',
    description: 'For a campaign review: which people can get a WhatsApp template step (they have a phone number), and why the others cannot. Whether the template is approved is checked per message by whatsapp.steps.prepare. Reads only.',
    input: StepEligibilityInput,
    output: StepEligibilityOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx: ActionCtx, input) {
      const ok = await steps.withPhone(ctx.tx, input.personIds);
      return {
        eligible: input.personIds.filter((id) => ok.has(id)),
        ineligible: input.personIds.filter((id) => !ok.has(id)).map((personId) => ({ personId, reason: NO_WHATSAPP_NUMBER })),
      };
    },
  });

  const prepare = defineAction({
    id: 'whatsapp.steps.prepare',
    version: 1,
    title: 'Prepare WhatsApp step',
    description:
      'For a campaign review: the WhatsApp template message one person would get, with the template variables filled in for review. A template that is not recorded or not approved, a template with {{n}} variables (variables are not sent yet, so it cannot be approved), a missing variable or an invalid config is returned as a flag (template_not_found, template_not_approved, template_variables_not_supported, missing_variable:<name>, invalid_config), never sent. Reads only.',
    input: StepPrepareInput,
    output: StepPrepareOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx: ActionCtx, input) {
      const cfg = WhatsAppStepConfig.safeParse(input.config);
      if (!cfg.success) return { body: '', payload: null, flag: 'invalid_config' };
      const tpl = await repo.templateById(ctx.tx, cfg.data.templateId);
      if (!tpl) return { body: '', payload: { templateId: cfg.data.templateId }, flag: 'template_not_found' };
      const missing: string[] = [];
      const values = cfg.data.variables.map((v) => {
        const out = fillStepVariables(v, input.variables);
        for (const m of out.missing) if (!missing.includes(m)) missing.push(m);
        return out.text;
      });
      let unfilled: string | null = null;
      const shown = tpl.body.replace(POSITIONAL, (m, n: string) => {
        const v = values[Number(n) - 1];
        if (v === undefined || v.trim() === '') {
          unfilled ??= n;
          return m;
        }
        return v;
      });
      const body = shown.trim() !== '' ? shown : `Template ${tpl.name} (${tpl.language})`;
      const payload = { templateId: tpl.id, name: tpl.name, language: tpl.language, variables: values, text: templateBody(tpl.name, tpl.language) };
      // The transport sends `template:<name>:<lang>` with no parameters yet, so a template with
      // {{n}} variables would be refused by Meta after approval: it cannot be approved for now.
      const hasVariables = new RegExp(POSITIONAL.source).test(tpl.body);
      const flag =
        tpl.status !== 'approved'
          ? 'template_not_approved'
          : hasVariables
            ? TEMPLATE_VARIABLES_NOT_SUPPORTED
            : missing.length > 0
            ? `missing_variable:${missing[0]}`
            : unfilled !== null
              ? `missing_variable:{{${unfilled}}}`
              : null;
      return { body, payload, flag };
    },
  });

  return [eligibility, prepare] as const;
}
