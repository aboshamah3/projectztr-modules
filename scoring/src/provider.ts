// The `builtin` provider (mode `code`: runs inside the tool, no key, no egress).
// Capability: none yet (add it to tool.json `provides` and implement it here).
// Implement the capability under `capabilities` with the signature from @ztr/sdk
// (packages/sdk/src/capabilities.ts). A code provider makes no network call; if it must reach
// the network, it is an `api` provider: declare its hosts in tool.json `egress` and call
// them only through `ctx.fetch` (use `jsonApi` from @ztr/sdk), reporting cost with `ctx.usage`.
import type { ProviderImpl } from '@ztr/sdk';

export const PROVIDER_ID = 'builtin';

export function createProvider(): ProviderImpl {
  return {
    async check() {
      return { ok: true };
    },
    capabilities: {},
  };
}
