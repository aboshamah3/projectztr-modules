// `meta-cloud` (recommended): the WhatsApp Business Cloud API, hosted by Meta. Bearer token (a
// system-user access token), the business phone number id in settings. Every request goes through
// `jsonApi` → `ctx.fetch` (egress: graph.facebook.com). Sending happens only when core's
// dispatcher calls this transport after the gate and a human approval.
import { ZtrError, jsonApi, type JsonApi, type ProviderCtx, type ProviderImpl, type Transport } from '@ztr/sdk';
import { assertSendable, digitsOf, parseTemplateBody, preflightWindow, requireSetting, sendOnce, settingsOf, toE164 } from './common.js';
import { metaRefusal, withPlainRefusal } from './refusal.js';

export const META_CLOUD_ID = 'meta-cloud';
/** Graph API version (changelog read 2026-12-25): v27.0 is current; v21.0, used before, ends on 2027-01-21. */
export const META_API_BASE = 'https://graph.facebook.com/v27.0';
const LABEL = 'Meta WhatsApp Cloud API';

export const metaClient = (ctx: ProviderCtx): JsonApi => jsonApi(ctx, { base: META_API_BASE, auth: { type: 'bearer' }, label: LABEL });

/** The Cloud API message body (also used by 360dialog, which speaks the same format). */
export function cloudMessage(to: string, body: string): Record<string, unknown> {
  const tpl = parseTemplateBody(body);
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to: digitsOf(to) };
  return tpl
    ? { ...base, type: 'template', template: { name: tpl.name, language: { code: tpl.language } } }
    : { ...base, type: 'text', text: { preview_url: false, body } };
}

/** `{ messages: [{ id }] }` → the message id; anything else is a malformed answer. */
export function cloudMessageId(res: unknown, label: string): string {
  const id = (res as { messages?: { id?: unknown }[] } | null)?.messages?.[0]?.id;
  // A 2xx without a message id: the message may be out, never retried.
  if (typeof id !== 'string' || id === '') throw new ZtrError('outcome_unknown', `${label} answered without a message id; the message may have been sent`);
  return id;
}

export function recipient(to: string): string {
  const e = toE164(to);
  if (!e) throw new ZtrError('invalid_input', 'the recipient is not a phone number in international format');
  return e;
}

export function createMetaCloudProvider(): ProviderImpl {
  const transport: Transport = {
    async preflight(ctx, i) {
      return preflightWindow(ctx.store, i.to, new Date(), i.body);
    },
    async send(ctx, i) {
      const to = recipient(i.to);
      await assertSendable(ctx.store, to, i.body);
      const phoneNumberId = requireSetting(settingsOf(ctx.settings).phoneNumberId, 'phoneNumberId', LABEL);
      const res = await withPlainRefusal(ctx, metaRefusal, (p) =>
        sendOnce(p, LABEL, (c) => metaClient(c).post(`/${encodeURIComponent(phoneNumberId)}/messages`, cloudMessage(to, i.body))),
      );
      const externalId = cloudMessageId(res, LABEL);
      // Meta bills each delivered message and its answer names no amount: core settles at `pricing`.
      await ctx.usage({ costMicros: 0, units: 1, unit: 'message' });
      return { externalId };
    },
  };
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: `the ${LABEL} access token is not set` };
      const id = settingsOf(ctx.settings).phoneNumberId;
      if (!id) return { ok: false, message: 'set the WhatsApp phone number id (settings: phoneNumberId)' };
      try {
        await withPlainRefusal(ctx, metaRefusal, (c) => metaClient(c).get(`/${encodeURIComponent(id)}`, { query: { fields: 'display_phone_number' } }));
        return { ok: true };
      } catch (err) {
        const status = err instanceof ZtrError ? (err.details as { status?: unknown } | undefined)?.status : undefined;
        if (err instanceof ZtrError && (err.code === 'not_found' || (err.code === 'invalid_input' && status === 400))) {
          return { ok: false, message: 'set the phone number id again, copied from WhatsApp Manager: Meta does not know this one, or the access token may not see it (settings: phoneNumberId)' };
        }
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'message.send@1': transport },
  };
}
