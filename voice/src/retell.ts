// `retell` (recommended): Retell AI phone calls. Bearer API key; the calling number (bought or
// imported in Retell, bound to an agent) and optionally an agent override in settings. Every
// request goes through `jsonApi` → `ctx.fetch` (egress: api.retellai.com). Call results arrive on
// Retell's signed webhook (`voice.retell`, verified by core with the Retell API key).
import { ZtrError, jsonApi, type JsonApi, type ProviderCtx, type VoiceCallStatus } from '@ztr/sdk';
import { nonNegInt, plainRefusal, requireSetting, settingsOf, splitScript, withCoreRefusal, type CallState } from './common.js';
import { voiceProvider } from './transport.js';

export const RETELL_ID = 'retell';
export const RETELL_API_BASE = 'https://api.retellai.com';
const LABEL = 'Retell';

export const retellClient = (ctx: ProviderCtx): JsonApi => jsonApi(withCoreRefusal(ctx), { base: RETELL_API_BASE, auth: { type: 'bearer' }, label: LABEL });

const NO_ANSWER = new Set(['dial_no_answer', 'voicemail_reached', 'machine_detected']);
const BUSY = new Set(['dial_busy']);
const FAILED = new Set([
  'dial_failed', 'error_inbound_webhook', 'error_llm_websocket_open', 'error_unknown', 'invalid_destination',
  'telephony_provider_permission_denied', 'telephony_provider_unavailable', 'sip_routing_error', 'network_blocked',
  'concurrency_limit_reached', 'no_concurrency_fallback', 'registered_call_timeout', 'user_declined',
  'no_valid_payment', 'credit_exhausted', 'budget_reached', 'scam_detected', 'marked_as_spam',
]);

/** Retell `call_status` + `disconnection_reason` → the capability's call state. */
export function retellState(status: unknown, reason: unknown): CallState {
  const r = typeof reason === 'string' ? reason : '';
  if (NO_ANSWER.has(r)) return 'no_answer';
  if (BUSY.has(r)) return 'busy';
  switch (status) {
    case 'registered':
      return 'queued';
    case 'ongoing':
      return 'in_progress';
    case 'ended':
      return FAILED.has(r) || r.startsWith('error') ? 'failed' : 'completed';
    case 'not_connected':
    case 'error':
      return 'failed';
    default:
      throw new ZtrError('unavailable', `${LABEL} returned an unexpected call status`);
  }
}

/** A Retell call object → the capability's status (cost: `call_cost.combined_cost`, in cents). */
export function retellStatus(c: Record<string, any>): VoiceCallStatus {
  const out: VoiceCallStatus = { state: retellState(c.call_status, c.disconnection_reason) };
  const start = nonNegInt(c.start_timestamp);
  const end = nonNegInt(c.end_timestamp);
  const ms = nonNegInt(c.duration_ms) ?? (start !== undefined && end !== undefined && end >= start ? end - start : undefined);
  if (ms !== undefined) out.durationSecs = Math.round(ms / 1000);
  if (typeof c.transcript === 'string' && c.transcript !== '') out.transcript = c.transcript;
  const cents = c.call_cost?.combined_cost;
  if (typeof cents === 'number' && Number.isFinite(cents) && cents >= 0) out.costMicros = Math.round(cents * 10_000);
  return out;
}

function callObject(res: unknown): Record<string, any> {
  const c = res as Record<string, any> | null;
  if (!c || typeof c !== 'object' || typeof c.call_id !== 'string' || c.call_id === '') {
    throw new ZtrError('unavailable', `${LABEL} returned an unexpected response`);
  }
  return c;
}

export function createRetellProvider() {
  return voiceProvider({
    id: RETELL_ID,
    label: LABEL,
    configured(ctx) {
      requireSetting(settingsOf(ctx.settings).fromNumber, 'fromNumber', LABEL);
    },
    async place(ctx, i) {
      const s = settingsOf(ctx.settings);
      const { opening, rest } = splitScript(i.script);
      const res = await retellClient(ctx)
        .post('/v2/create-phone-call', {
          from_number: requireSetting(s.fromNumber, 'fromNumber', LABEL),
          to_number: i.to,
          ...(s.retellAgentId ? { override_agent_id: s.retellAgentId } : {}),
          // The length limit of this one call: without it the agent's own applies (Retell's default is 1 hour).
          agent_override: { agent: { max_call_duration_ms: i.maxSeconds * 1000 } },
          // The agent's begin message is {{disclosure}}; its prompt follows {{script}} (docs/tools/voice.md).
          retell_llm_dynamic_variables: { disclosure: opening, script: rest, full_script: i.script },
          metadata: { ztr_dispatch: i.idempotencyKey },
        })
        .catch((err: unknown) => plainRefusal(err, LABEL));
      return callObject(res).call_id as string;
    },
    async status(ctx, externalId) {
      const res = await retellClient(ctx).get(`/v2/get-call/${encodeURIComponent(externalId)}`).catch((err: unknown) => plainRefusal(err, LABEL));
      return retellStatus(callObject(res));
    },
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: `the ${LABEL} API key is not set` };
      if (!settingsOf(ctx.settings).fromNumber) return { ok: false, message: 'set the calling number (settings: fromNumber)' };
      try {
        // Free: how many calls run now and how many may. It only proves the key.
        await retellClient(ctx).get('/get-concurrency').catch((err: unknown) => plainRefusal(err, LABEL));
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
  });
}
