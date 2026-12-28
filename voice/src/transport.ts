// One shape for every voice provider. `message.send@1` (a Transport) is the only way a call starts:
// core's dispatcher calls `send` after the outbound gate (channel voice: per-channel permission
// and suppression, quiet hours in the person's timezone, caps, budget) and a human approval, with
// the approved script as `body`. `voice.call@1` serves `status` only; its `start` refuses, so no
// action, job or other tool can dial around the gate.
import { ZtrError, type ProviderCtx, type ProviderImpl, type Transport, type VoiceCall, type VoiceCallStatus } from '@ztr/sdk';
import { assertDisclosed, attemptKey, callHandle, coreRefusal, pendingKey, recipient, refuseDirectStart, sentKey, type PendingCall } from './common.js';

/**
 * The longest call core lets a vendor place: 10 minutes. The manifest prices one
 * `send` at this length (`pricing.methods.send`), which is what core reserves before dialling.
 */
export const MAX_CALL_SECONDS = 600;

export interface VoiceVendor {
  id: string;
  label: string;
  /** Required settings present? Throws `unavailable`/`not_configured` before any network call. */
  configured(ctx: ProviderCtx): void;
  /** Places the call, at most `maxSeconds` long (both vendors take a limit); returns the provider's call id. */
  place(ctx: ProviderCtx, i: { to: string; script: string; idempotencyKey: string; maxSeconds: number }): Promise<string>;
  status(ctx: ProviderCtx, externalId: string): Promise<VoiceCallStatus>;
  check(ctx: ProviderCtx): Promise<{ ok: boolean; message?: string }>;
}

/** Error codes that prove the provider placed no call: core may retry or fail these as usual. */
const NOT_PLACED = new Set(['invalid_credentials', 'quota_exhausted', 'throttled', 'invalid_input', 'not_found', 'needs_key', 'forbidden', 'blocked_by_policy']);

/**
 * Did this create-call error prove no call was placed? Everything else (network error, timeout,
 * 5xx, malformed JSON, a 2xx without a call id, any error that is neither ours nor core's refusal) may have dialled.
 */
export function provesNotPlaced(err: unknown): boolean {
  if (coreRefusal(err)) return true;
  if (!(err instanceof ZtrError)) return false;
  if (NOT_PLACED.has(err.code)) return true;
  return err.code === 'unavailable' && (err.details as { reason?: unknown } | undefined)?.reason === 'not_configured';
}

const unknownOutcome = (label: string) =>
  new ZtrError('outcome_unknown', `${label}: the call may have been placed; held for review, never redialled`);

export function voiceProvider(v: VoiceVendor): ProviderImpl {
  const transport: Transport = {
    async send(ctx, i, o) {
      const to = recipient(i.to);
      assertDisclosed(i.body);
      // A retry of the same dispatch returns the call it already started: never dial twice.
      const prior = await ctx.store.get(sentKey(o.idempotencyKey));
      if (typeof prior === 'string' && prior !== '') return { externalId: prior };
      // An earlier attempt whose outcome is unknown (or that crashed mid-request): never redial.
      if ((await ctx.store.get(attemptKey(o.idempotencyKey))) !== undefined) throw unknownOutcome(v.label);
      v.configured(ctx);
      // Before the attempt is written down: when core cannot read the key, no call was placed.
      await ctx.secret();
      await ctx.store.set(attemptKey(o.idempotencyKey), new Date().toISOString());
      let externalId: string;
      try {
        externalId = await v.place(ctx, { to, script: i.body, idempotencyKey: o.idempotencyKey, maxSeconds: MAX_CALL_SECONDS });
      } catch (err) {
        // Only a definite "no call" lets core retry; anything ambiguous is `outcome_unknown`,
        // which core holds for human review and never resends.
        if (provesNotPlaced(err)) {
          await ctx.store.delete(attemptKey(o.idempotencyKey));
          throw err;
        }
        throw unknownOutcome(v.label);
      }
      try {
        await ctx.store.set(sentKey(o.idempotencyKey), externalId);
        const pending: PendingCall = {
          provider: v.id,
          externalId,
          handle: callHandle(v.id, externalId),
          to,
          dispatch: o.idempotencyKey,
          at: new Date().toISOString(),
        };
        await ctx.store.set(pendingKey(v.id, externalId), pending);
        await ctx.store.delete(attemptKey(o.idempotencyKey));
      } catch {
        // The call is placed but could not be recorded: a retry must not dial again.
        throw unknownOutcome(v.label);
      }
      // Per-minute prices are billed by the provider; the final cost arrives with the call result.
      await ctx.usage({ costMicros: 0, units: 1, unit: 'call' });
      return { externalId };
    },
  };
  const call: VoiceCall = {
    async start() {
      refuseDirectStart();
    },
    status: (ctx, externalId) => v.status(ctx, externalId),
  };
  return { check: (ctx) => v.check(ctx), capabilities: { 'message.send@1': transport, 'voice.call@1': call } };
}
