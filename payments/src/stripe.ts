// The `stripe` provider (mode `api`, recommended). Capability: payment.link@1.
// API: Stripe REST v1 (`https://api.stripe.com/v1`, `Authorization: Bearer <secret or restricted key>`),
// without the Stripe SDK. Stripe v1 takes form fields in the body of a POST (`postForm`). A test key
// (`sk_test_`, `rk_test_`) and a live key use the same host: the key decides.
// A link is a one-off Price (`POST /v1/prices` with `product_data`) and a Payment Link for it
// (`POST /v1/payment_links`, limited to one completed checkout). Payments arrive as signed webhooks
// (`Stripe-Signature`, core's `stripe-signature` verifier) and are parsed by `parseStripe`.
import { ZtrError, jsonApi, type JsonApi, type PaymentLink, type PaymentLinkInput, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { PERSON_KEY, REQUEST_USAGE, checkoutUrl, externalId, fractionDigits, isUuid, obj, plain, postForm, str, type ParsedPayment, type PaymentStatus, type Refusals } from './common.js';

export const STRIPE_ID = 'stripe';
export const STRIPE_API = 'https://api.stripe.com/v1';
const LABEL = 'Stripe';

const WORDS: Refusals = {
  401: { key: 'API key', next: 'copy the secret key again from Stripe and enter it here' },
  403: { key: 'key', next: 'allow the key to write products, prices and payment links in Stripe' },
  refused: 'check that your Stripe account takes this currency and that the amount is not too small',
};

// Currencies whose amount Stripe takes without decimals, and those with three; every other one has two,
// also ISK and UGX, which have no smaller unit in daily use (https://docs.stripe.com/currencies).
const NO_DECIMALS = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
const THREE_DECIMALS = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND']);

/** How many of Stripe's units make one of our minor units (1 for almost every currency; 100 for ISK). */
function unitFactor(currency: string): number {
  const c = currency.toUpperCase();
  return 10 ** ((NO_DECIMALS.has(c) ? 0 : THREE_DECIMALS.has(c) ? 3 : 2) - fractionDigits(c));
}

export function stripeClient(ctx: ProviderCtx): JsonApi {
  return jsonApi(ctx, { base: STRIPE_API, auth: { type: 'bearer' }, label: LABEL });
}

/** `GET /v1/payment_links?limit=1`: proves the key works and may read payment links. */
export async function stripeCheck(ctx: ProviderCtx): Promise<void> {
  const body = obj(
    await stripeClient(ctx)
      .get('/payment_links', { query: { limit: 1 } })
      .catch((err: unknown) => {
        throw plain(err, LABEL, WORDS);
      }),
  );
  if (body?.object !== 'list') throw new ZtrError('unavailable', `${LABEL} returned an unexpected response`);
  await ctx.usage({ ...REQUEST_USAGE });
}

export const stripeLink: PaymentLink = async (ctx, i: PaymentLinkInput) => {
  if (!isUuid(i.personId)) throw new ZtrError('invalid_input', 'personId must be a uuid');
  const key = await ctx.secret();
  if (!key) throw new ZtrError('needs_key', `the ${LABEL} API key is not set`);
  const post = async (path: string, fields: Record<string, string | number>) =>
    obj(
      await postForm(ctx, LABEL, `${STRIPE_API}${path}`, `Bearer ${key}`, fields).catch((err: unknown) => {
        throw plain(err, LABEL, WORDS);
      }),
    );
  const price = await post('/prices', {
    currency: i.currency.toLowerCase(),
    unit_amount: Math.round(i.amount * unitFactor(i.currency)),
    'product_data[name]': i.description,
    [`metadata[${PERSON_KEY}]`]: i.personId,
  });
  const priceId = externalId(price?.id, LABEL);
  await ctx.usage({ ...REQUEST_USAGE });
  const link = await post('/payment_links', {
    'line_items[0][price]': priceId,
    'line_items[0][quantity]': 1,
    'restrictions[completed_sessions][limit]': 1,
    [`metadata[${PERSON_KEY}]`]: i.personId,
    [`payment_intent_data[metadata][${PERSON_KEY}]`]: i.personId,
  });
  const id = externalId(link?.id, LABEL);
  const url = checkoutUrl(link?.url, LABEL);
  await ctx.usage({ ...REQUEST_USAGE });
  return { url, externalId: id };
};

const SESSION_EVENTS: Record<string, PaymentStatus | 'by_payment_status'> = {
  'checkout.session.completed': 'by_payment_status',
  'checkout.session.async_payment_succeeded': 'paid',
  'checkout.session.async_payment_failed': 'failed',
};

/**
 * Parses a Stripe event (`{ id, type, created, data: { object } }`). Checkout sessions of a payment
 * link carry `payment_link`; `completed` is paid when `payment_status` is `paid` (or needs no
 * payment), pending when an async method (bank debit) is still clearing. Null for events the
 * tool does not handle and for sessions not made through a payment link.
 */
export function parseStripe(body: unknown): ParsedPayment | null {
  const b = obj(body);
  const type = typeof b?.type === 'string' ? b.type : '';
  const rule = SESSION_EVENTS[type];
  if (!rule) return null;
  const o = obj(obj(b!.data)?.object);
  if (!o || o.object !== 'checkout.session') throw new ZtrError('invalid_input', 'Stripe event has no checkout session');
  const externalLinkId = str(o.payment_link, 300);
  if (!externalLinkId) return null;
  const externalPaymentId = str(o.id, 300);
  if (!externalPaymentId) throw new ZtrError('invalid_input', 'Stripe checkout session has no id');
  const status: PaymentStatus =
    rule === 'by_payment_status' ? (o.payment_status === 'paid' || o.payment_status === 'no_payment_required' ? 'paid' : 'pending') : rule;
  const created = typeof b!.created === 'number' && Number.isFinite(b!.created) ? new Date(b!.created * 1000) : null;
  const currency = typeof o.currency === 'string' && /^[a-z]{3}$/i.test(o.currency) ? o.currency.toUpperCase() : undefined;
  const total = typeof o.amount_total === 'number' && Number.isInteger(o.amount_total) && o.amount_total >= 0 ? o.amount_total : undefined;
  const amount = total !== undefined && currency ? Math.round(total / unitFactor(currency)) : total;
  return {
    externalLinkId,
    externalPaymentId,
    status,
    ...(amount !== undefined ? { amountMinor: amount } : {}),
    ...(currency ? { currency } : {}),
    at: (created && !Number.isNaN(created.getTime()) ? created : new Date()).toISOString(),
  };
}

export function createStripeProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: `the ${LABEL} API key is not set` };
      try {
        await stripeCheck(ctx);
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'payment.link@1': stripeLink },
  };
}
