// MillionVerifier (mode `api`, key, egress api.millionverifier.com).
// GET https://api.millionverifier.com/api/v3/?api=KEY&email=… → { result, resultcode, subresult, credits, error }.
// The key travels in the query string (the provider's API), so a URL is never put in an error. A wrong key or
// an empty account is a word in `error`, with HTTP 200.
import { ZtrError, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { costOf, fail, httpError, missingKey, noCredit, wrongKey, type VerifyResult, type VerifyStatus } from './common.js';
import { checkMaxMicros } from './prices.js';

export const MV_BASE = 'https://api.millionverifier.com';
/** One credit. */
export const MV_COST_MICROS = checkMaxMicros(['millionverifier']);

/** `free`: MillionVerifier gives the credit back when it cannot tell. */
const MAP: Record<string, { status: VerifyStatus; reason?: string; free?: true }> = {
  ok: { status: 'valid' },
  catch_all: { status: 'unknown', reason: 'catch_all', free: true },
  unknown: { status: 'unknown', reason: 'unknown', free: true },
  disposable: { status: 'risky', reason: 'disposable' },
  invalid: { status: 'invalid', reason: 'invalid' },
  error: { status: 'unknown', reason: 'no_answer', free: true },
};

/** The refusal behind a word of `error`; the vendor's own text is not repeated. */
function refusal(error: string): ZtrError {
  const e = error.toLowerCase();
  if (e.includes('credit')) return noCredit('MillionVerifier');
  if (e.includes('ip_address') || e.includes('ip address')) return fail('unavailable', "MillionVerifier blocks this server's address: allow it in your MillionVerifier account, or ask their support");
  if (e.includes('api')) return wrongKey('MillionVerifier');
  return fail('unavailable', 'MillionVerifier could not check this address: try again in a few minutes');
}

async function getJson(ctx: ProviderCtx, path: string): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await ctx.fetch(`${MV_BASE}${path}`, { headers: { accept: 'application/json' } });
  } catch (err) {
    if ((err as { code?: string }).code === 'forbidden') throw err;
    throw fail('unavailable', 'MillionVerifier could not be reached: try again in a few minutes');
  }
  if (!res.ok) throw httpError('MillionVerifier', res.status);
  let body: Record<string, unknown>;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    throw fail('unavailable', 'MillionVerifier returned an unreadable answer: try again in a few minutes');
  }
  if (typeof body?.error === 'string' && body.error !== '') throw refusal(body.error);
  return body;
}

async function key(ctx: ProviderCtx): Promise<string> {
  const k = await ctx.secret();
  if (!k) throw missingKey('millionverifier');
  return k;
}

export async function verifyMillionVerifier(ctx: ProviderCtx, email: string): Promise<VerifyResult> {
  const k = await key(ctx);
  const body = await getJson(ctx, `/api/v3/?api=${encodeURIComponent(k)}&email=${encodeURIComponent(email)}&timeout=10`);
  const { free, ...verdict } = MAP[String(body.result ?? '').toLowerCase()] ?? { status: 'unknown' as const, reason: 'unrecognised_result', free: undefined };
  const costMicros = free ? 0 : MV_COST_MICROS;
  await ctx.usage({ costMicros, units: free ? 0 : 1, unit: 'credit' });
  return { ...verdict, ...costOf(costMicros) };
}

export function millionVerifierProvider(): ProviderImpl {
  return {
    async check(ctx) {
      const k = await ctx.secret();
      if (!k) return { ok: false, message: 'the MillionVerifier API key is not set' };
      try {
        await getJson(ctx, `/api/v3/credits?api=${encodeURIComponent(k)}`);
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: {
      'email.verify@1': (ctx, i) => verifyMillionVerifier(ctx, i.email),
    },
  };
}
