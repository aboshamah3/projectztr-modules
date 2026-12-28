// What every sequencing provider of this tool needs (Instantly, Smartlead, lemlist), modelled on
// tools/voyciv/src/{provider,sync,stops}.ts. A provider module (./providers/<id>.ts) implements
// only the vendor calls (`VendorAdapter`); `createSequenceRun` wraps it into `sequence.run@1`:
//
// - Idempotency per launch id. Core passes the launch id as `start`'s idempotency key. The whole
//   result is kept in `ctx.store` (`launch:<key>`), so a retried start returns it without a call.
//   Campaign creation writes a token into `ctx.store` before the vendor call and hands the adapter a
//   marker (`ztr-idem:<token>`) to put into the campaign name; a create whose answer was lost is
//   recovered with `findCampaignByMarker`, or fails `outcome_unknown` (never a second campaign).
// - Frozen per-recipient copy as custom fields. Each recipient's reviewed subject and body per
//   email step travel as prospect fields `step<i>_subject` / `step<i>_body` (`launchSubjectField`,
//   `launchBodyField`); the vendor campaign's steps hold only references to those fields, so what is
//   sent is exactly what a person approved. Copy longer than the adapter's `limits` is rejected
//   (`content_too_long`), a missing step is rejected (`missing_content`); nothing is cut or templated.
// - A ledger per campaign (`ref:<campaign>:<externalRef>`, `email:<campaign>:<email>`): a retried add
//   never re-adds a person, and vendor events that name only an email resolve to core's enrolment id.
// - Vendor events → the same core paths VoyCiv uses (./host.ts in VoyCiv, `applyEvent` here):
//   sent → `sequence.dispatch_update` accepted; bounced → dispatch `bounced` (hard) and the rest
//   cancelled; unsubscribed → `sequence.cancel_delegated` with `unsubscribed` (core records the
//   withdrawal and suppresses the address); failed / stopped → dispatch `failed` and the rest
//   cancelled; replied → the step marked sent, then `sequence.record_reply`; opened / clicked →
//   recorded only. Reply text is untrusted data: passed on, never logged.
// - `runSync`: the background job that pulls each connected provider's `events` and applies them
//   once (`SyncStore`, SQL-backed in ./repo.ts).
import { randomUUID } from 'node:crypto';
import {
  ZtrError,
  launchBodyField,
  launchSubjectField,
  type ActionCtx,
  type JsonApi,
  type KeyValue,
  type ProviderCtx,
  type ProviderImpl,
  type SequenceEvent,
  type SequenceLaunchStartInput,
  type SequenceLaunchStartResult,
  type SequenceProspect,
  type SequenceRun,
  type SequenceSender,
  type SequenceStep,
  type StepKind,
} from '@ztr/sdk';
import { vendorAddProspects } from './providers/add-prospects.js';

export const SEQUENCER_CAP = 'sequence.run@1' as const;
export const IDEM_PREFIX = 'ztr-idem:';
/** Prospects per vendor add call unless the adapter says otherwise. */
export const DEFAULT_ADD_CHUNK = 100;

// ---- not implemented ------------------------------------------------------------------------

/** A provider call that is not written yet: `unavailable` with `reason: 'not_implemented'`. */
export class NotImplementedError extends ZtrError {
  constructor(providerId: string, what: string) {
    super('unavailable', `${providerId}: ${what} is not implemented yet`, { reason: 'not_implemented', providerId, what });
    this.name = 'NotImplementedError';
  }
}

export function notImplemented(providerId: string, what: string): never {
  throw new NotImplementedError(providerId, what);
}

/**
 * An error with a ZtrError's shape. Use this, not `instanceof ZtrError`, for errors from core
 * (`ctx.capability`, `ctx.run`): the packed tool bundles its own `@ztr/sdk`, so core's ZtrError is another class.
 */
export const isZtr = (e: unknown): e is { code: string; message: string } =>
  typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string';

