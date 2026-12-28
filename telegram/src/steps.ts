// Campaign step `telegram_message` (manifest `outreach.steps[]`). Core's launch
// review calls `telegram.steps.eligibility` for every recipient, then `telegram.steps.prepare` for each
// eligible one. Both only read: nothing is sent here. Sending stays core's dispatch (gate + approval).
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { StepEligibilityInput, StepEligibilityOutput, StepPrepareInput, StepPrepareOutput, defineAction, fillStepVariables, type ActionCtx } from '@ztr/sdk';
import type { Tx } from '@ztr/db';
import { MAX_TEXT } from './common.js';

/** The step's config (mirrors `settings.schema.json#/$defs/telegramMessageStep`). */
export const TelegramStepConfig = z.object({ body: z.string().min(1).max(MAX_TEXT) }).strict();

/** Channel rule shown next to the step (exact text). */
export const TELEGRAM_STEP_WARNING = 'Only people who started your bot can receive this.';
export const NO_LINKED_CHAT = 'no linked Telegram chat';

export interface StepsRepo {
  /** The people among `personIds` linked to a chat that has not blocked the bot. */
  linkedChats(tx: Tx, personIds: string[]): Promise<Set<string>>;
}

const uuidArray = (ids: string[]) => `{${ids.join(',')}}`;

export const sqlStepsRepo: StepsRepo = {
  async linkedChats(tx, personIds) {
    const r = (await tx.execute(
      sql`select distinct person_id::text as person_id from tool_telegram.telegram_chat
           where person_id = any(${uuidArray(personIds)}::uuid[]) and blocked_at is null`,
    )) as unknown as { rows: { person_id: string }[] };
    return new Set(r.rows.map((x) => x.person_id));
  },
};

export function telegramStepActions(repo: StepsRepo = sqlStepsRepo) {
  const eligibility = defineAction({
    id: 'telegram.steps.eligibility',
    version: 1,
    title: 'Telegram step eligibility',
    description: 'For a campaign review: which people can get a Telegram message step (they have a linked chat with the bot that has not blocked it), and why the others cannot. Reads only.',
    input: StepEligibilityInput,
    output: StepEligibilityOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx: ActionCtx, input) {
      const linked = await repo.linkedChats(ctx.tx, input.personIds);
      return {
        eligible: input.personIds.filter((id) => linked.has(id)),
        ineligible: input.personIds.filter((id) => !linked.has(id)).map((personId) => ({ personId, reason: NO_LINKED_CHAT })),
      };
    },
  });

  const prepare = defineAction({
    id: 'telegram.steps.prepare',
    version: 1,
    title: 'Prepare Telegram step',
    description: 'For a campaign review: the Telegram message one person would get from the step config, with their variables filled. A missing variable or an invalid config is returned as a flag, never sent. Reads only.',
    input: StepPrepareInput,
    output: StepPrepareOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(_ctx: ActionCtx, input) {
      const cfg = TelegramStepConfig.safeParse(input.config);
      if (!cfg.success) return { body: '', payload: null, flag: 'invalid_config' };
      const out = fillStepVariables(cfg.data.body, input.variables);
      const flag = out.missing.length > 0 ? `missing_variable:${out.missing[0]}` : out.text.length > MAX_TEXT ? 'too_long' : null;
      return { body: out.text, payload: { text: out.text }, flag };
    },
  });

  return [eligibility, prepare] as const;
}
