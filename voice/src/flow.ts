// Call results. Retell: core verifies the webhook (manifest `webhooks[]`, `x-retell-signature` with
// the Retell API key), stores the receipt once and emits `webhook.received`; this flow reads the raw
// body and records the call (state, duration, cost) and its transcript. Vapi (and any call whose
// webhook was missed): `voice.calls.refresh` reads the status through `voice.call@1` and applies it
// the same way. Nothing here places a call.
import type { ActionCtx, VoiceCallStatus } from '@ztr/sdk';
import { FINAL_STATES, dispatchIdOf, nonNegInt, toE164, type CallState } from './common.js';
import { RETELL_ID, retellState } from './retell.js';
import type { VoiceRepo } from './repo.js';

/** Webhook slug → provider id. Only Retell signs its webhooks with a scheme core verifies. */
export const WEBHOOK_SLUGS = { 'voice.retell': RETELL_ID } as const;

/** Emitted once per call reaching a final state (ids and state only: no number, no transcript). */
export const CALL_ENDED = 'voice.call.ended';

export interface CallResult {
  provider: string;
  externalId: string;
  phone: string;
  dispatch: string | null;
  state: CallState;
  endedReason: string | null;
  durationSecs?: number;
  costMicros?: number;
  startedAt: Date | null;
  endedAt: Date | null;
  transcript: string | null;
}

const msDate = (v: unknown): Date | null => {
  const n = nonNegInt(v);
  return n === undefined || n === 0 ? null : new Date(n);
};

/** Parses a Retell webhook body (`call_started`, `call_ended`, `call_analyzed`). Null when it is not one of ours. */
export function parseRetellWebhook(body: unknown): CallResult | null {
  const b = body as { event?: unknown; call?: Record<string, any> } | null;
  if (!b || typeof b.event !== 'string' || !['call_started', 'call_ended', 'call_analyzed'].includes(b.event)) return null;
  const c = b.call;
  if (!c || typeof c.call_id !== 'string' || c.call_id === '' || c.call_id.length > 300) return null;
  if (c.direction !== undefined && c.direction !== 'outbound') return null;
  const phone = toE164(c.to_number);
  if (!phone) return null;
  let state: CallState;
  try {
    state = retellState(c.call_status, c.disconnection_reason);
  } catch {
    return null;
  }
  const startedAt = msDate(c.start_timestamp);
  const endedAt = msDate(c.end_timestamp);
  const ms = nonNegInt(c.duration_ms) ?? (startedAt && endedAt && endedAt >= startedAt ? endedAt.getTime() - startedAt.getTime() : undefined);
  const cents = c.call_cost?.combined_cost;
  return {
    provider: RETELL_ID,
    externalId: c.call_id,
    phone,
    dispatch: typeof c.metadata?.ztr_dispatch === 'string' ? c.metadata.ztr_dispatch : null,
    state,
    endedReason: typeof c.disconnection_reason === 'string' ? c.disconnection_reason.slice(0, 200) : null,
    ...(ms !== undefined ? { durationSecs: Math.round(ms / 1000) } : {}),
    ...(typeof cents === 'number' && Number.isFinite(cents) && cents >= 0 ? { costMicros: Math.round(cents * 10_000) } : {}),
    startedAt,
    endedAt,
    transcript: typeof c.transcript === 'string' && c.transcript !== '' ? c.transcript : null,
  };
}

/** A `voice.call@1` status for a pending call → a call result. */
export function resultFromStatus(p: { provider: string; externalId: string; to: string; dispatch: string }, s: VoiceCallStatus, now: Date): CallResult {
  return {
    provider: p.provider,
    externalId: p.externalId,
    phone: p.to,
    dispatch: p.dispatch,
    state: s.state,
    endedReason: null,
    ...(s.durationSecs !== undefined ? { durationSecs: s.durationSecs } : {}),
    ...(s.costMicros !== undefined ? { costMicros: s.costMicros } : {}),
    startedAt: null,
    endedAt: FINAL_STATES.has(s.state) ? now : null,
    transcript: s.transcript ?? null,
  };
}

/** Records a call result: the call row, its transcript, and (once final) clears the pending entry. */
export async function applyResult(ctx: ActionCtx, repo: VoiceRepo, r: CallResult): Promise<{ callId: string; created: boolean; final: boolean }> {
  const dispatchId = dispatchIdOf(r.dispatch);
  const personId = await repo.personForCall(ctx.tx, { dispatchId, phone: r.phone });
  const { id, created } = await repo.upsertCall(ctx.tx, {
    provider: r.provider,
    externalId: r.externalId,
    dispatchId,
    personId,
    phone: r.phone,
    status: r.state,
    endedReason: r.endedReason,
    ...(r.durationSecs !== undefined ? { durationSecs: r.durationSecs } : {}),
    ...(r.costMicros !== undefined ? { costMicros: r.costMicros } : {}),
    startedAt: r.startedAt,
    endedAt: r.endedAt,
  });
  if (r.transcript) await repo.setTranscript(ctx.tx, id, personId, r.transcript);
  const final = FINAL_STATES.has(r.state);
  if (final) {
    // Emitted once: only the result that clears the call's pending entry.
    if (await repo.clearPending(ctx.tx, r.provider, r.externalId)) await ctx.emit(CALL_ENDED, { callId: id, personId, provider: r.provider, state: r.state, outcome: r.state.replace(/_/g, ' ') });
  }
  return { callId: id, created, final };
}

/** `webhook.received` subscriber: reads the stored receipt of this tool's endpoint. */
export async function onWebhook(ctx: ActionCtx, repo: VoiceRepo, payload: unknown): Promise<{ callId: string; created: boolean; final: boolean } | null> {
  const p = payload as { receiptId?: unknown; slug?: unknown } | null;
  const slug = typeof p?.slug === 'string' ? p.slug : '';
  if (!(slug in WEBHOOK_SLUGS) || typeof p?.receiptId !== 'string') return null;
  const raw = await repo.receiptBody(ctx.tx, p.receiptId);
  if (!raw) return null;
  let parsed: CallResult | null;
  try {
    parsed = parseRetellWebhook(JSON.parse(Buffer.from(raw).toString('utf8')));
  } catch {
    return null;
  }
  return parsed ? applyResult(ctx, repo, parsed) : null;
}
