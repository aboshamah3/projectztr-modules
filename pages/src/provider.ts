// The `builtin` provider (mode `code`): templates are rendered by this tool's own HTML renderer
// (src/template.ts). No key, no egress, no network call.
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