export function isNotImplemented(err: unknown): boolean {
  return err instanceof ZtrError && (err.details as { reason?: unknown } | undefined)?.reason === 'not_implemented';
}

// ---- the vendor adapter ---------------------------------------------------------------------

export interface CampaignSpec {
  name: string;
  steps: SequenceStep[];
  senderIds: string[];
  dailyCap: number;
  window: { tz: string; days: number[]; start: string; end: string };
  /** Put this into the vendor campaign (name or description) so a lost create can be found again. */
  marker: string;
}

export interface RemoveOptions {
  /** The person is erased: delete them at the vendor, not only their sequence. */
  erase?: boolean;
}

/** `sequence.run@1` as this tool's own jobs call it: `removeProspect` also takes `RemoveOptions` (core never sends any). */
export type SequencerRun = SequenceRun & {
  removeProspect(ctx: ProviderCtx, campaignId: string, externalRef: string, o?: RemoveOptions): Promise<void>;
};

/** The vendor calls a provider module implements; `createSequenceRun` adds everything shared. */
export interface VendorAdapter {
  id: string;
  /** Plain vendor name for messages. */
  name: string;
  supportedSteps: readonly StepKind[];
  /** The longest subject / body one custom field holds at the vendor. Absent: core's limits. */
  limits?: { subjectMax: number; bodyMax: number };
  /** Most email steps one campaign can carry (custom fields per prospect / 2). Absent: no limit here. */
  maxSteps?: number;
  /** Prospects per add call (default 100). */
  addChunk?: number;
  check(ctx: ProviderCtx): Promise<{ ok: boolean; message?: string }>;
  senders(ctx: ProviderCtx): Promise<SequenceSender[]>;
  /** Creates the vendor campaign, paused, with steps that only reference the per-prospect fields. */
  createCampaign(ctx: ProviderCtx, spec: CampaignSpec): Promise<{ campaignId: string }>;
  /** Finds a campaign created with `marker` (recovery after a lost answer); null when none. */
  findCampaignByMarker?(ctx: ProviderCtx, marker: string): Promise<string | null>;
  /** Adds prospects (never more than `addChunk`); `fields` are the frozen copy. */
  addProspects(
    ctx: ProviderCtx,
    campaignId: string,
    people: SequenceProspect[],
  ): Promise<{ accepted: string[]; rejected: { externalRef: string; reason: string }[] }>;
  /**
   * Ends the person's sequence: no email is sent to them in this campaign any more. A vendor that forgets the replies
   * of a deleted lead only ends the lead, so that what the person writes later still arrives. With `erase` (the person
   * is erased here) the lead is deleted. Idempotent: a person already gone is not an error.
   */
  removeProspect(ctx: ProviderCtx, campaignId: string, ref: { externalRef: string; email?: string }, o?: RemoveOptions): Promise<void>;
  setState(ctx: ProviderCtx, campaignId: string, state: 'running' | 'paused'): Promise<void>;
  /** Vendor events after `cursor`, oldest first, already normalised (`normalizeEvent`). */
  events(ctx: ProviderCtx, o: { cursor: string | null; limit: number }): Promise<{ events: VendorEvent[]; cursor: string }>;
  stats(
    ctx: ProviderCtx,
    campaignId: string,
  ): Promise<{ sent: number; opened: number; clicked: number; replied: number; bounced: number; unsubscribed: number }>;
  /**
   * The adapter's own `ctx.store` keys that hold this person's data (exact keys), and key prefixes
   * whose entries all belong to the person. Deleted on an erasure (`purgePerson`) after the
   * shared ledger is read; `derived` names a key whose stored value (read first) gives one more
   * key to delete. Absent: the adapter keeps nothing per person.
   */
  personKeys?(
    campaignId: string,
    ref: { externalRef: string; email: string },
  ): { keys: string[]; prefixes?: string[]; derived?: { key: string; toKey: (value: unknown) => string | null }[] };
}

// ---- what a person reads when a vendor refuses ------------------------------------------------

