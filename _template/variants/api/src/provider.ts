// The `__PROVIDER_ID__` provider (mode `api`). Capability: __CAPABILITY__.
// Every request goes through `jsonApi`, which calls `ctx.fetch` (egress-checked against the
// manifest's `egress` hosts) and maps 401/403 → invalid_credentials, 429 → throttled (with
// retryAfterMs), 5xx / network / malformed JSON → unavailable. Report every billable call with
// `ctx.usage`. Replace API_BASE, the auth scheme and the check path with the vendor's, and keep
// tool.json `egress` and `signupUrl` in step.
import { ZtrError, jsonApi, type JsonApi, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';

export const PROVIDER_ID = '__PROVIDER_ID__';
export const API_BASE = 'https://api.example.com';

export function client(ctx: ProviderCtx): JsonApi {
  return jsonApi(ctx, { base: API_BASE, auth: { type: 'bearer' }, label: '__PROVIDER_NAME__' });
}

/** Example call: replace with the capability's real request. Reports its cost to the budget. */
export async function lookup(ctx: ProviderCtx, query: string): Promise<{ id: string; name: string }> {
  const body = await client(ctx).get<{ id?: unknown; name?: unknown }>('/v1/lookup', { query: { q: query } });
  if (typeof body?.id !== 'string' || typeof body.name !== 'string') {
    throw new ZtrError('unavailable', '__PROVIDER_NAME__ returned an unexpected response');
  }
  await ctx.usage({ costMicros: 0, units: 1, unit: 'lookup' });
  return { id: body.id, name: body.name };
}

export function createProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the __PROVIDER_NAME__ API key is not set' };
      try {
        await client(ctx).get('/v1/me');
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: {},
  };
}
