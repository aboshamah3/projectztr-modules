// Core-to-vendor stops for the sequencers tool, modelled on tools/voyciv/src/stops.ts.
//
// - Stops: an event that ends outreach to a person (`permission.withdrawn`, `suppression.added`,
//   `deal.won`, `person.merged`, `enrollment.exited`) enqueues one `sequencers.stop` job per affected
//   enrolment. Not `enrollment.completed`: the last email is out, nothing is left to stop, and a vendor
//   that forgets a removed person would lose the reply or bounce that comes after it. Subscribers run
//   inside the outbox relay, so they
//   never call a vendor; the job removes the person at the provider that runs their campaign
//   (`removeProspect`, idempotent) and cancels their remaining delegated steps in core
//   (`sequence.cancel_delegated`). Replies, bookings and payments also reach the provider through
//   core's own `outreach.stopped` path (apps/core/src/campaigns/stop-subscriber.ts).
// - Launches: `campaign_launch.paused|cancelled` pause the vendor campaign, `resumed` starts it again.
//   Only launches this tool sends for (`toolIds` holds `sequencers`). `campaign.paused|resumed` (the
//   whole campaign in core) do the same to each of its running launches. Sending is started again only
//   when both the launch and its campaign are running in core at that moment.
// - Erasure: `purgePersonFromSequencers` removes the person at the vendor (best effort; it is gone
//   from core either way) and deletes every `ctx.store` entry that names them.
//
// Where an enrolment runs is written by `start` (./shared.ts `storeKeys.enrolment|person|launchCampaign`);
// jobs and subscribers read it from core's tool store (`public.tool_kv`, this tool's rows only).
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { restrictOnly, type ActionCtx, type EventHandler, type ProviderCtx } from '@ztr/sdk';
import { SEQUENCER_CAP, isZtr, storeKeys, type EnrolmentEntry, type LaunchEntry, type SequencerRun, type VendorAdapter } from './shared.js';

export const STOP_QUEUE = 'sequencers.stop';
const TOOL = 'sequencers';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The router builds the provider's context itself; this argument is ignored. */
const ROUTED = {} as ProviderCtx;

export const STOP_TOPICS = ['permission.withdrawn', 'suppression.added', 'deal.won', 'person.merged', 'enrollment.exited'] as const;
export const LAUNCH_TOPICS = ['campaign_launch.paused', 'campaign_launch.resumed', 'campaign_launch.cancelled', 'campaign.paused', 'campaign.resumed'] as const;

type Tx = ActionCtx['tx'];
type Payload = Record<string, unknown>;

// ---- the tool store, read from jobs and subscribers ------------------------------------------

/** The tool's rows of core's store, as jobs and subscribers see them (no `ctx.store` there). */
export interface ToolKv {
  get(key: string): Promise<unknown>;
  /** Deletes these exact keys and every key starting with one of `prefixes`. */
  delete(keys: string[], prefixes?: string[]): Promise<void>;
}

type Exec = { execute: (q: unknown) => Promise<{ rows?: { value: unknown }[] }> };