export interface VendorWords {
  /** Plain vendor name. */
  name: string;
  /** The key was refused: what is wrong and what to do next. */
  rejected: string;
  /** The account's plan does not cover the call. */
  noPlan: string;
}

/**
 * A refused vendor call in everyday words that say what to do next, the same on the connection card, in its test and
 * in a launch. The code and the details (status, retry time) stay. An error of another kind stays as it is.
 */
export function plainError(w: VendorWords, err: ZtrError): ZtrError {
  const d = (err.details ?? {}) as { status?: unknown; reason?: unknown };
  const say = (message: string) => new ZtrError(err.code, message, err.details as object | undefined);
  if (err.code === 'invalid_credentials') return say(w.rejected);
  if (d.status === 402) return say(w.noPlan);
  if (err.code === 'throttled') return say(`${w.name} is busy: too many requests in a short time. Try again in a minute`);
  if (err.code === 'unavailable' && d.reason !== 'malformed_response') return say(`${w.name} does not answer right now. Try again in a few minutes`);
  return err;
}

/** `jsonApi` with those words. */
export function plainApi(api: JsonApi, w: VendorWords): JsonApi {
  const plain = async <T>(p: Promise<T>): Promise<T> => {
    try {
      return await p;
    } catch (err) {
      throw err instanceof ZtrError ? plainError(w, err) : err;
    }
  };
  return {
    get: (path, o) => plain(api.get(path, o)),
    delete: (path, o) => plain(api.delete(path, o)),
    post: (path, body, o) => plain(api.post(path, body, o)),
    put: (path, body, o) => plain(api.put(path, body, o)),
    patch: (path, body, o) => plain(api.patch(path, body, o)),
  };
}

// ---- ledger in ctx.store --------------------------------------------------------------------

export const storeKeys = {
  launch: (idem: string) => `launch:${idem}`,
  create: (idem: string) => `create:${idem}`,
  add: (campaignId: string, idem: string) => `add:${campaignId}:${idem}`,
  ref: (campaignId: string, externalRef: string) => `ref:${campaignId}:${externalRef}`,
  email: (campaignId: string, email: string) => `email:${campaignId}:${normEmail(email)}`,
  /** The provider (adapter id) that created the campaign: stops and pauses go only to it. */
  owner: (campaignId: string) => `owner:${campaignId}`,
  /** Core's enrolment id → where it runs (`EnrolmentEntry`), for stops from core events. */
  enrolment: (externalRef: string) => `enrolment:${externalRef}`,
  /** Core's person id → their enrolment ids here, for stops by person and for an erasure. */
  person: (personId: string) => `person:${personId}`,
  /** Core's launch id → the campaign it started (`LaunchEntry`), for the launch's pause/resume/cancel. */
  launchCampaign: (launchId: string) => `launchcampaign:${launchId}`,
} as const;

/** Where one enrolment runs (written by `start`, read by the stop job and `purgePerson`). */
export interface EnrolmentEntry {
  campaignId: string;
  providerId: string;
  personId: string;
}

/** The vendor campaign a launch started, and its provider. */
export interface LaunchEntry {
  campaignId: string;
  providerId: string;
}

interface CreateEntry {
  token: string;
  campaignId?: string;
}

async function read<T>(store: KeyValue, key: string): Promise<T | undefined> {
  const v = await store.get(key);
  return v === undefined || v === null ? undefined : (v as T);
}

export const normEmail = (e: string): string => e.trim().toLowerCase();

/** Core's enrolment id for a person a vendor event names only by email; null when unknown. */
export async function refForEmail(store: KeyValue, campaignId: string, email: string): Promise<string | null> {
  return (await read<string>(store, storeKeys.email(campaignId, email))) ?? null;
}

// ---- frozen copy ----------------------------------------------------------------------------

/**
 * The prospect fields of one recipient: the reviewed subject and body of every launch step, keyed
 * `step<i>_subject` / `step<i>_body`. Returns the rejection reason instead when a step's copy is
 * missing or longer than `limits`.
 */
