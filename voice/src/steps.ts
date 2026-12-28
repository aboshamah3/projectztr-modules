// Campaign step `call` (manifest `outreach.steps[]`) and `voice.consent.record`.
// Core's launch review calls `voice.steps.eligibility` for every recipient, then `voice.steps.prepare`
// for each eligible one; both only read. `voice.consent.record` writes a consent grant to core's
// permission ledger (channel `voice`) and nothing else (core asks a person first when the caller is not
// one, `TOOL_GRANT_ACTIONS` in registry/approval.ts): it sends nothing, and every call still passes
// core's gate and a person's approval.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { StepEligibilityInput, StepEligibilityOutput, StepPrepareInput, StepPrepareOutput, defineAction, fillStepVariables, type ActionCtx } from '@ztr/sdk';
import type { Tx } from '@ztr/db';

export const SCRIPT_MAX = 9000;

/** The step's config (mirrors `settings.schema.json#/$defs/callStep`). */
export const CallStepConfig = z.object({ script: z.string().min(1).max(SCRIPT_MAX) }).strict();

/** Channel rule shown next to the step (exact text). */
export const CALL_STEP_WARNING = "AI calls need the person's prior consent in the US. Only contacts with recorded consent are called.";
export const NO_PHONE = 'no phone number';
export const NO_CONSENT = 'no recorded consent';

export interface StepsRepo {
  /** Per person: whether they have a phone contact point, and whether their latest voice ledger entry is a live consent grant. */
  reach(tx: Tx, personIds: string[], now: Date): Promise<Map<string, { phone: boolean; consent: boolean }>>;
}

const uuidArray = (ids: string[]) => `{${ids.join(',')}}`;

export const sqlStepsRepo: StepsRepo = {
  async reach(tx, personIds, now) {
    const ids = uuidArray(personIds);
    const r = (await tx.execute(
      sql`select p.id::text as person_id,
                 exists (select 1 from public.contact_point cp where cp.person_id = p.id and cp.kind = 'phone') as phone,
                 coalesce((
                   select pe.kind = 'grant' and pe.lawful_basis = 'consent' and (pe.expires_at is null or pe.expires_at > ${now.toISOString()}::timestamptz)
                     from public.permission_event pe
                    where pe.person_id = p.id and pe.channel = 'voice'
                    order by pe.occurred_at desc, pe.created_at desc
                    limit 1
                 ), false) as consent
            from public.person p
           where p.id = any(${ids}::uuid[])`,
    )) as unknown as { rows: { person_id: string; phone: boolean; consent: boolean }[] };
    return new Map(r.rows.map((x) => [x.person_id, { phone: x.phone, consent: x.consent }]));
  },
};

export const ConsentRecordInput = z
  .object({
    personId: z.uuid(),
    /** How the person gave consent to AI calls, for the record (for example "signed web form, 2026-11-02"). */
    basis: z.string().trim().min(1).max(200),
    purpose: z.enum(['marketing', 'service', 'requested_reply']).default('marketing'),
  })
  .strict();
export const ConsentRecordOutput = z.object({ recorded: z.literal(true) });

export function voiceStepActions(steps: StepsRepo = sqlStepsRepo) {
  const eligibility = defineAction({
    id: 'voice.steps.eligibility',
    version: 1,
    title: 'Call step eligibility',
    description: `For a campaign review: which people can get an AI call step (a phone number and consent recorded with voice.consent.record), and why the others cannot ("${NO_PHONE}", "${NO_CONSENT}"). Reads only.`,
    input: StepEligibilityInput,
    output: StepEligibilityOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx: ActionCtx, input) {
      const reach = await steps.reach(ctx.tx, input.personIds, ctx.now());
      const eligible: string[] = [];
      const ineligible: { personId: string; reason: string }[] = [];
      for (const personId of input.personIds) {
        const r = reach.get(personId);
        if (!r?.phone) ineligible.push({ personId, reason: NO_PHONE });
        else if (!r.consent) ineligible.push({ personId, reason: NO_CONSENT });
        else eligible.push(personId);
      }
      return { eligible, ineligible };
    },
  });

  const prepare = defineAction({
    id: 'voice.steps.prepare',
    version: 1,
    title: 'Prepare call step',
    description: 'For a campaign review: the call script one person would get, with their variables filled (the AI disclosure line is put first when the call is placed). A missing variable or an invalid config is returned as a flag, never called. Reads only.',
    input: StepPrepareInput,
    output: StepPrepareOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(_ctx: ActionCtx, input) {
      const cfg = CallStepConfig.safeParse(input.config);
      if (!cfg.success) return { body: '', payload: null, flag: 'invalid_config' };
      const out = fillStepVariables(cfg.data.script, input.variables);
      const flag = out.missing.length > 0 ? `missing_variable:${out.missing[0]}` : out.text.length > SCRIPT_MAX ? 'too_long' : null;
      return { body: out.text, payload: { script: out.text }, flag };
    },
  });

  const consentRecord = defineAction({
    id: 'voice.consent.record',
    version: 1,
    title: 'Record call consent',
    description:
      "Records that a person agreed to AI phone calls: a consent grant on the voice channel in the permission ledger, with how it was given (basis). It only records consent; it calls no one and approves nothing. Asked for by an assistant or a key, it waits until a person approves it. Every call still passes the outbound gate and a person's approval.",
    input: ConsentRecordInput,
    output: ConsentRecordOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx: ActionCtx, input) {
      await ctx.run('permission.record', {
        personId: input.personId,
        channel: 'voice',
        purpose: input.purpose,
        kind: 'grant',
        lawfulBasis: 'consent',
        surface: 'voice.consent.record',
        evidence: { basis: input.basis },
      });
      return { recorded: true as const };
    },
  });

  return [eligibility, prepare, consentRecord] as const;
}
