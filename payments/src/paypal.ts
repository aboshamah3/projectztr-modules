// The `paypal` provider (mode `api`, alternative). Capability: payment.link@1.
// API: PayPal REST (`https://api-m.paypal.com`). The key is the client id and secret of a live
// PayPal REST app, from the two fields of the card (`{ client_id, client_secret }`) or as
// `<client id>:<client secret>`; test apps live on another host and are refused. It is exchanged for
// an access token (`POST /v1/oauth2/token`, Basic auth, form body `grant_type=client_credentials`),
// which is used as a bearer token for the calls that follow. A link is a PayPal invoice
// (`POST /v2/invoicing/invoices`) "sent" without any email (`POST /v2/invoicing/invoices/{id}/send`
// with `send_to_recipient: false`), which returns the payer link. PayPal webhooks are verified by an API call, which core does not do: payments made
// through PayPal are recorded with `payments.mark_paid`.
import { ZtrError, jsonApi, type JsonApi, type PaymentLink, type PaymentLinkInput, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { PERSON_KEY, REQUEST_USAGE, checkoutUrl, decimalAmount, externalId, isUuid, obj, plain, postForm, type Refusals } from './common.js';

export const PAYPAL_ID = 'paypal';
export const PAYPAL_API = 'https://api-m.paypal.com';
const LABEL = 'PayPal';

const WORDS: Refusals = {
  401: { key: 'client ID and secret', next: 'copy both from the Live side of your PayPal app (not Sandbox) and enter them here' },
  403: { key: 'app', next: 'switch on Invoicing for the app in PayPal, then try again' },
  refused: 'check that PayPal takes this currency and that your PayPal account is a confirmed business account',
};
const say = (err: unknown): never => {
  throw plain(err, LABEL, WORDS);
};

/** PayPal answers an amount with decimals in these with an error (developer.paypal.com, currency codes). */
const WHOLE_ONLY = new Set(['HUF', 'JPY', 'TWD']);

function invoiceAmount(amountMinor: number, currency: string): string {
  const v = decimalAmount(amountMinor, currency);
  if (!WHOLE_ONLY.has(currency)) return v;
  const [whole, rest = ''] = v.split('.');
  if (/[1-9]/.test(rest)) throw new ZtrError('invalid_input', `${LABEL} takes only whole amounts in ${currency}: leave out the decimals`);
  return whole!;
}

/** `<client id>:<client secret>` from the stored key, whichever way it was entered. */
function idAndSecret(stored: string): string {
  let pair = stored;
  if (stored.trimStart().startsWith('{')) {
    try {
      const v = obj(JSON.parse(stored));
      pair = `${typeof v?.client_id === 'string' ? v.client_id.trim() : ''}:${typeof v?.client_secret === 'string' ? v.client_secret.trim() : ''}`;
    } catch {
      pair = '';
    }
  }
  if (!/^[^:\s]+:[^\s]+$/.test(pair)) throw new ZtrError('invalid_credentials', `Enter both the client ID and the secret of your ${LABEL} app`);
  return pair;
}

/** Exchanges the client id and secret for an access token, then returns a client that uses it. */
export async function paypalClient(ctx: ProviderCtx): Promise<JsonApi> {
  const secret = await ctx.secret();
  if (!secret) throw new ZtrError('needs_key', `the ${LABEL} client id and secret are not set`);
  const basic = `Basic ${Buffer.from(idAndSecret(secret), 'utf8').toString('base64')}`;
  const tok = obj(await postForm(ctx, LABEL, `${PAYPAL_API}/v1/oauth2/token`, basic, { grant_type: 'client_credentials' }).catch(say));
  const token = tok?.access_token;
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/=-]{1,4000}$/.test(token)) {
    throw new ZtrError('unavailable', `${LABEL} returned an unexpected response`);
  }
  await ctx.usage({ ...REQUEST_USAGE });
  return jsonApi(ctx, { base: PAYPAL_API, auth: { type: 'none' }, label: LABEL, headers: { authorization: `Bearer ${token}` } });
}

export const paypalLink: PaymentLink = async (ctx, i: PaymentLinkInput) => {
  if (!isUuid(i.personId)) throw new ZtrError('invalid_input', 'personId must be a uuid');
  const currency = i.currency.toUpperCase();
  const value = invoiceAmount(i.amount, currency);
  const api = await paypalClient(ctx);
  const invoice = obj(
    await api.post(
      '/v2/invoicing/invoices',
      {
        detail: { currency_code: currency, reference: `${PERSON_KEY}:${i.personId}`, note: i.description.slice(0, 4000) },
        items: [{ name: i.description.slice(0, 200), quantity: '1', unit_amount: { currency_code: currency, value } }],
      },
      { headers: { prefer: 'return=representation' } },
    ).catch(say),
  );
  const id = externalId(invoice?.id, LABEL);
  await ctx.usage({ ...REQUEST_USAGE });
  const sent = obj(await api.post(`/v2/invoicing/invoices/${encodeURIComponent(id)}/send`, { send_to_invoicer: false, send_to_recipient: false }).catch(say));
  const url = checkoutUrl(sent?.href, LABEL);
  await ctx.usage({ ...REQUEST_USAGE });
  return { url, externalId: id };
};

export function createPaypalProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: `the ${LABEL} client id and secret are not set` };
      try {
        await paypalClient(ctx);
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'payment.link@1': paypalLink },
  };
}
