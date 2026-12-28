import { randomUUID } from 'node:crypto';
import { ZtrError, needsKeyError, type ErrorCode } from '@ztr/sdk';

export type VerifyStatus = 'valid' | 'invalid' | 'risky' | 'unknown';
export interface VerifyResult {
  status: VerifyStatus;
  reason?: string;
  costMicros: number;
  /** Set with `providerRunId` when a paid provider charged nothing (see `costOf`). */
  cumulative?: boolean;
  providerRunId?: string;
}

/** Errors carry only a code and a fixed message: never a URL, a header or a provider body. */
export const fail = (code: ErrorCode, message: string, details?: Record<string, unknown>): ZtrError => new ZtrError(code, message, details);

/** `details.reason` of an empty vendor account: a matter of that account, not of a spend limit here. */
export const PROVIDER_CREDIT = 'provider_credit';

// A vendor's refusal in plain words: what is wrong and what to do next.
export const wrongKey = (provider: string): ZtrError => fail('auth_expired', `${provider} did not accept the API key: enter a working key for ${provider}`);
export const noCredit = (provider: string, todo = `add credits at ${provider}`): ZtrError =>
  fail('quota_exhausted', `the ${provider} account has no credit left: ${todo}`, { reason: PROVIDER_CREDIT });
export const tooMany = (provider: string): ZtrError => fail('throttled', `${provider} is getting too many requests: wait a few minutes and try again`);

/** Maps an HTTP status from a provider to the shared error codes. */
export function httpError(provider: string, status: number): ZtrError {
  if (status === 429) return tooMany(provider);
  if (status === 401 || status === 403) return wrongKey(provider);
  if (status === 402) return noCredit(provider);
  if (status >= 500) return fail('unavailable', `${provider} is not available right now: try again in a few minutes`);
  return fail('unavailable', `${provider} did not take the request (HTTP ${status}): try again in a few minutes`);
}

/**
 * The cost fields of an answer. Core books a priced call that reports no cost at its full price, so a check
 * that really cost nothing says so as a run whose total is 0.
 */
export const costOf = (costMicros: number): Pick<VerifyResult, 'costMicros' | 'cumulative' | 'providerRunId'> =>
  costMicros > 0 ? { costMicros } : { costMicros: 0, cumulative: true, providerRunId: `free:${randomUUID()}` };

export function domainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1).toLowerCase();
}

/** Sign-up pages; they must equal the `signupUrl`s in tool.json (a test checks). */
export const SIGNUP_URL = {
  millionverifier: 'https://app.millionverifier.com/signup',
  hunter: 'https://hunter.io/users/sign_up',
} as const;

/**
 * A paid check with no key is `needs_key` naming that provider and its sign-up page. The
 * built-in checks are never used in its place.
 */
export const missingKey = (providerId: keyof typeof SIGNUP_URL): ZtrError =>
  needsKeyError({ toolId: 'verification', providerId, signupUrl: SIGNUP_URL[providerId], reason: 'API key required' });