export function frozenFields(
  recipient: SequenceLaunchStartInput['recipients'][number],
  steps: SequenceLaunchStartInput['steps'],
  limits?: { subjectMax: number; bodyMax: number },
): { fields: Record<string, string> } | { reason: 'missing_content' | 'content_too_long' } {
  const byPosition = new Map(recipient.messages.map((m) => [m.stepPosition, m]));
  const fields: Record<string, string> = {};
  for (const s of steps) {
    const m = byPosition.get(s.position);
    if (!m) return { reason: 'missing_content' };
    if (limits && (m.subject.length > limits.subjectMax || m.body.length > limits.bodyMax)) return { reason: 'content_too_long' };
    fields[launchSubjectField(s.index)] = m.subject;
    fields[launchBodyField(s.index)] = m.body;
  }
  return { fields };
}

// ---- SequenceRun around an adapter ----------------------------------------------------------

async function createOnce(a: VendorAdapter, ctx: ProviderCtx, spec: Omit<CampaignSpec, 'marker'>, idem: string): Promise<{ campaignId: string }> {
  const key = storeKeys.create(idem);
  const prior = await read<CreateEntry>(ctx.store, key);
  if (prior?.campaignId) return { campaignId: prior.campaignId };
  if (prior) {
    // A create was sent before and its answer never stored: find it, never make a second one.
    const found = a.findCampaignByMarker ? await a.findCampaignByMarker(ctx, `${IDEM_PREFIX}${prior.token}`) : null;
    if (found) {
      await ctx.store.set(key, { token: prior.token, campaignId: found } satisfies CreateEntry);
      await ctx.store.set(storeKeys.owner(found), a.id);
      return { campaignId: found };
    }
    if (!a.findCampaignByMarker) {
      throw new ZtrError('outcome_unknown', `an earlier ${a.name} campaign create for this launch has no answer; check ${a.name} before trying again`, {
        reason: 'create_outcome_unknown',
      });
    }
  }
  const token = prior?.token ?? randomUUID();
  await ctx.store.set(key, { token } satisfies CreateEntry);
  const { campaignId } = await a.createCampaign(ctx, { ...spec, marker: `${IDEM_PREFIX}${token}` });
  await ctx.store.set(key, { token, campaignId } satisfies CreateEntry);
  await ctx.store.set(storeKeys.owner(campaignId), a.id);
  return { campaignId };
}

async function addOnce(
  a: VendorAdapter,
  ctx: ProviderCtx,
  campaignId: string,
  people: SequenceProspect[],
  idem: string,
): Promise<{ accepted: string[]; rejected: { externalRef: string; reason: string }[] }> {
  const key = storeKeys.add(campaignId, idem);
  const prior = await read<{ accepted: string[]; rejected: { externalRef: string; reason: string }[] }>(ctx.store, key);
  if (prior) return { accepted: [...prior.accepted], rejected: [...prior.rejected] };
  const accepted: string[] = [];
  const rejected: { externalRef: string; reason: string }[] = [];
  const fresh: SequenceProspect[] = [];
  for (const p of people) {
    if (await read<string>(ctx.store, storeKeys.ref(campaignId, p.externalRef))) accepted.push(p.externalRef);
    else fresh.push(p);
  }
  const chunk = a.addChunk ?? DEFAULT_ADD_CHUNK;
  for (let at = 0; at < fresh.length; at += chunk) {
    const part = fresh.slice(at, at + chunk);
    const out = await vendorAddProspects(a, ctx, campaignId, part);
    const byRef = new Map(part.map((p) => [p.externalRef, p]));
    for (const ref of out.accepted) {
      const p = byRef.get(ref);
      if (!p) continue;
      await ctx.store.set(storeKeys.ref(campaignId, ref), normEmail(p.email));
      await ctx.store.set(storeKeys.email(campaignId, p.email), ref);
      accepted.push(ref);
    }
    rejected.push(...out.rejected);
  }
  await ctx.store.set(key, { accepted, rejected });
  return { accepted, rejected };
}

