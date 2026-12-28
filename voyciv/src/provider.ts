// `sequence.run@1` on the VoyCiv API:
//
// - No idempotency upstream: a client-generated token is stored in `ctx.store` before a campaign is
//   created and written into the campaign `description` (`ztr-idem:<token>`), so a retried create
//   returns the first campaign, even when the first answer was lost.
// - Prospects are merged by email upstream. The provider keeps a ledger per campaign and
//   externalRef (`ctx.store`), so a retry with a different batch key never re-adds a person.
// - No events feed: `sent` / `replied` come from the messages list; `bounced`, `unsubscribed` and
//   `failed` are derived by diffing each campaign's prospect statuses. No `opened` / `clicked`.
// - Step content: core renders every step per person (fields `step<i>_subject` / `step<i>_body`).
//   They travel in prospect custom fields (2 per step, so at most 10 steps), and the campaign and
//   its follow-ups hold only merge tags for them; `deactivateIfMissingPlaceholder` stays on so a
//   wrong tag stops a prospect instead of sending a broken email. Follow-ups thread under the
//   first subject (`useOriginalSubject`), so only step 0's subject is used.
// - Launches (`start`): the frozen, human-approved copy of every recipient travels the same
//   way (pass-through template; see README.md), with each follow-up's own subject in its own
//   field too, so what VoyCiv sends is exactly what was reviewed. Copy longer than a field is never
//   cut: core flags it at review (`limits`) and `addProspects` rejects it (`content_too_long`).
// - A `start` whose answer was lost is repeated under the same key. It then first takes out whoever VoyCiv
//   has and this call does not name, adds nobody twice, and never adds somebody `removeProspect` took out.
//   `details.handedOver` on its errors says whether VoyCiv may have anybody.
// - A `start` can outlive the approval that called it, and its launch can be cancelled meanwhile. A pause therefore
//   leaves a note (`halted`) that `start` reads around turning the campaign on, and while a `start` is doing that
//   (`busy`) a pause fails, so that it is asked for again. One of the two always sees the other.
import { createHash, randomUUID } from 'node:crypto';
import {
  ZtrError,
  launchBodyField,
  launchSubjectField,
  type KeyValue,
  type ProviderCtx,
  type ProviderImpl,
  type SequenceEvent,
  type SequenceLaunchStartInput,
  type SequenceLaunchStartResult,
  type SequenceProspect,
  type SequenceRun,
  type SequenceSender,
} from '@ztr/sdk';
import { MESSAGES, createClient, type ClientOptions, type VoycivClient } from './client.js';

export const PROVIDER_ID = 'voyciv';

/** Prospect custom fields available upstream (`custom1` .. `custom20`). */
export const CUSTOM_FIELDS = 20;
/** Characters a custom field holds upstream. */
export const CUSTOM_FIELD_MAX = 2_000;
/** Two custom fields per step. */
export const MAX_STEPS = CUSTOM_FIELDS / 2;
/** Bulk add chunk size (a conservative choice). */
export const ADD_CHUNK = 100;
/** Page size for list reads (1000 is the most). */
const LIST_LIMIT = 1_000;
const IDEM_PREFIX = 'ztr-idem:';

/**
 * Merge tag for a prospect custom field in campaign and follow-up bodies. This single constant is
 * the place to correct it.
 */
export const mergeTag = (customIndex: number): string => `{Custom${customIndex}}`;
/** Custom field holding step `index`'s subject (1-based field numbers). */
export const subjectCustom = (index: number): number => 2 * index + 1;
/** Custom field holding step `index`'s body. */
export const bodyCustom = (index: number): number => 2 * index + 2;

const DAY_KEYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** Upstream `sendingStatus` values that end a prospect's sequence, by the event they become. */
export const STATUS_EVENTS: Record<string, SequenceEvent['type']> = {
  BounceHard: 'bounced',
  BounceSoft: 'bounced',
  Unsub: 'unsubscribed',
  Invalid: 'failed',
  MailboxInexistent: 'failed',
  MissingPlaceholder: 'failed',
  EmptySubject: 'failed',
  EmptyBody: 'failed',
  Blacklisted: 'failed',
};

// ---- upstream shapes (only the fields used) ---------------------------------------------------

interface Page<T> {
  items?: T[];
  pagination?: { currentPage?: number; pageSize?: number; totalItems?: number; nextCursor?: number | string | null };
}
interface UpSender {
  senderId: number;
  email: string;
  dailyLimit?: number;
  warmup?: boolean;
  paused?: boolean;
  disconnected?: boolean;
}
interface UpCampaign {
  campaignId: number;
  status?: string;
  description?: string | null;
  sentCount?: number;
  openCount?: number;
  clickCount?: number;
  replyCount?: number;
  bounceCount?: number;
}
interface UpMessage {
  messageId: string;
  createdAt: string;
  type: string;
  campaignId?: number | null;
  followupId?: number | null;
  fromEmail?: string | null;
  toEmail?: string | null;
  subject?: string | null;
  body?: string | null;
}
interface UpCampaignProspect {
  enrollmentId: number;
  prospectId: number;
  email: string;
  sendingStatus?: string | null;
}

// ---- ledger in ctx.store --------------------------------------------------------------------

