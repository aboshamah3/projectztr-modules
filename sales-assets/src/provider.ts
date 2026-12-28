// The `builtin` provider (mode `code`: runs inside the tool, no key of its own, no egress).
// Capability: none (the tool is actions only). The draft step reads with the workspace's own AI
// key, so the provider declares `requires: ['ai']` in tool.json and its check passes only once
// `ai.status` reports a configured key; until then core keeps the tool `needs_key`.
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