/** `start`: one approved launch, idempotent per launch id (see the file header). */
export async function startLaunch(
  a: VendorAdapter,
  ctx: ProviderCtx,
  i: SequenceLaunchStartInput,
  o: { idempotencyKey: string },
): Promise<SequenceLaunchStartResult> {
  const done = await read<SequenceLaunchStartResult>(ctx.store, storeKeys.launch(o.idempotencyKey));
  if (done) return structuredClone(done);
  if (i.steps.length === 0) throw new ZtrError('invalid_input', 'a launch needs at least one email step');
  if (a.maxSteps !== undefined && i.steps.length > a.maxSteps) {
    throw new ZtrError('invalid_input', `${a.name} can run at most ${a.maxSteps} email steps in one campaign`, { reason: 'too_many_steps' });
  }
  const steps = [...i.steps].sort((x, y) => x.index - y.index);
  const { campaignId } = await createOnce(
    a,
    ctx,
    {
      name: i.name,
      steps: steps.map((s) => ({ index: s.index, waitDays: s.waitDays, subjectField: launchSubjectField(s.index), bodyField: launchBodyField(s.index) })),
      senderIds: i.senderIds,
      dailyCap: i.dailyCap,
      window: i.window,
    },
    `launch:${o.idempotencyKey}`,
  );
  const rejected: { externalRef: string; reason: string }[] = [];
  const people: SequenceProspect[] = [];
  for (const r of i.recipients) {
    const f = frozenFields(r, steps, a.limits);
    if ('reason' in f) {
      rejected.push({ externalRef: r.externalRef, reason: f.reason });
      continue;
    }
    people.push({
      email: r.email,
      ...(r.firstName ? { firstName: r.firstName } : {}),
      ...(r.lastName ? { lastName: r.lastName } : {}),
      ...(r.company ? { company: r.company } : {}),
      fields: f.fields,
      externalRef: r.externalRef,
    });
  }
  const added = await addOnce(a, ctx, campaignId, people, `launch:${o.idempotencyKey}`);
  rejected.push(...added.rejected);
  // Where each accepted person runs: core's stops (by enrolment or person), the launch's
  // pause/resume/cancel and an erasure find the provider and campaign from here.
  const personOf = new Map(i.recipients.map((r) => [r.externalRef, r.personId]));
  for (const ref of added.accepted) {
    const personId = personOf.get(ref);
    if (!personId) continue;
    await ctx.store.set(storeKeys.enrolment(ref), { campaignId, providerId: a.id, personId } satisfies EnrolmentEntry);
    const list = (await read<string[]>(ctx.store, storeKeys.person(personId))) ?? [];
    if (!list.includes(ref)) await ctx.store.set(storeKeys.person(personId), [...list, ref]);
  }
  await ctx.store.set(storeKeys.launchCampaign(i.launchId), { campaignId, providerId: a.id } satisfies LaunchEntry);
  // Sending starts only here, inside core's approved start (the person's launch approval).
  if (added.accepted.length > 0) await a.setState(ctx, campaignId, 'running');
  const result: SequenceLaunchStartResult = { campaignId, accepted: added.accepted, rejected };
  await ctx.store.set(storeKeys.launch(o.idempotencyKey), result);
  return result;
}

/** The `reason` of the `not_found` a provider answers for a campaign another provider created. */
export const NOT_OWNER = 'not_owner';

/** False when another provider of this tool created the campaign (unknown owner: true). */
async function ownedBy(a: VendorAdapter, store: KeyValue, campaignId: string): Promise<boolean> {
  const owner = await read<string>(store, storeKeys.owner(campaignId));
  return owner === undefined || owner === a.id;
}

