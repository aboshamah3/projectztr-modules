// VoyCiv tool (connector, provides `sequence.run@1`, one provider `voyciv`). Runs email
// sequences on the VoyCiv service and reports sends, replies and bounces back into the CRM.
//
// This file declares the whole surface of the tool: every action, background job and subscription.
// Each handler lives in its own file (actions/{preview,launch,add-people}, actions/senders,
// stops, sync, panels), so a change there never needs to edit this file or tool.json's
// actions.
import { defineTool, practiceProviders, type ActionCtx, type ToolDef } from '@ztr/sdk';
import { previewAction } from './actions/preview.js';
import { launchAction, pauseAction, resumeAction } from './actions/launch.js';
import { addPeopleAction } from './actions/add-people.js';
import { runSendersSync, sendersListAction, sendersSyncAction } from './actions/senders.js';
import { REMOVE_QUEUE, launchSubscribers, purgePersonUpstream, runRemoveJob, stopAction, stopSubscribers } from './stops.js';
import { SYNC_QUEUE, runSync } from './sync.js';
import { panelActions } from './panels.js';
import { PROVIDER_ID, createProvider, type ProviderOptions } from './provider.js';
import { repo } from './repo.js';

export { PROVIDER_ID, createProvider, createSequenceRun, checkProvider, mergeTag, MAX_STEPS, CUSTOM_FIELD_MAX } from './provider.js';
export { createClient, baseUrl, MESSAGES, MAX_RETRY_AFTER_MS } from './client.js';
export { UPSTREAM_HOST } from './upstream.js';
export { host, HOST_ACTIONS } from './host.js';
export { repo } from './repo.js';
export { onSentAfterStop, STOP_TOPICS, LAUNCH_TOPICS } from './stops.js';

/** A background job: a queue the tool's job runner consumes, optionally on a schedule. */
export interface ToolJob {
  queue: string;
  /** Run every N minutes per workspace (absent: only when enqueued). */
  everyMinutes?: number;
  /** At most one runner at a time per workspace (lease). */
  singleton: boolean;
  /** Only removes or pauses upstream: core runs it while the tool is paused too. */
  restrictOnly?: boolean;
  handler(ctx: ActionCtx, payload: unknown): Promise<void>;
}

/**
 * Background jobs. Core has no tool job runner yet (no schedule, no consumer for tool
 * queues): this list is the declaration it will read. Jobs call core's host actions directly
 * (./host.ts), which describes their approval exemption.
 */
export const jobs: Record<string, ToolJob> = {
  [SYNC_QUEUE]: { queue: SYNC_QUEUE, everyMinutes: 2, singleton: true, handler: runSync },
  [REMOVE_QUEUE]: { queue: REMOVE_QUEUE, singleton: false, restrictOnly: true, handler: runRemoveJob },
  'voyciv.senders.sync': { queue: 'voyciv.senders.sync', everyMinutes: 60, singleton: true, handler: runSendersSync },
};

export const actions = [
  previewAction,
  launchAction,
  addPeopleAction,
  pauseAction,
  resumeAction,
  sendersSyncAction,
  sendersListAction,
  stopAction,
  ...panelActions,
];

export function createVoycivTool(o: ProviderOptions = {}): ToolDef & { jobs: typeof jobs } {
  return {
    ...defineTool({
      actions,
      subscribers: { ...stopSubscribers, ...launchSubscribers },
      providers: practiceProviders('voyciv', { [PROVIDER_ID]: createProvider(o) }),
      async exportPerson(ctx, personId) {
        return repo.exportPerson(ctx.tx, personId);
      },
      // Removes the person upstream first (jobs carrying the upstream ids, enqueued in the erasure's
      // transaction; core's delegated steps cancelled; their address dropped from the provider
      // store), then deletes the tool's rows. Returns the deleted row count for the receipt.
      async purgePerson(ctx, personId) {
        await purgePersonUpstream(ctx, personId);
        return (await repo.purgePerson(ctx.tx, personId)) as unknown as void;
      },
    }),
    jobs,
  };
}

export default createVoycivTool();
