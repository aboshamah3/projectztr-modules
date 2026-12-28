// The `builtin` provider (mode `code`: runs inside the tool, no network, no key of its own). The
// interview runs on the workspace's AI key through core (`offer.interview.next`), so the provider is
// healthy only once `ai.status` reports a configured key; until then core keeps the tool `needs_key`
// (manifest `requires: ["ai"]`). Nothing falls back to another service.
import type { ProviderImpl } from '@ztr/sdk';

export const PROVIDER_ID = 'builtin';

export function createProvider(): ProviderImpl {
  return {
    async check(ctx) {
      const status = ctx.ai ? await ctx.ai.status() : null;
      return status?.configured ? { ok: true } : { ok: false, message: 'AI key required: connect one with ai.configure' };
    },
    capabilities: {},
  };
}