/** `sequence.run@1` for one vendor adapter. */
export function createSequenceRun(a: VendorAdapter): SequencerRun {
  return {
    supportedSteps: a.supportedSteps,
    ...(a.limits ? { limits: a.limits } : {}),
    start: (ctx, i, o) => startLaunch(a, ctx, i, o),
    senders: (ctx) => a.senders(ctx),
    async createCampaign(ctx, i, o) {
      return createOnce(a, ctx, i, o.idempotencyKey);
    },
    async addProspects(ctx, campaignId, people, o) {
      return addOnce(a, ctx, campaignId, people, o.idempotencyKey);
    },
    async removeProspect(ctx: ProviderCtx, campaignId: string, externalRef: string, o?: RemoveOptions) {
      // Core reaches every provider of this tool with a stop (it records the tool, not the
      // provider): only the provider that created the campaign acts. The others answer
      // `not_owner`, so core can tell "stopped" from "no provider owned the campaign".
      if (!(await ownedBy(a, ctx.store, campaignId))) {
        throw new ZtrError('not_found', `this campaign was created by another provider of the tool, not ${a.id}`, { reason: NOT_OWNER });
      }
      const email = await read<string>(ctx.store, storeKeys.ref(campaignId, externalRef));
      await a.removeProspect(ctx, campaignId, { externalRef, ...(email ? { email } : {}) }, ...(o?.erase ? [{ erase: true }] : []));
    },
    async setState(ctx, campaignId, state) {
      if (!(await ownedBy(a, ctx.store, campaignId))) return;
      await a.setState(ctx, campaignId, state);
    },
    async events(ctx, o) {
      const out = await a.events(ctx, o);
      const events: SequenceEvent[] = [];
      for (const v of out.events) {
        const e = await toSequenceEvent(ctx.store, v);
        if (e) events.push(e);
      }
      return { events, cursor: out.cursor };
    },
    stats: (ctx, campaignId) => a.stats(ctx, campaignId),
  };
}

/** The provider object (`check` + `sequence.run@1`) for one adapter. */
/**
 * The test call of every sequencer: list the account's sending mailboxes. A free read at all three
 * vendors, and the same list a launch picks its senders from, so it proves the key can do the
 * work a launch starts with. A key with no mailbox yet still passes (the person may connect one
 * next); the message says so.
 */