interface CreateEntry {
  token: string;
  campaignId?: string;
}
interface RefEntry {
  prospectId: string;
  email: string;
}
/** The people of an add call that is under way or was cut: externalRef to `addressHash`. */
type Pending = Record<string, string>;
interface StatusSnapshot {
  gen: number;
  statuses: Record<string, string>;
}
interface Cursor {
  sent: string | null;
  reply: string | null;
  gen: number;
}

/**
 * Names the campaign of a core launch where its VoyCiv id is not known (`removeProspect`, `setState`): the
 * provider looks it up. When there is none, there is nobody to take out and nothing to pause.
 */
export const launchRef = (launchId: string): string => `launch:${launchId}`;

export const storeKeys = {
  create: (idem: string) => `create:${idem}`,
  add: (campaignId: string, idem: string) => `add:${campaignId}:${idem}`,
  ref: (campaignId: string, externalRef: string) => `ref:${campaignId}:${externalRef}`,
  email: (campaignId: string, email: string) => `email:${campaignId}:${email}`,
  followups: (campaignId: string) => `followups:${campaignId}`,
  campaigns: 'campaigns',
  /** Set for a campaign made by `start`: every step carries its own subject field. */
  ownSubjects: (campaignId: string) => `own-subjects:${campaignId}`,
  status: (campaignId: string) => `status:${campaignId}`,
  statusPending: (campaignId: string) => `status-pending:${campaignId}`,
  /** True once `start` was about to add people under this key, false before; missing: never started. */
  handing: (idem: string) => `handing:${idem}`,
  pending: (campaignId: string) => `pending:${campaignId}`,
  /** Set when `removeProspect` is asked for somebody: nothing adds them again. */
  out: (externalRef: string) => `out:${externalRef}`,
  /** Core's mark of a person handed over (apps/core/src/sequence/handover.ts); the launch's `stopped` key says that some have `stoppedAt`. */
  mark: (personId: string, launchId: string) => `handover:${personId}:${launchId}`,
  stopped: (launchId: string) => `stopped:${launchId}`,
  /** Set by a pause, before anything else, under the name it was given (VoyCiv id or `launchRef`); a new `start` or a resume clears it. */
  halted: (campaign: string) => `halted:${campaign}`,
  /** While `start` does what a pause could miss (reopens marks, turns the campaign on), under both names: since when (ms). */
  busy: (campaign: string) => `busy:${campaign}`,
} as const;

async function read<T>(store: KeyValue, key: string): Promise<T | undefined> {
  const v = await store.get(key);
  return v === undefined || v === null ? undefined : (v as T);
}

const normEmail = (e: string) => e.trim().toLowerCase();
/** What `Pending` keeps instead of an address, so that an erased address is in no store entry. */
const addressHash = (campaignId: string, email: string) => createHash('sha256').update(`${campaignId}\0${normEmail(email)}`).digest('hex');

/** `invalid_input` and the like: VoyCiv answered that it did not do it. */
const REFUSED: ReadonlySet<string> = new Set(['invalid_input', 'invalid_credentials', 'needs_key', 'forbidden', 'quota_exhausted', 'not_found', 'conflict', 'throttled']);
const TIMED_OUT = 408;

/** True when VoyCiv certainly did not do what the failed call asked for. */
function refused(err: unknown): boolean {
  const e = err as { code?: unknown; details?: { status?: unknown } | null } | null | undefined;
  return REFUSED.has(String(e?.code)) && e?.details?.status !== TIMED_OUT;
}

/** The same error with `details.handedOver` (core: `nobodyTaken`). */
function withHandedOver(err: unknown, handedOver: boolean): Error {
  const e = err instanceof Error ? err : new Error(MESSAGES.unavailable);
  const { details } = e as { details?: unknown };
  return Object.assign(e, { details: { ...(details !== null && typeof details === 'object' ? details : {}), handedOver } });
}

/** Whether VoyCiv may have somebody of the launch under `key`, as `start` finds out. */
interface Handing {
  key: string;
  maybe: boolean;
}

/** Longer than a call to VoyCiv with all its repeats: a `busy` this old was left by a process that died. */
const BUSY_MAX_MS = 15 * 60_000;

/** `details.reason` when VoyCiv will not pause a campaign that never started: nobody in it is written to. */
export const NEVER_STARTED = 'never_started';

/** Why `start` leaves out somebody who was in the campaign before. */
const TAKEN_OUT = 'taken_out_before';

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}
function decodeCursor(s: string | null): Cursor {
  if (s === null || s === '') return { sent: null, reply: null, gen: 0 };
  try {
    const c = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as Partial<Cursor>;
    const t = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
    return { sent: t(c.sent), reply: t(c.reply), gen: Number.isInteger(c.gen) && (c.gen as number) >= 0 ? (c.gen as number) : 0 };
  } catch {
    throw new ZtrError('invalid_input', 'the VoyCiv event cursor is not valid');
  }
}

/** `"HH:MM"` → minutes after midnight (0..1439). */
function minutes(hhmm: string, what: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  const v = m ? Number(m[1]) * 60 + Number(m[2]) : Number.NaN;
  if (!(v >= 0 && v <= 1_439)) throw new ZtrError('invalid_input', `the sending window ${what} must be HH:MM`);
  return v;
}

