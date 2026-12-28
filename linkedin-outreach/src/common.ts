// Shared pieces of the linkedin-outreach tool: settings, the daily invite cap and the guarded
// invite sender both automated providers use as their message.send@1 transport.
import { z } from 'zod';
import { ZtrError, type ProviderCtx, type Transport } from '@ztr/sdk';

export const TOOL_ID = 'linkedin-outreach';

/** LinkedIn limits invites itself (about 100 to 200 a week on a paid account); this tool never sends more than 20 a day. */
export const DAILY_INVITE_CAP = 20;
/** LinkedIn caps the note of a connection invite at 300 characters (200 on a free account, which LinkedIn checks itself). */
export const INVITE_NOTE_MAX = 300;

export const Settings = z
  .object({
    /** Lower than 20 to send fewer invites a day; never higher. */
    dailyInviteCap: z.number().int().min(1).max(DAILY_INVITE_CAP).optional(),
    /** Unipile: the API host ("DSN") of an account from before Unipile v2, e.g. `api8.unipile.com:13851`. Not set for a v2 account. */
    unipileDsn: z
      .string()
      .regex(/^[a-z0-9-]+\.unipile\.com(:\d{2,5})?$/i, 'the Unipile DSN looks like api8.unipile.com:13851')
      .optional(),
    /** Unipile: the id of the connected LinkedIn account (`acc_…` on Unipile v2). */
    unipileAccountId: z.string().min(1).max(200).optional(),
    /** HeyReach: the id of the LinkedIn sender account. */
    heyreachAccountId: z.number().int().positive().optional(),
    /** HeyReach: the campaign the leads are added to (its invite template should use {ztr_note}). */
    heyreachCampaignId: z.number().int().positive().optional(),
  })
  .passthrough();
export type Settings = z.infer<typeof Settings>;

export function settingsOf(ctx: { settings: unknown }): Settings {
  const r = Settings.safeParse(ctx.settings ?? {});
  if (!r.success) throw new ZtrError('invalid_input', 'linkedin-outreach settings are invalid', { issues: r.error.issues.map((i) => i.message) });
  return r.data;
}

export function inviteCap(s: Settings): number {
  return Math.min(s.dailyInviteCap ?? DAILY_INVITE_CAP, DAILY_INVITE_CAP);
}

/** UTC day (`YYYY-MM-DD`) of `at`. */
export const dayOf = (at: Date): string => at.toISOString().slice(0, 10);

/** Start of the UTC day of `at`. */
export const startOfDay = (at: Date): Date => new Date(`${dayOf(at)}T00:00:00.000Z`);

const countKey = (day: string) => `invites:${day}`;
const sentKey = (idempotencyKey: string) => `sent:${idempotencyKey}`.slice(0, 200);

/** Invites sent today through the automated providers (the tool store, per workspace). */
export async function invitesSentToday(ctx: ProviderCtx, now: Date): Promise<number> {
  const v = await ctx.store.get(countKey(dayOf(now)));
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** LinkedIn's own id of a person (`ACo…`), which stays when they change their public name. */
export const MEMBER_ID = /^AC[A-Za-z0-9_-]{20,}$/;

/**
 * Who `to` is: the last part of a person's LinkedIn address (their public name or member id). Core stores
 * a LinkedIn contact as `linkedin.com/in/<name>`, decoded and without `https://`.
 */
export function linkedinName(to: string): string {
  const raw = to.trim().replace(/^https?:\/\//i, '');
  const part = /^(?:[a-z0-9-]+\.)*linkedin\.com\/in\/([^/?#]+)/i.exec(raw)?.[1] ?? raw;
  let name: string;
  try {
    name = decodeURIComponent(part);
  } catch {
    name = '';
  }
  if (!/^[^\s/\\?#:@]{2,200}$/u.test(name)) throw new ZtrError('invalid_input', 'this is not the LinkedIn address of a person (it looks like linkedin.com/in/jane-doe)');
  return name;
}

const codeOf = (err: unknown) => (err instanceof ZtrError ? err.code : null);
export const statusOf = (err: unknown): number | null => {
  const status = err instanceof ZtrError ? (err.details as { status?: unknown } | undefined)?.status : undefined;
  return typeof status === 'number' ? status : null;
};

/**
 * The one request that sends. When its answer is lost or broken the invite may be out, so the error is
 * `outcome_unknown`: core shows it to a person and never sends it again by itself. 503 is a refusal at the
 * door ("try again later"): nothing was sent.
 */
export async function sendOnce<T>(vendor: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (codeOf(err) !== 'unavailable' || statusOf(err) === 503) throw err;
    throw unclear(vendor);
  }
}
export const unclear = (vendor: string): ZtrError =>
  new ZtrError('outcome_unknown', `it is unclear whether ${vendor} sent this invite: look at your sent invitations on LinkedIn before you try again`);

export interface InviteSender {
  /** Sends one connection invite with `note` to `to` (`linkedinName`); returns the vendor's id. */
  invite(ctx: ProviderCtx, s: Settings, i: { to: string; note: string; idempotencyKey: string }): Promise<string>;
}

/**
 * The message.send@1 transport of an automated provider. Core calls it only after the outbound gate
 * and a human approval (`dispatch.channel.create`). It keeps the daily cap (refusing the 21st invite
 * of the UTC day with `quota_exhausted`, before any network call) and never sends one idempotency key
 * twice.
 */
export function inviteTransport(sender: InviteSender, now: () => Date = () => new Date()): Transport {
  return {
    async send(ctx, i, o) {
      const s = settingsOf(ctx);
      const done = await ctx.store.get(sentKey(o.idempotencyKey));
      if (typeof done === 'string') return { externalId: done };
      const note = i.body.trim();
      if (note.length === 0) throw new ZtrError('invalid_input', 'a LinkedIn invite needs a note');
      if (note.length > INVITE_NOTE_MAX) {
        throw new ZtrError('invalid_input', `a LinkedIn invite note is at most ${INVITE_NOTE_MAX} characters (got ${note.length})`);
      }
      const to = linkedinName(i.to);
      const at = now();
      const cap = inviteCap(s);
      const sent = await invitesSentToday(ctx, at);
      if (sent >= cap) {
        throw new ZtrError('quota_exhausted', `the daily cap of ${cap} LinkedIn invites is reached; it resets at 00:00 UTC`, {
          reason: 'daily_invite_cap',
          cap,
          sent,
        });
      }
      let externalId: string;
      try {
        externalId = await sender.invite(ctx, s, { to, note, idempotencyKey: o.idempotencyKey });
      } catch (err) {
        // It may be out: it counts, so that the limit is never passed.
        if (codeOf(err) === 'outcome_unknown') await ctx.store.set(countKey(dayOf(at)), sent + 1);
        throw err;
      }
      await ctx.store.set(countKey(dayOf(at)), sent + 1);
      await ctx.store.set(sentKey(o.idempotencyKey), externalId);
      await ctx.usage({ costMicros: 0, units: 1, unit: 'invites' });
      return { externalId };
    },
  };
}