export function sequencerProbe(a: VendorAdapter): NonNullable<ProviderImpl['probe']> {
  return {
    cost: 'free',
    async run(ctx) {
      try {
        const senders = await a.senders(ctx);
        if (senders.length === 0) return { ok: true, message: `${a.name} answered, but no sending mailbox is connected there yet` };
        return { ok: true, message: `${senders.length} sending mailbox${senders.length === 1 ? '' : 'es'} found` };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
  };
}

export function createSequencerProvider(a: VendorAdapter): ProviderImpl {
  return { check: (ctx) => a.check(ctx), probe: sequencerProbe(a), capabilities: { [SEQUENCER_CAP]: createSequenceRun(a) } };
}

// ---- vendor events --------------------------------------------------------------------------

/** What a vendor reports, before it is tied to core's enrolment. */
export type VendorEventKind = 'sent' | 'opened' | 'clicked' | 'replied' | 'bounced' | 'unsubscribed' | 'failed' | 'stopped';

export interface VendorEvent {
  /** The vendor's event id (or a stable id built from its fields), unique per provider. */
  id: string;
  kind: VendorEventKind;
  at: string;
  campaignId: string;
  /** Core's enrolment id when the vendor echoes it (a custom field), else resolved from `email`. */
  externalRef?: string;
  email?: string;
  stepIndex?: number;
  message?: SequenceEvent['message'];
}

/**
 * A vendor event as core's `SequenceEvent`; null when the person is not one this tool added (the
 * event is dropped). A vendor stop (lead stopped or removed at the vendor) becomes `failed`, which
 * ends the person's remaining steps.
 */
export async function toSequenceEvent(store: KeyValue, v: VendorEvent): Promise<SequenceEvent | null> {
  const externalRef = v.externalRef ?? (v.email ? await refForEmail(store, v.campaignId, v.email) : null);
  if (!externalRef) return null;
  return {
    id: v.id,
    type: v.kind === 'stopped' ? 'failed' : v.kind,
    at: v.at,
    campaignId: v.campaignId,
    externalRef,
    ...(v.stepIndex !== undefined ? { stepIndex: v.stepIndex } : {}),
    ...(v.message ? { message: v.message } : {}),
  };
}

// ---- core host actions (the paths VoyCiv uses) ----------------------------------------------

export const NOT_EXEMPT_MESSAGE = 'core asked for an approval to record a sequencer outcome; background jobs never create approvals';

async function host<I>(ctx: ActionCtx, id: 'sequence.dispatch_update' | 'sequence.record_reply' | 'sequence.cancel_delegated', input: I): Promise<void> {
  try {
    await ctx.run<I, unknown>(id, input);
  } catch (err) {
    if (isZtr(err) && err.code === 'approval_required') {
      throw new ZtrError('forbidden', NOT_EXEMPT_MESSAGE, { reason: 'not_exempt', action: id });
    }
    throw err;
  }
}

export type ApplyOutcome = 'dispatched' | 'bounced' | 'unsubscribed' | 'failed' | 'replied' | 'recorded';

/** Applies one event through core's sequencing host actions. Never logs message text. */
export async function applyEvent(ctx: ActionCtx, e: SequenceEvent): Promise<ApplyOutcome> {
  const enrolmentId = e.externalRef;
  const base = { campaignId: e.campaignId, enrolmentId, at: e.at };
  const step = e.stepIndex;
  switch (e.type) {
    case 'sent':
      if (step === undefined) return 'recorded';
      await host(ctx, 'sequence.dispatch_update', {
        ...base,
        stepIndex: step,
        state: 'accepted',
        ...(e.message?.messageId ? { messageId: e.message.messageId } : {}),
      });
      return 'dispatched';
    case 'bounced':
      if (step !== undefined) await host(ctx, 'sequence.dispatch_update', { ...base, stepIndex: step, state: 'bounced', hard: true });
      await host(ctx, 'sequence.cancel_delegated', { enrolmentId, reason: 'bounced' });
      return 'bounced';
    case 'unsubscribed':
      await host(ctx, 'sequence.cancel_delegated', { enrolmentId, reason: 'unsubscribed', unsubscribed: true });
      return 'unsubscribed';
    case 'failed':
      if (step !== undefined) await host(ctx, 'sequence.dispatch_update', { ...base, stepIndex: step, state: 'failed', reason: 'provider_failed' });
      await host(ctx, 'sequence.cancel_delegated', { enrolmentId, reason: 'provider_failed' });
      return 'failed';
    case 'replied':
      if (step !== undefined) await host(ctx, 'sequence.dispatch_update', { ...base, stepIndex: step, state: 'accepted' });
      await host(ctx, 'sequence.record_reply', {
        ...base,
        ...(step !== undefined ? { stepIndex: step } : {}),
        message: e.message ?? {},
      });
      return 'replied';
    case 'opened':
    case 'clicked':
      return 'recorded';
  }
}

// ---- sync job -------------------------------------------------------------------------------

/** Where the sync keeps its cursor and which events it applied (SQL in ./repo.ts). */
export interface SyncStore {
  getCursor(providerId: string): Promise<string | null>;
  setCursor(providerId: string, cursor: string): Promise<void>;
  /** True the first time an event id is seen for the provider; false for a replay. */
  recordEvent(providerId: string, e: SequenceEvent): Promise<boolean>;
}

export const SYNC_QUEUE = 'sequencers.sync';
export const SYNC_PAGE = 500;
export const SYNC_MAX_PAGES = 50;
/** Same-timestamp order: a send before what follows from it. */
const TYPE_ORDER: Record<SequenceEvent['type'], number> = { sent: 0, opened: 1, clicked: 2, replied: 3, bounced: 4, unsubscribed: 5, failed: 6 };
/** The router builds the provider's context itself; this argument is ignored. */
const ROUTED = {} as ProviderCtx;

type JobCtx = ActionCtx & { transaction?<T>(fn: (ctx: ActionCtx) => Promise<T>): Promise<T> };

const inTransaction = <T>(ctx: ActionCtx, fn: (c: ActionCtx) => Promise<T>): Promise<T> => {
  const j = ctx as JobCtx;
  return j.transaction ? j.transaction(fn) : fn(ctx);
};

export interface SyncResult {
  /** `unmatched`: events kept without effect, because core knows no steps for them. */
  providers: { providerId: string; pages: number; applied: number; duplicates: number; unmatched?: number; skipped?: string }[];
}

/**
 * An event this old whose steps core does not know is not of a launch that core is still recording (the database ends
 * an approval that waits for 60 seconds).
 */
export const UNKNOWN_AFTER_MS = 15 * 60_000;

/** Core has no delegated step for the event: the answer to the launch was lost, or the enrolment is gone. */
const stepsUnknown = (err: unknown): boolean =>
  isZtr(err) && (err.code === 'not_found' || (err.code === 'forbidden' && (err as { details?: { reason?: unknown } | null }).details?.reason === 'not_campaign_owner'));

/** Errors that mean "this provider is not connected here": the provider is skipped, not failed. */
const NOT_CONNECTED: ReadonlySet<string> = new Set(['tool_inactive', 'not_found', 'needs_key', 'invalid_credentials']);

/**
 * Pulls every connected provider's events (or only `payload.providerId`) and applies each one once.
 * Each page runs in its own committed transaction: events recorded, applied and the cursor saved
 * together, so a crash replays the page and the event ids make the replay apply nothing twice.
 * A provider that fails does not hold up the others; its error (the first one) ends the run.
 */
export async function runSync(
  ctx: ActionCtx,
  payload: unknown,
  o: { providerIds: readonly string[]; store: (ctx: ActionCtx) => SyncStore; pageSize?: number; maxPages?: number },
): Promise<SyncResult> {
  const only = (payload as { providerId?: unknown } | null)?.providerId;
  const ids = typeof only === 'string' ? o.providerIds.filter((p) => p === only) : o.providerIds;
  const out: SyncResult = { providers: [] };
  const errors: unknown[] = [];
  for (const providerId of ids) {
    const row = { providerId, pages: 0, applied: 0, duplicates: 0 } as SyncResult['providers'][number];
    let run: SequenceRun;
    try {
      run = await ctx.capability(SEQUENCER_CAP, { providerId });
    } catch (err) {
      if (isZtr(err) && NOT_CONNECTED.has(err.code)) {
        out.providers.push({ ...row, skipped: err.code });
      } else errors.push(err);
      continue;
    }
    try {
      for (let page = 0; page < (o.maxPages ?? SYNC_MAX_PAGES); page++) {
        const fresh = await inTransaction(ctx, async (tx) => {
          const store = o.store(tx);
          const cursor = await store.getCursor(providerId);
          const res = await run.events(ROUTED, { cursor, limit: o.pageSize ?? SYNC_PAGE });
          const sorted = [...res.events].sort((x, y) => x.at.localeCompare(y.at) || TYPE_ORDER[x.type] - TYPE_ORDER[y.type]);
          let recorded = 0;
          for (const e of sorted) {
            if (!(await store.recordEvent(providerId, e))) {
              row.duplicates++;
              continue;
            }
            recorded++;
            try {
              await applyEvent(tx, e);
              row.applied++;
            } catch (err) {
              if (!stepsUnknown(err) || tx.now().getTime() - Date.parse(e.at) < UNKNOWN_AFTER_MS) throw err;
              row.unmatched = (row.unmatched ?? 0) + 1;
            }
          }
          await store.setCursor(providerId, res.cursor);
          return recorded;
        });
        row.pages++;
        // Nothing new: the feeds repeat their last minutes, so an empty page would never come.
        if (fresh === 0) break;
      }
    } catch (err) {
      errors.push(err);
    }
    out.providers.push(row);
  }
  if (errors.length > 0) throw errors[0];
  return out;
}