function senderState(s: UpSender): SequenceSender['state'] {
  if (s.disconnected) return 'disconnected';
  if (s.paused) return 'paused';
  if (s.warmup && (s.dailyLimit ?? 0) === 0) return 'warming';
  return 'ok';
}

/** Reads every page of an id-cursor list (`startingAfter`) until an empty page or cursor 0. */
async function pageAll<T>(api: VoycivClient, path: string, query: Record<string, string | number> = {}): Promise<T[]> {
  const out: T[] = [];
  let after: number | string | undefined;
  for (let guard = 0; guard < 10_000; guard++) {
    const page = await api.get<Page<T>>(path, { ...query, limit: LIST_LIMIT, ...(after !== undefined ? { startingAfter: after } : {}) });
    const items = page?.items ?? [];
    out.push(...items);
    const next = page?.pagination?.nextCursor;
    if (items.length === 0 || next === undefined || next === null || next === 0 || next === '0' || next === after) break;
    after = next;
  }
  return out;
}

export interface ProviderOptions extends ClientOptions {}

/** The real (HTTP) `sequence.run@1` implementation. */
export function createSequenceRun(o: ProviderOptions = {}): SequenceRun {
  const api = (ctx: ProviderCtx) => createClient(ctx, o);

  async function listSenders(ctx: ProviderCtx): Promise<SequenceSender[]> {
    const items = await pageAll<UpSender>(api(ctx), '/api/v2/senders');
    return items.map((s) => ({ id: String(s.senderId), address: s.email, state: senderState(s), dailyLimit: s.dailyLimit ?? 0 }));
  }

  async function findCampaignByToken(client: VoycivClient, token: string): Promise<string | null> {
    const want = `${IDEM_PREFIX}${token}`;
    for (let page = 1; page <= 1_000; page++) {
      const r = await client.get<Page<UpCampaign>>('/api/v2/campaigns', { page, limit: LIST_LIMIT });
      const items = r?.items ?? [];
      const hit = items.find((c) => c.description === want);
      if (hit) return String(hit.campaignId);
      const total = r?.pagination?.totalItems;
      if (items.length < LIST_LIMIT || (typeof total === 'number' && page * LIST_LIMIT >= total)) break;
    }
    return null;
  }

  /** The VoyCiv id of a campaign named by its id or by `launchRef`; null when VoyCiv has no campaign of that launch. */
  async function campaignIdOf(ctx: ProviderCtx, id: string): Promise<string | null> {
    if (!id.startsWith(launchRef(''))) return id;
    const key = storeKeys.create(id);
    const entry = await read<CreateEntry>(ctx.store, key);
    if (!entry) return null;
    if (entry.campaignId) return entry.campaignId;
    const found = await findCampaignByToken(api(ctx), entry.token);
    if (found) await ctx.store.set(key, { ...entry, campaignId: found });
    return found;
  }

  const campaignPeople = (client: VoycivClient, campaignId: string) =>
    pageAll<UpCampaignProspect>(client, `/api/v2/campaigns/${campaignId}/prospects`);

  async function deleteProspect(client: VoycivClient, campaignId: string, prospectId: string): Promise<void> {
    try {
      await client.delete(`/api/v2/campaigns/${campaignId}/prospects/${prospectId}`);
    } catch (err) {
      if (err instanceof ZtrError && err.code === 'not_found') return; // already removed
      throw err;
    }
  }

  const isRunning = async (client: VoycivClient, campaignId: string) =>
    String((await client.get<UpCampaign>(`/api/v2/campaigns/${campaignId}`))?.status ?? '').toLowerCase() === 'running';

  async function remember(store: KeyValue, campaignId: string, externalRef: string, ref: RefEntry): Promise<void> {
    await store.set(storeKeys.ref(campaignId, externalRef), ref);
    await store.set(storeKeys.email(campaignId, ref.email), externalRef);
  }

  /**
   * A repeated `start`, before it adds or starts anything: takes everybody out of the campaign who is not in `people`
   * or was taken out before. A running campaign is paused first and stays paused when a removal fails. Whoever stays
   * gets the store entries that a cut answer left out. Returns those of `people` who must not be added again.
   */
  async function takeOthersOut(ctx: ProviderCtx, client: VoycivClient, campaignId: string, people: SequenceProspect[], hand: Handing): Promise<Set<string>> {
    const rows = await campaignPeople(client, campaignId);
    if (rows.length > 0) hand.maybe = true;
    const gone = new Set<string>();
    for (const p of people) if (await read<boolean>(ctx.store, storeKeys.out(p.externalRef))) gone.add(p.externalRef);
    const stay = people.filter((p) => !gone.has(p.externalRef));
    const addresses = new Set(stay.map((p) => normEmail(p.email)));
    const others = rows.filter((r) => !addresses.has(normEmail(r.email)));
    if ((others.length > 0 || stay.length === 0) && (await isRunning(client, campaignId))) await client.post(`/api/v2/campaigns/${campaignId}/pause`);
    for (const r of others) await deleteProspect(client, campaignId, String(r.prospectId));

    const there = new Map(rows.map((r) => [normEmail(r.email), String(r.prospectId)]));
    for (const p of stay) {
      const email = normEmail(p.email);
      const prospectId = there.get(email);
      const known = await read<RefEntry>(ctx.store, storeKeys.ref(campaignId, p.externalRef));
      if (known && !prospectId) gone.add(p.externalRef); // taken out at VoyCiv itself
      if (!known && prospectId) await remember(ctx.store, campaignId, p.externalRef, { prospectId, email });
    }
    // Everybody a cut call may have added has an entry now, or is out.
    await ctx.store.delete(storeKeys.pending(campaignId));
    return gone;
  }

  /** Runs `f` while every pause of a campaign with one of these names is told to come again. */
  async function whileBusy<T>(store: KeyValue, names: string[], f: () => Promise<T>): Promise<T> {
    for (const n of names) await store.set(storeKeys.busy(n), Date.now());
    try {
      return await f();
    } finally {
      for (const n of names) await store.delete(storeKeys.busy(n)).catch(() => {});
    }
  }

  /**
   * Core's marks of these people lose `stoppedAt`: from here on VoyCiv may write to them again. Whoever was taken out
   * stays stopped. This comes first in a `start`, because a cancel only reaches a launch with open marks.
   */
  async function reopenMarks(store: KeyValue, names: string[], i: SequenceLaunchStartInput): Promise<void> {
    if (!(await read<boolean>(store, storeKeys.stopped(i.launchId)))) return;
    await whileBusy(store, names, async () => {
      for (const { personId, externalRef } of i.recipients) {
        const key = storeKeys.mark(personId, i.launchId);
        const mark = await read<{ stoppedAt?: string }>(store, key);
        if (mark?.stoppedAt === undefined || (await read<boolean>(store, storeKeys.out(externalRef)))) continue;
        const { stoppedAt: _stopped, ...open } = mark;
        await store.set(key, open);
      }
    });
  }

  /** The last step of `start`, unless a pause came since it began. */
  async function turnOn(ctx: ProviderCtx, client: VoycivClient, launch: string, campaignId: string): Promise<void> {
    const halted = async () =>
      (await read<boolean>(ctx.store, storeKeys.halted(launch))) === true || (await read<boolean>(ctx.store, storeKeys.halted(campaignId))) === true;
    const stopped = () => new ZtrError('conflict', MESSAGES.halted, { reason: 'paused_meanwhile' });
    await whileBusy(ctx.store, [launch, campaignId], async () => {
      if (await halted()) throw stopped();
      const failed = await switchTo(client, campaignId, 'running').then(() => null, (err: unknown) => ({ err }));
      if (await halted()) {
        // Whoever asked for the pause asks again (`busy`); this only makes it sooner.
        await switchTo(client, campaignId, 'paused').catch(() => {});
        throw stopped();
      }
      if (failed) throw failed.err;
    });
  }

  async function switchTo(client: VoycivClient, campaignId: string, state: 'running' | 'paused'): Promise<void> {
    const status = String((await client.get<UpCampaign>(`/api/v2/campaigns/${campaignId}`))?.status ?? '').toLowerCase();
    if (status === state) return;
    try {
      await client.post(`/api/v2/campaigns/${campaignId}/${state === 'running' ? 'start' : 'pause'}`);
    } catch (err) {
      if (state === 'paused' && status === 'draft' && refused(err)) throw new ZtrError('conflict', MESSAGES.neverStarted, { reason: NEVER_STARTED });
      throw err;
    }
  }

  async function rememberCampaign(store: KeyValue, campaignId: string): Promise<void> {
    const list = (await read<string[]>(store, storeKeys.campaigns)) ?? [];
    if (!list.includes(campaignId)) await store.set(storeKeys.campaigns, [...list, campaignId]);
  }

  /** Creates (or finds) the upstream campaign; `ownSubjects`: each follow-up gets its own subject field (launches). */
  async function createCampaign(
    ctx: ProviderCtx,
    i: Parameters<SequenceRun['createCampaign']>[1],
    opts: { idempotencyKey: string },
    ownSubjects: boolean,
  ): Promise<{ campaignId: string }> {
    if (i.steps.length < 1) throw new ZtrError('invalid_input', 'a VoyCiv sequence needs at least one email step');
    if (i.steps.length > MAX_STEPS) throw new ZtrError('invalid_input', `VoyCiv sequences hold at most ${MAX_STEPS} email steps`);
    if (i.senderIds.length < 1) throw new ZtrError('invalid_input', 'choose at least one sending account');
    if (!(Number.isInteger(i.dailyCap) && i.dailyCap >= 1 && i.dailyCap <= 10_000)) {
      throw new ZtrError('invalid_input', 'the daily cap must be between 1 and 10000');
    }
    const after = minutes(i.window.start, 'start');
    const before = minutes(i.window.end, 'end');
    const client = api(ctx);
    const key = storeKeys.create(opts.idempotencyKey);
    const stored = await read<CreateEntry>(ctx.store, key);
    const entry: CreateEntry = stored ?? { token: randomUUID() };
    if (!stored) await ctx.store.set(key, entry);
    // With an id only follow-ups that are still missing are created below.
    let campaignId = entry.campaignId ?? null;
    // A token was stored but no id: the first create may have succeeded with its answer lost.
    if (stored && !campaignId) campaignId = await findCampaignByToken(client, entry.token);

    const steps = [...i.steps].sort((a, b) => a.index - b.index);
    if (!campaignId) {
      const all = await listSenders(ctx);
      const byId = new Map(all.map((s) => [s.id, s.address]));
      const missing = i.senderIds.filter((id) => !byId.has(id));
      if (missing.length) throw new ZtrError('invalid_input', `unknown VoyCiv sending account: ${missing.join(', ')}`);
      const days = new Set(i.window.days.map((d) => (d === 7 ? 0 : d)));
      const schedule: Record<string, boolean | number> = {};
      DAY_KEYS.forEach((name, d) => {
        schedule[`send${name}`] = days.has(d);
        if (days.has(d)) {
          schedule[`send${name}After`] = after;
          schedule[`send${name}Before`] = before;
        }
      });
      const created = await client.post<UpCampaign>('/api/v2/campaigns', {
        name: i.name.slice(0, 256),
        description: `${IDEM_PREFIX}${entry.token}`,
        fromEmails: i.senderIds.map((id) => byId.get(id)).join(','),
        subject: mergeTag(subjectCustom(0)),
        body: mergeTag(bodyCustom(0)),
        dailyLimit: i.dailyCap,
        dailyLimitPer: 'Campaign',
        scheduleSending: true,
        scheduleTimeZone: i.window.tz,
        ...schedule,
        sendUnsubscribeListHeader: true,
        deactivateIfMissingPlaceholder: true,
      });
      if (!created || typeof created.campaignId !== 'number') throw new ZtrError('unavailable', MESSAGES.unreadable);
      campaignId = String(created.campaignId);
    }
    if (entry.campaignId !== campaignId) await ctx.store.set(key, { ...entry, campaignId });

    // Follow-ups (steps 2 onward) on the default sequence; already created ones are skipped.
    const followupsKey = storeKeys.followups(campaignId);
    const followups = (await read<number[]>(ctx.store, followupsKey)) ?? [];
    if (followups.length < steps.length - 1) {
      const seqs = await client.get<Page<{ sequenceId: number }>>(`/api/v2/campaigns/${campaignId}/sequences`);
      const sequenceId = seqs?.items?.[0]?.sequenceId;
      if (typeof sequenceId !== 'number') throw new ZtrError('unavailable', MESSAGES.unreadable);
      for (let k = followups.length + 1; k < steps.length; k++) {
        const step = steps[k]!;
        let f: { followupId: number };
        try {
          f = await client.post<{ followupId: number }>(`/api/v2/sequences/${sequenceId}/followups`, {
            body: mergeTag(bodyCustom(k)),
            // A launch's follow-ups carry their own reviewed subject; the old path threads under step 0's.
            ...(ownSubjects ? { subject: mergeTag(subjectCustom(k)) } : {}),
            waitMin: Math.max(1, Math.min(1_000, step.waitDays)),
            waitUnits: 'Days',
            useOriginalSubject: !ownSubjects,
            sendInSameThread: true,
            replyInThread: false,
          });
          if (!f || typeof f.followupId !== 'number') throw new ZtrError('unavailable', MESSAGES.unreadable);
        } catch (err) {
          // VoyCiv may have this step now, and a second one would be a second email. Nobody is in the campaign yet,
          // so the next attempt makes a new one and this one stays an empty draft.
          if (!refused(err) && !(await read<boolean>(ctx.store, storeKeys.handing(opts.idempotencyKey)))) await ctx.store.delete(key);
          throw err;
        }
        followups.push(f.followupId);
        await ctx.store.set(followupsKey, followups);
      }
    }
    if (ownSubjects) await ctx.store.set(storeKeys.ownSubjects(campaignId), true);
    await rememberCampaign(ctx.store, campaignId);
    return { campaignId };
  }

  async function startLaunch(ctx: ProviderCtx, i: SequenceLaunchStartInput, launch: string, hand: Handing): Promise<SequenceLaunchStartResult> {
    if (i.steps.length < 1) throw new ZtrError('invalid_input', 'a VoyCiv sequence needs at least one email step');
    const steps = [...i.steps].sort((a, b) => a.index - b.index);
    const rejected: SequenceLaunchStartResult['rejected'] = [];
    let people: SequenceProspect[] = [];
    for (const r of i.recipients) {
      const byPosition = new Map(r.messages.map((m) => [m.stepPosition, m]));
      const fields: Record<string, string> = {};
      const missing = steps.some((s) => {
        const m = byPosition.get(s.position);
        if (!m) return true;
        fields[launchSubjectField(s.index)] = m.subject;
        fields[launchBodyField(s.index)] = m.body;
        return false;
      });
      if (missing) {
        rejected.push({ externalRef: r.externalRef, reason: 'missing_content' });
        continue;
      }
      people.push({
        email: r.email,
        ...(r.firstName ? { firstName: r.firstName } : {}),
        ...(r.lastName ? { lastName: r.lastName } : {}),
        ...(r.company ? { company: r.company } : {}),
        fields,
        externalRef: r.externalRef,
      });
    }

    const client = api(ctx);
    const existing = await campaignIdOf(ctx, launch);
    if (existing) {
      const gone = await takeOthersOut(ctx, client, existing, people, hand);
      rejected.push(...[...gone].map((externalRef) => ({ externalRef, reason: TAKEN_OUT })));
      people = people.filter((p) => !gone.has(p.externalRef));
      if (people.length === 0) return { campaignId: existing, accepted: [], rejected };
    } else if (i.recipients.length === 0) {
      return { campaignId: '', accepted: [], rejected };
    }

    const { campaignId } = await createCampaign(
      ctx,
      {
        name: i.name,
        steps: steps.map((s) => ({ index: s.index, waitDays: s.waitDays, subjectField: launchSubjectField(s.index), bodyField: launchBodyField(s.index) })),
        senderIds: i.senderIds,
        dailyCap: i.dailyCap,
        window: i.window,
      },
      { idempotencyKey: launch },
      true,
    );
    const added = await addPeople(ctx, client, campaignId, people, hand);
    rejected.push(...added.rejected);
    if (added.accepted.length > 0) await turnOn(ctx, client, launch, campaignId);
    return { campaignId, accepted: added.accepted, rejected };
  }

  /** Adds people in chunks; whoever has a store entry is in the campaign already. `hand` is the launch they belong to. */
  async function addPeople(
    ctx: ProviderCtx,
    client: VoycivClient,
    campaignId: string,
    people: SequenceProspect[],
    hand: Handing | null,
  ): Promise<{ accepted: string[]; rejected: { externalRef: string; reason: string }[] }> {
    const steps = await read<number[]>(ctx.store, storeKeys.followups(campaignId));
    const stepCount = (steps?.length ?? 0) + 1;
    const ownSubjects = (await read<boolean>(ctx.store, storeKeys.ownSubjects(campaignId))) === true;

    const accepted: string[] = [];
    const rejected: { externalRef: string; reason: string }[] = [];
    const toSend: { p: SequenceProspect; row: Record<string, string> }[] = [];
    for (const p of people) {
      // Already added to this campaign (any batch key): never add again.
      if (await read<RefEntry>(ctx.store, storeKeys.ref(campaignId, p.externalRef))) {
        accepted.push(p.externalRef);
        continue;
      }
      const row: Record<string, string> = { email: normEmail(p.email) };
      if (p.firstName) row.firstName = p.firstName.slice(0, 512);
      if (p.lastName) row.lastName = p.lastName.slice(0, 512);
      if (p.company) row.company = p.company.slice(0, 512);
      let reason: string | null = null;
      for (let k = 0; k < stepCount; k++) {
        const subject = p.fields[`step${k}_subject`];
        const body = p.fields[`step${k}_body`];
        const withSubject = k === 0 || ownSubjects;
        if (body === undefined || body === '' || (withSubject && (subject === undefined || subject === ''))) reason = 'missing_content';
        else if (body.length > CUSTOM_FIELD_MAX || (withSubject && (subject?.length ?? 0) > CUSTOM_FIELD_MAX)) reason = 'content_too_long';
        if (reason) break;
        if (withSubject) row[`custom${subjectCustom(k)}`] = subject!;
        row[`custom${bodyCustom(k)}`] = body!;
      }
      if (reason) rejected.push({ externalRef: p.externalRef, reason });
      else toSend.push({ p, row });
    }

    const pendingKey = storeKeys.pending(campaignId);
    const pending = (await read<Pending>(ctx.store, pendingKey)) ?? {};
    for (let at = 0; at < toSend.length; at += ADD_CHUNK) {
      const chunk: typeof toSend = [];
      for (const c of toSend.slice(at, at + ADD_CHUNK)) {
        // Read as late as possible: an opt-out may come while a large launch is being handed over.
        if (await read<boolean>(ctx.store, storeKeys.out(c.p.externalRef))) rejected.push({ externalRef: c.p.externalRef, reason: TAKEN_OUT });
        else chunk.push(c);
      }
      if (chunk.length === 0) continue;
      for (const { p, row } of chunk) pending[p.externalRef] = addressHash(campaignId, row.email!);
      await ctx.store.set(pendingKey, pending);
      const first = hand !== null && !hand.maybe;
      if (first) {
        await ctx.store.set(hand.key, true);
        hand.maybe = true;
      }
      let r: { prospectIdByEmail?: Record<string, number> };
      try {
        r = await client.post<{ prospectIdByEmail?: Record<string, number> }>('/api/v2/prospects/bulk', { prospects: chunk.map((c) => c.row) }, { campaignId });
      } catch (err) {
        if (first && refused(err)) {
          // When this cannot be written, "somebody may have been taken" stays, which is the safe side.
          await ctx.store.set(hand.key, false).then(() => void (hand.maybe = false), () => {});
        }
        throw err;
      }
      const map = new Map(Object.entries(r?.prospectIdByEmail ?? {}).map(([e, id]) => [normEmail(e), id]));
      for (const { p, row } of chunk) {
        const id = map.get(row.email!);
        if (id === undefined) {
          rejected.push({ externalRef: p.externalRef, reason: 'not accepted by upstream' });
          continue;
        }
        await remember(ctx.store, campaignId, p.externalRef, { prospectId: String(id), email: row.email! });
        accepted.push(p.externalRef);
      }
      for (const { p } of chunk) delete pending[p.externalRef];
    }
    if (toSend.length > 0) await (Object.keys(pending).length > 0 ? ctx.store.set(pendingKey, pending) : ctx.store.delete(pendingKey));
    return { accepted, rejected };
  }

  const run: SequenceRun = {
    supportedSteps: ['email', 'wait'],
    limits: { subjectMax: CUSTOM_FIELD_MAX, bodyMax: CUSTOM_FIELD_MAX },
    senders: listSenders,

    async createCampaign(ctx, i, opts) {
      return createCampaign(ctx, i, opts, false);
    },

    async start(ctx, i, opts) {
      const launch = launchRef(opts.idempotencyKey);
      const hand: Handing = { key: storeKeys.handing(launch), maybe: true }; // until the store says otherwise
      try {
        const handed = await read<boolean>(ctx.store, hand.key);
        const known = (await read<CreateEntry>(ctx.store, storeKeys.create(launch)))?.campaignId;
        // Without the key, a campaign that is there was started before the key existed.
        hand.maybe = handed ?? known !== undefined;
        // This start was approved after any earlier pause.
        const names = known ? [launch, known] : [launch];
        for (const n of names) await ctx.store.delete(storeKeys.halted(n));
        await reopenMarks(ctx.store, names, i);
        if (handed === undefined && !hand.maybe) await ctx.store.set(hand.key, false);
        return await startLaunch(ctx, i, launch, hand);
      } catch (err) {
        throw withHandedOver(err, hand.maybe);
      }
    },

    async addProspects(ctx, campaignId, people, opts) {
      const addKey = storeKeys.add(campaignId, opts.idempotencyKey);
      const prior = await read<{ accepted: string[]; rejected: { externalRef: string; reason: string }[] }>(ctx.store, addKey);
      if (prior) return prior;
      const result = await addPeople(ctx, api(ctx), campaignId, people, null);
      await ctx.store.set(addKey, result);
      return result;
    },

    async removeProspect(ctx, campaign, externalRef) {
      await ctx.store.set(storeKeys.out(externalRef), true);
      const campaignId = await campaignIdOf(ctx, campaign);
      if (!campaignId) return;
      const client = api(ctx);
      let prospectId = (await read<RefEntry>(ctx.store, storeKeys.ref(campaignId, externalRef)))?.prospectId;
      if (!prospectId) {
        // The answer to the call that added them never came: VoyCiv may have them, under an id nobody noted.
        const hash = (await read<Pending>(ctx.store, storeKeys.pending(campaignId)))?.[externalRef];
        if (!hash) return; // Never added (or added by no one we know): nothing to remove.
        const row = (await campaignPeople(client, campaignId)).find((r) => addressHash(campaignId, r.email) === hash);
        if (!row) return;
        prospectId = String(row.prospectId);
      }
      await deleteProspect(client, campaignId, prospectId);
    },

    async setState(ctx, campaign, state) {
      // Noted before the campaign is looked up: a `start` may be about to make it.
      if (state === 'paused') await ctx.store.set(storeKeys.halted(campaign), true);
      else await ctx.store.delete(storeKeys.halted(campaign));
      const since = state === 'paused' ? await read<number>(ctx.store, storeKeys.busy(campaign)) : undefined;
      const campaignId = await campaignIdOf(ctx, campaign);
      const failed = campaignId === null ? null : await switchTo(api(ctx), campaignId, state).then(() => null, (err: unknown) => ({ err }));
      // That `start` may not have seen the note, and VoyCiv may do its call after this one.
      if (since !== undefined && Date.now() - since < BUSY_MAX_MS) throw new ZtrError('unavailable', MESSAGES.busy, { reason: 'busy' });
      if (failed) throw failed.err;
    },

    async events(ctx, o) {
      const client = api(ctx);
      const cur = decodeCursor(o.cursor);
      const limit = Math.max(1, Math.min(LIST_LIMIT, o.limit));
      const events: SequenceEvent[] = [];

      const refByEmail = async (campaignId: string, email: string | null | undefined) =>
        email ? read<string>(ctx.store, storeKeys.email(campaignId, normEmail(email))) : undefined;
      const stepOf = async (campaignId: string, followupId: number | null | undefined): Promise<number | undefined> => {
        if (followupId === null || followupId === undefined) return 0;
        const ids = (await read<number[]>(ctx.store, storeKeys.followups(campaignId))) ?? [];
        const k = ids.indexOf(followupId);
        return k >= 0 ? k + 1 : undefined;
      };

      const readMessages = async (type: 'Sent' | 'Reply', after: string | null) => {
        const r = await client.get<Page<UpMessage>>('/api/v2/messages', { type, limit, ...(after ? { startingAfter: after } : {}) });
        return r?.items ?? [];
      };
      const [sent, replies] = [await readMessages('Sent', cur.sent), await readMessages('Reply', cur.reply)];
      const merged = [...sent, ...replies].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(0, limit);
      let sentAt = cur.sent;
      let replyAt = cur.reply;
      for (const m of merged) {
        if (m.type === 'Sent') sentAt = m.createdAt;
        else replyAt = m.createdAt;
        if (m.campaignId === null || m.campaignId === undefined) continue;
        const campaignId = String(m.campaignId);
        const prospectEmail = m.type === 'Sent' ? m.toEmail : m.fromEmail;
        const externalRef = await refByEmail(campaignId, prospectEmail);
        if (!externalRef) continue; // not a prospect this workspace handed off
        if (m.type === 'Sent') {
          const stepIndex = await stepOf(campaignId, m.followupId);
          events.push({ id: `sent:${m.messageId}`, type: 'sent', at: m.createdAt, campaignId, externalRef, ...(stepIndex !== undefined ? { stepIndex } : {}) });
          continue;
        }
        let body = m.body ?? '';
        if (body.length >= 500) {
          const full = await fullReplyBody(ctx, client, campaignId, externalRef, m.messageId).catch((err: unknown) => {
            // The person was deleted in VoyCiv: the part that came counts.
            if (err instanceof ZtrError && err.code === 'not_found') return null;
            throw err;
          });
          body = full ?? body;
        }
        const looksHtml = /<[a-z][\s\S]*>/i.test(body);
        events.push({
          id: `reply:${m.messageId}`,
          type: 'replied',
          at: m.createdAt,
          campaignId,
          externalRef,
          // A reply names no step reliably (followupId is usually null): core threads it by enrolment.
          message: { ...(m.subject ? { subject: m.subject } : {}), ...(looksHtml ? { html: body } : { text: body }), messageId: m.messageId },
        });
      }

      let gen = cur.gen;
      const caughtUp = sent.length < limit && replies.length < limit;
      if (caughtUp) {
        // Status diff per known campaign. The snapshot computed now becomes the baseline only once
        // the caller comes back with the cursor returned here, so a lost page is derived again.
        const campaigns = (await read<string[]>(ctx.store, storeKeys.campaigns)) ?? [];
        const nextGen = cur.gen + 1;
        const at = new Date().toISOString();
        for (const campaignId of campaigns) {
          const pending = await read<StatusSnapshot>(ctx.store, storeKeys.statusPending(campaignId));
          let base = (await read<StatusSnapshot>(ctx.store, storeKeys.status(campaignId)))?.statuses ?? {};
          if (pending && pending.gen === cur.gen) {
            await ctx.store.set(storeKeys.status(campaignId), pending);
            base = pending.statuses;
          }
          let rows: UpCampaignProspect[];
          try {
            rows = await pageAll<UpCampaignProspect>(client, `/api/v2/campaigns/${campaignId}/prospects`);
          } catch (err) {
            // A campaign deleted in VoyCiv must not hold up the replies and bounces of the others.
            if (err instanceof ZtrError && err.code === 'not_found') continue;
            throw err;
          }
          const now: Record<string, string> = {};
          for (const r of rows) {
            const status = r.sendingStatus ?? '';
            now[String(r.enrollmentId)] = status;
            const type = STATUS_EVENTS[status];
            if (!type || base[String(r.enrollmentId)] === status) continue;
            const externalRef = await refByEmail(campaignId, r.email);
            if (!externalRef) continue;
            events.push({ id: `status:${r.enrollmentId}:${status}`, type, at, campaignId, externalRef });
          }
          await ctx.store.set(storeKeys.statusPending(campaignId), { gen: nextGen, statuses: now } satisfies StatusSnapshot);
        }
        gen = nextGen;
      }
      return { events, cursor: encodeCursor({ sent: sentAt, reply: replyAt, gen }) };
    },

    async stats(ctx, campaignId) {
      const client = api(ctx);
      const c = await client.get<UpCampaign>(`/api/v2/campaigns/${campaignId}`);
      const s = await client.get<{ unspamSeries?: { count?: number[] } }>(`/api/v2/campaigns/${campaignId}/stats`);
      const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
      const unsub = (s?.unspamSeries?.count ?? []).reduce((a, b) => a + n(b), 0);
      return {
        sent: n(c?.sentCount),
        opened: n(c?.openCount),
        clicked: n(c?.clickCount),
        replied: n(c?.replyCount),
        bounced: n(c?.bounceCount),
        unsubscribed: unsub,
      };
    },
  };
  return run;
}

