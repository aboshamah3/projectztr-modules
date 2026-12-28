// Sequencers tool (`sequencers`, connector, provides `sequence.run@1`). One tool, three providers:
// Instantly, Smartlead and lemlist. VoyCiv stays its own tool and the suggested sender;
// a workspace can connect several sequencers and pick one per launch (core routes `start` to the
// launch's provider by `ctx` provider id, see ./providers/*.ts).
//
// - Providers: ./providers/<id>.ts implement only the vendor calls (`VendorAdapter`); ./shared.ts
//   wraps each into `sequence.run@1` (idempotency per launch id, frozen copy as custom fields).
// - Job `sequencers.sync` (every 2 minutes per workspace): pulls each connected provider's events
//   and applies them through core's sequencing host actions (./shared.ts `runSync`).
// - Webhook `sequencers.smartlead` (Standard Webhooks signature, core's `svix` verifier): a signed
//   delivery only triggers an early sync of that provider; its body is never trusted as an event.
// - Stops (./stops.ts): core events that end outreach remove the person at the provider that runs
//   them (job `sequencers.stop`); a launch's pause/resume/cancel reaches its vendor campaign; an
//   erasure (`purgePerson`) removes the person upstream and forgets every store entry naming them.
import { z } from 'zod';
import { defineAction, defineTool, type ActionCtx, type ToolDef } from '@ztr/sdk';
import { createInstantlyAdapter } from './providers/instantly.js';
import { createLemlistAdapter } from './providers/lemlist.js';
import { createSmartleadAdapter } from './providers/smartlead.js';
import { sqlSyncStore } from './repo.js';
import { STOP_QUEUE, purgePersonFromSequencers, runStopJob, stopSubscribers } from './stops.js';
import { SEQUENCER_CAP, SYNC_QUEUE, createSequencerProvider, isZtr, runSync, type VendorAdapter } from './shared.js';

export * from './shared.js';
export { STOP_QUEUE, STOP_TOPICS, LAUNCH_TOPICS, StopJob, purgePersonFromSequencers, runStopJob, stopFor, stopSubscribers } from './stops.js';

export const TOOL_ID = 'sequencers';

export const ADAPTERS: Record<string, () => VendorAdapter> = {
  instantly: createInstantlyAdapter,
  smartlead: createSmartleadAdapter,
  lemlist: createLemlistAdapter,
};
export const PROVIDER_IDS = Object.keys(ADAPTERS);

/** Webhook slug → the provider whose events it announces. */
export const WEBHOOK_PROVIDERS: Record<string, string> = { 'sequencers.smartlead': 'smartlead' };

export const StatusInput = z.object({}).strict();
export const StatusOutput = z.object({
  providers: z.array(z.object({ id: z.string(), connected: z.boolean() })),
});

/** Which of the three sequencers are connected in this workspace. */
export const status = defineAction({
  id: 'sequencers.status',
  version: 1,
  title: 'Cold Email status',
  description: 'Lists Instantly, Smartlead and lemlist and whether each is connected for sending sequences here.',
  input: StatusInput,
  output: StatusOutput,
  effects: ['read'],
  permissions: ['modules:read'],
  idempotent: true,
  async handler(ctx) {
    const providers: { id: string; connected: boolean }[] = [];
    for (const id of PROVIDER_IDS) {
      try {
        await ctx.capability(SEQUENCER_CAP, { providerId: id });
        providers.push({ id, connected: true });
      } catch (err) {
        if (!isZtr(err)) throw err; // core's ZtrError is not this bundle's class
        providers.push({ id, connected: false });
      }
    }
    return { providers };
  },
});

/** A background job (see apps/core/src/tools/background.ts). */
export interface ToolJob {
  queue: string;
  everyMinutes?: number;
  singleton: boolean;
  /** Only removes or pauses at the vendor: core runs it while the tool is paused too. */
  restrictOnly?: boolean;
  handler(ctx: ActionCtx, payload: unknown): Promise<void>;
}

export const jobs: Record<string, ToolJob> = {
  [SYNC_QUEUE]: {
    queue: SYNC_QUEUE,
    everyMinutes: 2,
    singleton: true,
    async handler(ctx, payload) {
      await runSync(ctx, payload, { providerIds: PROVIDER_IDS, store: (c) => sqlSyncStore(c.tx) });
    },
  },
  [STOP_QUEUE]: {
    queue: STOP_QUEUE,
    singleton: false,
    restrictOnly: true,
    async handler(ctx, payload) {
      await runStopJob(ctx, payload);
    },
  },
};

export const subscribers = {
  ...stopSubscribers,
  'webhook.received': async (ctx: ActionCtx, ev: { type: string; payload: unknown }) => {
    const slug = (ev.payload as { slug?: unknown } | null)?.slug;
    const providerId = typeof slug === 'string' ? WEBHOOK_PROVIDERS[slug] : undefined;
    if (!providerId) return;
    await ctx.enqueue(SYNC_QUEUE, { providerId }, { singletonKey: `${SYNC_QUEUE}:${providerId}` });
  },
};

export function createTool(): ToolDef & { jobs: typeof jobs } {
  const adapters = Object.fromEntries(PROVIDER_IDS.map((id) => [id, ADAPTERS[id]!()]));
  const providers = Object.fromEntries(PROVIDER_IDS.map((id) => [id, createSequencerProvider(adapters[id]!)]));
  return {
    ...defineTool({
      actions: [status],
      providers,
      subscribers,
      async purgePerson(ctx, personId) {
        await purgePersonFromSequencers(ctx, personId, adapters);
      },
    }),
    jobs,
  };
}

export default createTool();
