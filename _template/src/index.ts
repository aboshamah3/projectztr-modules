// __NAME__ tool (`__ID__`). Scaffolded by `node scripts/new-tool.mjs`; work through DONE.md,
// then delete the `.draft` marker so `pnpm tools:build` publishes it.
//
// Every action declared here is also declared in tool.json (`actions[]`, same id and effects).
// Provider implementations live in ./provider.ts and are keyed by the manifest's provider ids.
import { z } from 'zod';
import { defineAction, defineTool, type ToolDef } from '@ztr/sdk';
import { PROVIDER_ID, createProvider } from './provider.js';

export { PROVIDER_ID, createProvider } from './provider.js';

export const TOOL_ID = '__ID__';

export const PingInput = z.object({}).strict();
export const PingOutput = z.object({ module: z.string(), provider: z.string(), at: z.date() });

/** Example read action: replace it with the tool's real actions (and update tool.json). */
export const ping = defineAction({
  id: '__ACTION_PREFIX__.ping',
  version: 1,
  title: '__NAME__ status',
  description: 'Reports that the __NAME__ tool is loaded and which provider it ships with.',
  input: PingInput,
  output: PingOutput,
  effects: ['read'],
  permissions: ['modules:read'],
  idempotent: true,
  async handler(ctx) {
    return { module: TOOL_ID, provider: PROVIDER_ID, at: ctx.now() };
  },
});

export function createTool(): ToolDef {
  return defineTool({
    actions: [ping],
    providers: { [PROVIDER_ID]: createProvider() },
  });
}

export default createTool();
