// The `paddle` provider (mode `api`, alternative). Capability: payment.link@1.
// API: Paddle Billing (`https://api.paddle.com`, `Authorization: Bearer <API key>`, JSON). A link is
// a transaction with a non-catalog price (`POST /transactions`); its `checkout.url` is the account's
// default payment link with the transaction id attached (Paddle → Checkout → Checkout settings must
// have a default payment link). A test key (`pdl_sdbx_…`) belongs to Paddle's test host, any other
// key to the live one. Paddle signs webhooks with its own scheme, which core has no verifier
// for yet: payments made through Paddle are recorded with `payments.mark_paid`.
import { ZtrError, jsonApi, type JsonApi, type PaymentLink, type PaymentLinkInput, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { PERSON_KEY, REQUEST_USAGE, checkoutUrl, externalId, isUuid, obj, plain, type Refusals } from './common.js';

export const PADDLE_ID = 'paddle';
export const PADDLE_API = 'https://api.paddle.com';
export const PADDLE_TEST_API = 'https://sandbox-api.paddle.com';
const LABEL = 'Paddle';

const WORDS: Refusals = {
  401: { key: 'API key', next: 'keys at Paddle run out after a while, so make a new one in Paddle and enter it here' },
  403: { key: 'key', next: 'make a key in Paddle that may write transactions and enter it here' },
  refused: 'check that your Paddle account is approved, takes this currency and has a default payment link (Checkout settings)',
};
const say = (err: unknown): never => {
  throw plain(err, LABEL, WORDS);
};

export async function paddleClient(ctx: ProviderCtx): Promise<JsonApi> {
  const test = (await ctx.secret())?.startsWith('pdl_sdbx_');
  return jsonApi(ctx, { base: test ? PADDLE_TEST_API : PADDLE_API, auth: { type: 'bearer' }, label: LABEL });
}

/** `GET /event-types`: proves the key works. */
export async function paddleCheck(ctx: ProviderCtx): Promise<void> {
  const body = obj(await (await paddleClient(ctx)).get('/event-types').catch(say));
  if (!Array.isArray(body?.data)) throw new ZtrError('unavailable', `${LABEL} returned an unexpected response`);
  await ctx.usage({ ...REQUEST_USAGE });
}

export const paddleLink: PaymentLink = async (ctx, i: PaymentLinkInput) => {
  if (!isUuid(i.personId)) throw new ZtrError('invalid_input', 'personId must be a uuid');
  const body = obj(
    await (await paddleClient(ctx)).post('/transactions', {
      items: [
        {
          quantity: 1,
          price: {
            description: i.description,
            name: i.description.slice(0, 150),
            product: { name: i.description.slice(0, 200), tax_category: 'standard' },
            unit_price: { amount: String(i.amount), currency_code: i.currency.toUpperCase() },
          },
        },
      ],
      collection_mode: 'automatic',
      custom_data: { [PERSON_KEY]: i.personId },
    }).catch(say),
  );
  const data = obj(body?.data);
  const id = externalId(data?.id, LABEL);
  const checkout = obj(data?.checkout);
  if (!checkout || checkout.url === null || checkout.url === undefined) {
    throw new ZtrError('invalid_input', `${LABEL} returned no checkout link: set a default payment link in Paddle (Checkout settings)`);
  }
  const url = checkoutUrl(checkout.url, LABEL);
  await ctx.usage({ ...REQUEST_USAGE });
  return { url, externalId: id };
};

export function createPaddleProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: `the ${LABEL} API key is not set` };
      try {
        await paddleCheck(ctx);
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'payment.link@1': paddleLink },
  };
}