/** The full reply body from the prospect's thread (the list cuts bodies at 500 characters). */
async function fullReplyBody(
  ctx: ProviderCtx,
  client: VoycivClient,
  campaignId: string,
  externalRef: string,
  messageId: string,
): Promise<string | null> {
  const ref = await read<RefEntry>(ctx.store, storeKeys.ref(campaignId, externalRef));
  if (!ref) return null;
  const r = await client.get<Page<UpMessage>>(`/api/v2/prospects/${ref.prospectId}/messages`);
  const hit = (r?.items ?? []).find((m) => m.messageId === messageId);
  return typeof hit?.body === 'string' ? hit.body : null;
}

/** `check`: the key works against the senders list. Never returns upstream text. */
export async function checkProvider(ctx: ProviderCtx, o: ProviderOptions = {}): Promise<{ ok: boolean; message?: string }> {
  if (!(await ctx.secret())) return { ok: false, message: MESSAGES.missingKey };
  try {
    await createClient(ctx, o).get('/api/v2/senders', { limit: 1 });
    return { ok: true };
  } catch (err) {
    if (err instanceof ZtrError) {
      if (err.code === 'invalid_credentials') return { ok: false, message: MESSAGES.rejected };
      return { ok: false, message: err.message };
    }
    return { ok: false, message: MESSAGES.unavailable };
  }
}

export function createProvider(o: ProviderOptions & { sequenceRun?: SequenceRun; check?: ProviderImpl['check'] } = {}): ProviderImpl {
  const sequenceRun = o.sequenceRun ?? createSequenceRun(o);
  return {
    check: o.check ?? ((ctx) => checkProvider(ctx, o)),
    capabilities: { 'sequence.run@1': sequenceRun },
  };
}
