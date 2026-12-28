// `360dialog` (alternative): a Meta business partner hosting the same Cloud API. API key in the
// `D360-API-KEY` header; the key is bound to one number, so no settings are needed.
import { ZtrError, jsonApi, type JsonApi, type ProviderCtx, type ProviderImpl, type Transport } from '@ztr/sdk';
import { assertSendable, preflightWindow, sendOnce } from './common.js';
import { cloudMessage, cloudMessageId, recipient } from './meta-cloud.js';
import { dialog360Refusal, withPlainRefusal } from './refusal.js';

export const DIALOG360_ID = 'dialog360';
export const DIALOG360_API_BASE = 'https://waba-v2.360dialog.io';
const LABEL = '360dialog';

export const dialogClient = (ctx: ProviderCtx): JsonApi =>
  jsonApi(ctx, { base: DIALOG360_API_BASE, auth: { type: 'header', name: 'D360-API-KEY' }, label: LABEL });

export function createDialog360Provider(): ProviderImpl {
  const transport: Transport = {
    async preflight(ctx, i) {
      return preflightWindow(ctx.store, i.to, new Date(), i.body);
    },
    async send(ctx, i) {
      const to = recipient(i.to);
      await assertSendable(ctx.store, to, i.body);
      const res = await withPlainRefusal(ctx, dialog360Refusal, (p) => sendOnce(p, LABEL, (c) => dialogClient(c).post('/messages', cloudMessage(to, i.body))));
      const externalId = cloudMessageId(res, LABEL);
      await ctx.usage({ costMicros: 0, units: 1, unit: 'message' });
      return { externalId };
    },
  };
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: `the ${LABEL} API key is not set` };
      try {
        await withPlainRefusal(ctx, dialog360Refusal, (c) => dialogClient(c).get('/v1/configs/webhook'));
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'message.send@1': transport },
  };
}