/** `public.tool_kv`, this tool's rows (row-level security keeps them to the workspace). */
export function sqlToolKv(tx: Tx): ToolKv {
  const exec = (q: unknown) => (tx as unknown as Exec).execute(q);
  return {
    async get(key) {
      const r = await exec(sql`select value from public.tool_kv where tool_id = ${TOOL} and key = ${key} limit 1`);
      return r.rows?.[0]?.value ?? undefined;
    },
    async delete(keys, prefixes = []) {
      for (const k of keys) await exec(sql`delete from public.tool_kv where tool_id = ${TOOL} and key = ${k}`);
      for (const p of prefixes) {
        const like = `${p.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        await exec(sql`delete from public.tool_kv where tool_id = ${TOOL} and key like ${like}`);
      }
    },
  };
}

let kvOf: (ctx: ActionCtx) => ToolKv = (ctx) => sqlToolKv(ctx.tx);

/** Tests replace the SQL store with an in-memory one; returns the restore function. */
export function useToolKvForTests(f: (ctx: ActionCtx) => ToolKv): () => void {
  const prev = kvOf;
  kvOf = f;
  return () => {
    kvOf = prev;
  };
}

async function kvGet<T>(ctx: ActionCtx, key: string): Promise<T | undefined> {
  const v = await kvOf(ctx).get(key);
  return v === undefined || v === null ? undefined : (v as T);
}

// ---- core's launches ------------------------------------------------------------------------

export interface LaunchReads {
  /** The launches of a core campaign that are running, whichever tool sends them. */
  runningLaunches(campaignId: string): Promise<string[]>;
  /** False when the launch is not running, or its campaign is paused. */
  maySend(launchId: string): Promise<boolean>;
}

type Rows<T> = { execute: (q: unknown) => Promise<{ rows?: T[] }> };

export function sqlLaunchReads(tx: Tx): LaunchReads {
  const exec = <T>(q: unknown) => (tx as unknown as Rows<T>).execute(q);
  return {
    async runningLaunches(campaignId) {
      const r = await exec<{ id: string }>(sql`select id::text as id from public.campaign_launch where campaign_id = ${campaignId}::uuid and status = 'running'`);
      return (r.rows ?? []).map((x) => x.id);
    },
    async maySend(launchId) {
      const r = await exec<{ ok: boolean }>(sql`
        select l.status = 'running' and c.status <> 'paused' as ok
          from public.campaign_launch l join public.campaign c on c.id = l.campaign_id where l.id = ${launchId}::uuid limit 1`);
      return r.rows?.[0]?.ok === true;
    },
  };
}

let launchesOf: (ctx: ActionCtx) => LaunchReads = (ctx) => sqlLaunchReads(ctx.tx);

/** Tests replace the SQL reads; returns the restore function. */
export function useLaunchReadsForTests(f: (ctx: ActionCtx) => LaunchReads): () => void {
  const prev = launchesOf;
  launchesOf = f;
  return () => {
    launchesOf = prev;
  };
}

// ---- subscribers ----------------------------------------------------------------------------

const payloadOf = (e: { payload: unknown }): Payload => (e.payload !== null && typeof e.payload === 'object' ? (e.payload as Payload) : {});
const str = (p: Payload, ...keys: string[]): string | null => {
  for (const k of keys) if (typeof p[k] === 'string') return p[k] as string;
  return null;
};
const strs = (p: Payload, key: string): string[] => (Array.isArray(p[key]) ? (p[key] as unknown[]).filter((x): x is string => typeof x === 'string') : []);

export const StopJob = z.discriminatedUnion('op', [
  z.object({ op: z.literal('remove'), enrolmentId: z.uuid(), reason: z.string().max(200) }),
  z.object({ op: z.literal('state'), launchId: z.uuid(), state: z.enum(['paused', 'running']) }),
]);
export type StopJob = z.infer<typeof StopJob>;

/** Enqueues a removal for each enrolment of these people / these enrolments that runs here. */
export async function stopFor(ctx: ActionCtx, reason: string, t: { personIds?: (string | null)[]; enrolmentIds?: (string | null)[] }): Promise<number> {
  const found = new Set<string>();
  for (const personId of t.personIds ?? []) {
    if (!personId || !UUID.test(personId)) continue;
    for (const ref of (await kvGet<string[]>(ctx, storeKeys.person(personId))) ?? []) found.add(ref);
  }
  for (const id of t.enrolmentIds ?? []) {
    if (id && UUID.test(id) && (await kvGet<EnrolmentEntry>(ctx, storeKeys.enrolment(id)))) found.add(id);
  }
  for (const enrolmentId of found) {
    await ctx.enqueue(STOP_QUEUE, { op: 'remove', enrolmentId, reason, workspaceId: ctx.workspaceId }, { singletonKey: `${STOP_QUEUE}:${enrolmentId}` });
  }
  return found.size;
}

const byPerson =
  (topic: string): EventHandler =>
  async (ctx, e) => {
    const p = payloadOf(e);
    await stopFor(ctx, topic, { personIds: [str(p, 'personId'), ...strs(p, 'personIds')], enrolmentIds: [str(p, 'enrollmentId', 'enrolmentId')] });
  };

const byEnrolment =
  (topic: string): EventHandler =>
  async (ctx, e) => {
    await stopFor(ctx, topic, { enrolmentIds: [str(payloadOf(e), 'enrollmentId', 'enrolmentId')] });
  };

const onPersonMerged: EventHandler = async (ctx, e) => {
  const p = payloadOf(e);
  const ended = Array.isArray(p.endedEnrollments)
    ? p.endedEnrollments.map((x) => (x && typeof x === 'object' && typeof (x as Payload).id === 'string' ? ((x as Payload).id as string) : null))
    : [];
  await stopFor(ctx, 'person.merged', { personIds: [str(p, 'fromId')], enrolmentIds: ended });
};

async function setLaunch(ctx: ActionCtx, launchId: string, state: 'paused' | 'running'): Promise<void> {
  if (!(await kvGet<LaunchEntry>(ctx, storeKeys.launchCampaign(launchId)))) return; // another tool sends it
  await ctx.enqueue(STOP_QUEUE, { op: 'state', launchId, state, workspaceId: ctx.workspaceId }, { singletonKey: `${STOP_QUEUE}:launch:${launchId}:${state}` });
}

const onLaunch =
  (state: 'paused' | 'running'): EventHandler =>
  async (ctx, e) => {
    const p = payloadOf(e);
    const launchId = str(p, 'launchId');
    if (!launchId || !UUID.test(launchId) || !strs(p, 'toolIds').includes(TOOL)) return;
    await setLaunch(ctx, launchId, state);
  };

/** Core's campaign was paused or resumed: so are its launches that are running. */
const onCampaign =
  (state: 'paused' | 'running'): EventHandler =>
  async (ctx, e) => {
    const campaignId = str(payloadOf(e), 'campaignId');
    if (!campaignId || !UUID.test(campaignId)) return;
    for (const launchId of await launchesOf(ctx).runningLaunches(campaignId)) await setLaunch(ctx, launchId, state);
  };

/** Every stop and pause only restricts sending, so core runs it while the tool is paused too. */
export const stopSubscribers: Record<(typeof STOP_TOPICS)[number] | (typeof LAUNCH_TOPICS)[number], EventHandler> = {
  'permission.withdrawn': restrictOnly(byPerson('permission.withdrawn')),
  'suppression.added': restrictOnly(byPerson('suppression.added')),
  'deal.won': restrictOnly(byPerson('deal.won')),
  'person.merged': restrictOnly(onPersonMerged),
  'enrollment.exited': restrictOnly(byEnrolment('enrollment.exited')),
  'campaign_launch.paused': restrictOnly(onLaunch('paused')),
  'campaign_launch.cancelled': restrictOnly(onLaunch('paused')),
  'campaign_launch.resumed': onLaunch('running'),
  'campaign.paused': restrictOnly(onCampaign('paused')),
  'campaign.resumed': onCampaign('running'),
};

// ---- the job --------------------------------------------------------------------------------

const routed = async (ctx: ActionCtx, providerId: string): Promise<SequencerRun> => ctx.capability(SEQUENCER_CAP, { providerId: `${TOOL}/${providerId}` });

/** Runs one stop: removal at the vendor plus core's cancel, or a launch's pause / resume. Throws to retry. */
export async function runStopJob(ctx: ActionCtx, payload: unknown): Promise<void> {
  const parsed = StopJob.safeParse(payload);
  if (!parsed.success) return;
  const job = parsed.data;
  if (job.op === 'state') {
    const l = await kvGet<LaunchEntry>(ctx, storeKeys.launchCampaign(job.launchId));
    if (!l) return;
    if (job.state === 'running' && !(await launchesOf(ctx).maySend(job.launchId))) return;
    await (await routed(ctx, l.providerId)).setState(ROUTED, l.campaignId, job.state);
    return;
  }
  const e = await kvGet<EnrolmentEntry>(ctx, storeKeys.enrolment(job.enrolmentId));
  if (!e) return;
  await (await routed(ctx, e.providerId)).removeProspect(ROUTED, e.campaignId, job.enrolmentId);
  try {
    await ctx.run('sequence.cancel_delegated', { enrolmentId: job.enrolmentId, reason: job.reason });
  } catch (err) {
    // Already ended in core (or the enrolment is gone): the vendor removal is what mattered.
    if (!isZtr(err)) throw err;
  }
}

// ---- erasure --------------------------------------------------------------------------------

/**
 * Removes an erased person at every provider that runs one of their enrolments (best effort: a
 * provider that is not connected or fails is skipped, the person is erased here either way) and
 * deletes every store entry that names them: the shared ledger and each adapter's own keys.
 */
export async function purgePersonFromSequencers(ctx: ActionCtx, personId: string, adapters: Record<string, VendorAdapter>): Promise<number> {
  const refs = (await kvGet<string[]>(ctx, storeKeys.person(personId))) ?? [];
  let n = 0;
  for (const ref of refs) {
    const e = await kvGet<EnrolmentEntry>(ctx, storeKeys.enrolment(ref));
    if (!e) continue;
    const email = await kvGet<string>(ctx, storeKeys.ref(e.campaignId, ref));
    // The adapter's own keys, read before the removal (which forgets the vendor's lead id).
    const own = email ? adapters[e.providerId]?.personKeys?.(e.campaignId, { externalRef: ref, email }) : undefined;
    const keys = [storeKeys.enrolment(ref), storeKeys.ref(e.campaignId, ref), ...(email ? [storeKeys.email(e.campaignId, email)] : []), ...(own?.keys ?? [])];
    for (const d of own?.derived ?? []) {
      const k = d.toKey(await kvGet<unknown>(ctx, d.key));
      if (k) keys.push(k);
    }
    try {
      await (await routed(ctx, e.providerId)).removeProspect(ROUTED, e.campaignId, ref, { erase: true });
    } catch (err) {
      if (!isZtr(err)) throw err;
    }
    await kvOf(ctx).delete(keys, own?.prefixes ?? []);
    n++;
  }
  await kvOf(ctx).delete([storeKeys.person(personId)]);
  return n;
}
