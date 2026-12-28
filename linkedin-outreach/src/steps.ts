// Campaign step `linkedin_task` (manifest `outreach.steps[]`, channel `task`). Core's
// launch review calls `linkedin_outreach.steps.eligibility` for every recipient, then
// `linkedin_outreach.steps.prepare` for each eligible one. Both only read. The step creates a task for
// a person to do by hand; nothing is sent automatically.
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { StepEligibilityInput, StepEligibilityOutput, StepPrepareInput, StepPrepareOutput, defineAction, fillStepVariables, type ActionCtx } from '@ztr/sdk';
import type { Tx } from '@ztr/db';
import { INVITE_NOTE_MAX } from './common.js';

/** The step's config (mirrors `settings.schema.json#/$defs/linkedinTaskStep`). */
export const LinkedinStepConfig = z
  .object({
    task: z.enum(['visit', 'invite', 'message']),
    note: z.string().max(INVITE_NOTE_MAX).optional(),
  })
  .strict();

/** The task queue kind each step task becomes (`linkedin_outreach.task_add`). */
export const STEP_TASK_KIND = { visit: 'visit_profile', invite: 'invite', message: 'message' } as const;

/** Channel rule shown next to the step (exact text). */
export const LINKEDIN_STEP_WARNING = 'Creates a task for you to do by hand. Nothing is sent automatically.';
export const NO_LINKEDIN_URL = 'no LinkedIn URL';

const TITLES = { visit: 'Visit their LinkedIn profile', invite: 'Send a LinkedIn invite', message: 'Send a LinkedIn message' } as const;

export interface StepsRepo {
  /** The people among `personIds` with a LinkedIn URL (the `linkedin_url` field, or a LinkedIn contact point). */
  withLinkedin(tx: Tx, personIds: string[], now: Date): Promise<Set<string>>;
}

const uuidArray = (ids: string[]) => `{${ids.join(',')}}`;

export const sqlStepsRepo: StepsRepo = {
  async withLinkedin(tx, personIds, now) {
    const ids = uuidArray(personIds);
    const r = (await tx.execute(
      sql`select fa.entity_id::text as person_id from public.field_assertion fa
           where fa.entity_type = 'person' and fa.field = 'linkedin_url' and fa.entity_id = any(${ids}::uuid[])
             and (fa.expires_at is null or fa.expires_at > ${now.toISOString()}::timestamptz)
             and jsonb_typeof(fa.value) = 'string' and btrim(fa.value #>> '{}') <> ''
          union
          select cp.person_id::text from public.contact_point cp
           where cp.kind = 'platform_id' and cp.platform = 'linkedin' and cp.person_id = any(${ids}::uuid[])`,
    )) as unknown as { rows: { person_id: string }[] };
    return new Set(r.rows.map((x) => x.person_id));
  },
};

export function linkedinStepActions(steps: StepsRepo = sqlStepsRepo) {
  const eligibility = defineAction({
    id: 'linkedin_outreach.steps.eligibility',
    version: 1,
    title: 'LinkedIn task step eligibility',
    description: 'For a campaign review: which people can get a LinkedIn task step (everyone with a LinkedIn URL), and why the others cannot. Reads only.',
    input: StepEligibilityInput,
    output: StepEligibilityOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx: ActionCtx, input) {
      const ok = await steps.withLinkedin(ctx.tx, input.personIds, ctx.now());
      return {
        eligible: input.personIds.filter((id) => ok.has(id)),
        ineligible: input.personIds.filter((id) => !ok.has(id)).map((personId) => ({ personId, reason: NO_LINKEDIN_URL })),
      };
    },
  });

  const prepare = defineAction({
    id: 'linkedin_outreach.steps.prepare',
    version: 1,
    title: 'Prepare LinkedIn task step',
    description: 'For a campaign review: the LinkedIn task one person would get (visit, invite or message, with the note filled for them). A missing variable or an invalid config is returned as a flag. Reads only; nothing is sent automatically.',
    input: StepPrepareInput,
    output: StepPrepareOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(_ctx: ActionCtx, input) {
      const cfg = LinkedinStepConfig.safeParse(input.config);
      if (!cfg.success) return { body: '', payload: null, flag: 'invalid_config' };
      const note = fillStepVariables(cfg.data.note ?? '', input.variables);
      const body = note.text.trim() !== '' ? `${TITLES[cfg.data.task]}: ${note.text}` : TITLES[cfg.data.task];
      const flag = note.missing.length > 0 ? `missing_variable:${note.missing[0]}` : note.text.length > INVITE_NOTE_MAX ? 'too_long' : null;
      return { body, payload: { kind: STEP_TASK_KIND[cfg.data.task], note: note.text.trim() === '' ? null : note.text }, flag };
    },
  });

  return [eligibility, prepare] as const;
}
