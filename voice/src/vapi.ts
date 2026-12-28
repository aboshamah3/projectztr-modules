// `vapi` (alternative): Vapi phone calls. Bearer private API key; the assistant and the Vapi phone
// number id in settings. Every request goes through `jsonApi` → `ctx.fetch` (egress: api.vapi.ai).
// The disclosure line is sent as the assistant's first message, so it is spoken first. Vapi has no
// webhook signature scheme core verifies, so its results are read with `voice.calls.refresh`.
import { ZtrError, jsonApi, type JsonApi, type ProviderCtx, type VoiceCallStatus } from '@ztr/sdk';
import { plainRefusal, requireSetting, settingsOf, splitScript, withCoreRefusal, type CallState } from './common.js';
import { voiceProvider } from './transport.js';

export const VAPI_ID = 'vapi';
export const VAPI_API_BASE = 'https://api.vapi.ai';
const LABEL = 'Vapi';

export const vapiClient = (ctx: ProviderCtx): JsonApi => jsonApi(withCoreRefusal(ctx), { base: VAPI_API_BASE, auth: { type: 'bearer' }, label: LABEL });

/** Vapi `status` + `endedReason` → the capability's call state. */
export function vapiState(status: unknown, endedReason: unknown): CallState {
  const r = typeof endedReason === 'string' ? endedReason : '';
  switch (status) {
    case 'scheduled':
    case 'queued':
      return 'queued';
    case 'ringing':
      return 'ringing';
    case 'in-progress':
    case 'forwarding':
      return 'in_progress';
    case 'ended':
      if (/no-answer|did-not-answer|voicemail/.test(r)) return 'no_answer';
      if (/busy/.test(r)) return 'busy';
      if (/error|failed|fault|rejected/.test(r)) return 'failed';
      return 'completed';
    default:
      throw new ZtrError('unavailable', `${LABEL} returned an unexpected call status`);
  }
}

/** A Vapi call object → the capability's status (cost in USD). */
export function vapiStatus(c: Record<string, any>): VoiceCallStatus {
  const out: VoiceCallStatus = { state: vapiState(c.status, c.endedReason) };
  const started = Date.parse(String(c.startedAt ?? ''));
  const ended = Date.parse(String(c.endedAt ?? ''));
  if (Number.isFinite(started) && Number.isFinite(ended) && ended >= started) out.durationSecs = Math.round((ended - started) / 1000);
  const transcript = c.artifact?.transcript ?? c.transcript;
  if (typeof transcript === 'string' && transcript !== '') out.transcript = transcript;
  if (typeof c.cost === 'number' && Number.isFinite(c.cost) && c.cost >= 0) out.costMicros = Math.round(c.cost * 1_000_000);
  return out;
}

function callObject(res: unknown): Record<string, any> {
  const c = res as Record<string, any> | null;
  if (!c || typeof c !== 'object' || typeof c.id !== 'string' || c.id === '') throw new ZtrError('unavailable', `${LABEL} returned an unexpected response`);
  return c;
}

export function createVapiProvider() {
  return voiceProvider({
    id: VAPI_ID,
    label: LABEL,
    configured(ctx) {
      const s = settingsOf(ctx.settings);
      requireSetting(s.vapiAssistantId, 'vapiAssistantId', LABEL);
      requireSetting(s.vapiPhoneNumberId, 'vapiPhoneNumberId', LABEL);
    },
    async place(ctx, i) {
      const s = settingsOf(ctx.settings);
      const { opening, rest } = splitScript(i.script);
      const res = await vapiClient(ctx)
        .post('/call', {
          assistantId: requireSetting(s.vapiAssistantId, 'vapiAssistantId', LABEL),
          phoneNumberId: requireSetting(s.vapiPhoneNumberId, 'vapiPhoneNumberId', LABEL),
          customer: { number: i.to },
          assistantOverrides: {
            firstMessage: opening,
            firstMessageMode: 'assistant-speaks-first',
            variableValues: { script: rest },
            maxDurationSeconds: i.maxSeconds,
            // Vapi takes our own reference here, not at the top of the request.
            metadata: { ztr_dispatch: i.idempotencyKey },
          },
        })
        .catch((err: unknown) => plainRefusal(err, LABEL));
      return callObject(res).id as string;
    },
    async status(ctx, externalId) {
      const res = await vapiClient(ctx).get(`/call/${encodeURIComponent(externalId)}`).catch((err: unknown) => plainRefusal(err, LABEL));
      return vapiStatus(callObject(res));
    },
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: `the ${LABEL} API key is not set` };
      const s = settingsOf(ctx.settings);
      if (!s.vapiAssistantId || !s.vapiPhoneNumberId) return { ok: false, message: 'set the Vapi assistant and phone number ids (settings: vapiAssistantId, vapiPhoneNumberId)' };
      try {
        await vapiClient(ctx).get(`/assistant/${encodeURIComponent(s.vapiAssistantId)}`).catch((err: unknown) => plainRefusal(err, LABEL));
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError && err.code === 'not_found') return { ok: false, message: 'set the assistant id again, copied from the assistant in Vapi: Vapi has no assistant with this id (settings: vapiAssistantId)' };
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
  });
}
