// The `lemlist` sequencing provider (lemlist API, https://api.lemlist.com/api). Only the vendor calls
// live here; idempotency per launch id, the frozen copy as custom fields, the ledger and event
// application are shared (../shared.ts). API reference read 2026-12-25:
// https://developer.lemlist.com/api-reference (endpoints named per function below).
//
// - Auth: HTTP Basic with an EMPTY user and the API key as the password (`:<key>`, base64). The SDK's
//   `jsonApi` puts the secret in the user slot, so this file has its own small client (`call`) with the
//   same error mapping (`httpError`: 401/403 invalid_credentials, 429 throttled with Retry-After, 404
//   not_found, 5xx unavailable, other 4xx invalid_input). It also reads lemlist's error code from the
//   body (`{"error":"CAMPAIGN_LEAD_REVIEW_…"}` or a known plain-text message) into `details.vendorCode`;
//   the body itself is never kept. A 429 with a Retry-After of at most 5 s is waited out and retried
//   (lemlist allows 20 requests per 2 seconds per key).
// - Senders: `GET /senders` (team members and their connected mailboxes; the sender id is the mailbox
//   id `usm_…`, its address the channel label).
// - Campaign: `POST /campaigns` (made with an empty sequence and a default schedule; lemlist counts a
//   new API campaign as running, but no lead is sent until it is launched), then
//   `PATCH /campaigns/{id}/settings` (open and click tracking off, stop on reply, no auto-launch),
//   `POST /sequences/{sequenceId}/steps` per email step with subject and message that only reference
//   the lead's own variables `{{step<i>_subject}}` / `{{step<i>_body}}`, `PUT /campaigns/{id}/senders`
//   and `PATCH /schedules/{scheduleId}` (window, days, zone and the gap between sends that keeps the
//   approved daily cap). The setup is resumable: the spec is kept in `ctx.store` before the create, a
//   create whose answer was lost is found by its marker in the name (`GET /campaigns`), and steps
//   already on the sequence (`GET /campaigns/{id}/sequences`) are never added twice.
// - Leads: `POST /campaigns/{id}/leads/` one by one (custom variables are top-level body keys).
//   "Lead already in the campaign" (409) is a retried add: the lead is looked up with
//   `GET /leads/{email}?version=v2` and counts as added once; lemlist never updates an existing lead,
//   so the reviewed copy stays what was first sent. Leads wait for review until `setState('running')`
//   launches each one (`POST /leads/review/{leadId}`; "already reviewed" is success, so a retry never
//   launches twice). A stop: `POST /leads/end/{leadId}?campaignId=`, which keeps the lead, so later replies still
//   arrive. An erasure, and a lead that is not launched yet: `DELETE /campaigns/{id}/leads/{leadId}?action=remove`.
//   404 = gone.
// - Pause / resume: `POST /campaigns/{id}/pause` and `/start` (start only resumes a paused campaign).
// - Stats: `GET /v2/campaigns/{id}/stats?startDate=&endDate=`.
// - Events by polling `GET /activities?version=v2&minDate=&maxDate=&offset=` (team-wide, filtered to
//   the campaigns this tool made). An unsubscribe names only the contact (since 30 March 2026), so the contact id of
//   each added person is kept; an unknown one is looked up with `GET /contacts/{id}`. The words of a reply come from
//   `GET /inbox/{contactId}`. lemlist's webhooks carry their secret in the body and no signature
//   header, which core's webhook verifiers do not accept, so none is declared.
import { ZtrError, httpError, parseRetryAfter, type KeyValue, type ProviderCtx, type SequenceProspect, type SequenceSender } from '@ztr/sdk';
import { plainError, refForEmail, type CampaignSpec, type VendorAdapter, type VendorEvent } from '../shared.js';

export const PROVIDER_ID = 'lemlist';
export const API_BASE = 'https://api.lemlist.com';
/** Every path below is relative to this root. */
export const API_ROOT = `${API_BASE}/api`;
export const LEMLIST_EGRESS = ['api.lemlist.com'] as const;
/** Leads per add call (each lead is its own request at lemlist). */
export const ADD_CHUNK = 25;
/** Page size of `GET /activities` and `GET /campaigns` (their maximum). */
export const PAGE = 100;
/** Campaigns this tool watches for events (newest first). */
export const MAX_WATCHED = 200;
/** Activity pages read in one `events` call at most. */
export const MAX_ACTIVITY_PAGES = 5;
/** Each finished activity pass starts this much before where the last one ended (late-indexed rows). */
export const OVERLAP_MS = 2 * 60_000;
/** Contacts looked up for their address in one call (unsubscribes of people this tool has not seen with a contact id). */
export const CONTACT_LOOKUPS = 20;
/** A reply this fresh waits for its words when lemlist's inbox does not answer; an older one counts without them. */
export const WORDS_WAIT_MS = 15 * 60_000;
/** A 429 asking for at most this long is waited out (twice at most) instead of failing the call. */
export const RETRY_WAIT_MAX_MS = 5_000;
/** How long a lead lemlist refused to launch keeps being reported. */
export const FAILED_KEEP_MS = 24 * 60 * 60_000;
const MAX_CAMPAIGN_PAGES = 5;
const SKEW_MS = 5 * 60_000;
const LABEL = 'lemlist';
const UNREADABLE = 'lemlist sent an answer this tool cannot read';
const WORDS = {
  name: LABEL,
  rejected: 'lemlist did not accept this key. Copy it again, or make a new one in lemlist',
  noPlan: 'This lemlist plan does not include sending from here. Choose the Email plan or a higher one in lemlist, then try again',
};

// ---- client -----------------------------------------------------------------------------------

type Query = Record<string, string | number | boolean | undefined>;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

const unreadable = (what: string): ZtrError => new ZtrError('unavailable', `${UNREADABLE} (${what})`, { reason: 'malformed_response' });

/** lemlist's own error codes worth acting on; plain-text bodies are matched to a code here. */
const TEXT_CODES: [RegExp, string][] = [
  [/already in the campaign/i, 'LEAD_ALREADY_IN_CAMPAIGN'],
  [/already running/i, 'CAMPAIGN_ALREADY_RUNNING'],
  [/invalid email/i, 'INVALID_EMAIL'],
  [/graveyard/i, 'EMAIL_IN_GRAVEYARD'],
];

const CODE = /^[A-Z][A-Z0-9_]{2,80}$/;

/** The vendor code of an error body: a JSON `error` or `code` in CAPS_CASE, or a known plain-text message. */
export function vendorCode(text: string): string | undefined {
  try {
    const b = JSON.parse(text) as unknown;
    if (isObj(b)) for (const v of [b.error, b.code]) if (typeof v === 'string' && CODE.test(v)) return v;
    if (isObj(b) && typeof b.message === 'string') text = b.message;
  } catch {
    // plain text
  }
  return TEXT_CODES.find(([re]) => re.test(text))?.[1];
}

const codeOf = (err: unknown): string | undefined =>
  err instanceof ZtrError ? ((err.details as { vendorCode?: unknown } | undefined)?.vendorCode as string | undefined) : undefined;
const statusOf = (err: unknown): number | undefined =>
  err instanceof ZtrError ? ((err.details as { status?: unknown } | undefined)?.status as number | undefined) : undefined;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * One lemlist request over `ctx.fetch`. Errors never carry the key, the URL or the body (only a
 * vendor code matched against a fixed pattern).
 */
async function call<T = unknown>(ctx: ProviderCtx, method: string, path: string, o: { query?: Query; body?: unknown } = {}): Promise<T> {
  const secret = await ctx.secret();
  if (!secret) throw new ZtrError('needs_key', 'the lemlist API key is not set');
  const url = new URL(`${API_ROOT}${path.startsWith('/') ? path : `/${path}`}`);
  for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
  const headers = new Headers({ accept: 'application/json', authorization: `Basic ${Buffer.from(`:${secret}`, 'utf8').toString('base64')}` });
  const init: RequestInit = { method, headers };
  if (o.body !== undefined) {
    headers.set('content-type', 'application/json');
    init.body = JSON.stringify(o.body);
  }
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await ctx.fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      if (err instanceof ZtrError) throw err;
      const name = (err as { name?: string } | null)?.name;
      throw plainError(WORDS, new ZtrError('unavailable', `${LABEL} ${method} failed (${name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : 'network error'})`));
    }
    if (res.status >= 400) {
      const text = await res.text().catch(() => '');
      const retryAfter = res.headers.get('retry-after');
      const wait = parseRetryAfter(retryAfter);
      if (res.status === 429 && wait !== null && wait <= RETRY_WAIT_MAX_MS && attempt < 2) {
        await sleep(wait);
        continue;
      }
      const base = plainError(WORDS, httpError(LABEL, method, res.status, retryAfter));
      const code = vendorCode(text.slice(0, 2000));
      throw code ? new ZtrError(base.code, base.message, { ...(base.details as object), vendorCode: code }) : base;
    }
    if (res.status === 204 || res.status === 205) return undefined as T;
    let text: string;
    try {
      text = await res.text();
    } catch {
      throw new ZtrError('unavailable', `${LABEL} ${method} failed (response body could not be read)`);
    }
    if (text.trim() === '') return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ZtrError('unavailable', `${LABEL} ${method} returned malformed JSON (HTTP ${res.status})`, { status: res.status, reason: 'malformed_response' });
    }
  }
}

// ---- store ------------------------------------------------------------------------------------

const keys = {
  campaigns: 'lemlist:campaigns',
  setup: (marker: string) => `lemlist:setup:${marker}`,
  steps: (campaignId: string) => `lemlist:steps:${campaignId}`,
  state: (campaignId: string) => `lemlist:state:${campaignId}`,
  pending: (campaignId: string) => `lemlist:pending:${campaignId}`,
  lead: (campaignId: string, ref: string) => `lemlist:lead:${campaignId}:${ref}`,
  byLead: (leadId: string) => `lemlist:byLead:${leadId}`,
  /** lemlist's id of the person (one per team, whatever the campaign) → where this tool added them. */
  contact: (contactId: string) => `lemlist:contact:${contactId}`,
  contactOf: (campaignId: string, ref: string) => `lemlist:contactOf:${campaignId}:${ref}`,
  failed: 'lemlist:failed',
} as const;

interface Watched {
  id: string;
  at: string;
}

async function watched(store: KeyValue): Promise<Watched[]> {
  const v = await store.get(keys.campaigns);
  return Array.isArray(v) ? (v as Watched[]) : [];
}

async function watch(store: KeyValue, id: string, at: string): Promise<void> {
  const list = (await watched(store)).filter((c) => c.id !== id);
  list.unshift({ id, at });
  await store.set(keys.campaigns, list.slice(0, MAX_WATCHED));
}

/** Kept before the campaign create, so a later call can finish the setup. */
interface SetupEntry {
  spec: Omit<CampaignSpec, 'marker'>;
  campaignId?: string;
  sequenceId?: string;
  scheduleId?: string;
}

/** Which of our steps a lemlist step is: by step id, else by its position in the sequence. */
interface StepMap {
  byId: Record<string, number>;
  order: number[];
}

interface Pending {
  ref: string;
  leadId: string;
}

async function pendingOf(store: KeyValue, campaignId: string): Promise<Pending[]> {
  const v = await store.get(keys.pending(campaignId));
  return Array.isArray(v) ? (v as Pending[]) : [];
}

interface FailedLaunch {
  id: string;
  campaignId: string;
  ref: string;
  at: string;
}

// ---- copy and schedule ------------------------------------------------------------------------

const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A body field as lemlist sends it (email messages are HTML): escaped, line breaks as `<br/>`. */
export const bodyAsHtml = (text: string): string => escapeHtml(text.replace(/\r\n?/g, '\n')).replace(/\n/g, '<br/>');

/** The lemlist steps of a campaign, in order: each only references the lead's own fields. */
export function toSteps(steps: CampaignSpec['steps']): { index: number; body: Record<string, unknown> }[] {
  return [...steps]
    .sort((a, b) => a.index - b.index)
    .map((s, k) => ({
      index: s.index,
      // lemlist: "delay (in days) before executing the step"; core: whole days after the previous email.
      body: { type: 'email', subject: `{{${s.subjectField}}}`, message: `{{${s.bodyField}}}`, delay: k === 0 ? 0 : Math.max(0, Math.floor(s.waitDays)) },
    }));
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutes = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/**
 * lemlist's schedule for the launch window: weekdays 1 = Monday … 7 = Sunday (core: 0 or 7 = Sunday),
 * and `secondsToWait` between sends chosen so the senders together cannot send more than the approved
 * daily cap in one window (if lemlist applies the gap per campaign rather than per sender, it sends
 * less, never more).
 */
export function toSchedule(window: CampaignSpec['window'], dailyCap: number, senders: number): Record<string, unknown> {
  if (!HHMM.test(window.start) || !HHMM.test(window.end)) throw new ZtrError('invalid_input', 'the sending window needs times as HH:MM');
  const span = (minutes(window.end) - minutes(window.start)) * 60;
  if (span <= 0) throw new ZtrError('invalid_input', 'the sending window must end after it starts');
  const weekdays = [...new Set(window.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 7).map((d) => (d === 0 ? 7 : d)))].sort((a, b) => a - b);
  if (weekdays.length === 0) throw new ZtrError('invalid_input', 'the sending window needs at least one day');
  return {
    timezone: window.tz,
    start: window.start,
    end: window.end,
    weekdays,
    secondsToWait: Math.max(1, Math.ceil((span * Math.max(1, senders)) / dailyCap)),
  };
}

// ---- senders ----------------------------------------------------------------------------------

const DISCONNECTED: ReadonlySet<string> = new Set([
  'channel_missing',
  'channel_disconnected',
  'channel_linked_elsewhere',
  'channel_issue',
  'license_missing',
  'no_account_connected',
  'no_sender_enabled',
]);

function diagnosticsState(list: unknown): SequenceSender['state'] | undefined {
  if (!Array.isArray(list)) return undefined;
  const codes = list.filter(isObj).map((d) => ({ code: str(d.code) ?? '', type: str(d.type) ?? '', channelType: str(d.channelType) }));
  const relevant = codes.filter((d) => d.channelType === undefined || d.channelType === 'email');
  if (relevant.some((d) => DISCONNECTED.has(d.code))) return 'disconnected';
  if (relevant.some((d) => d.code === 'sender_paused')) return 'paused';
  if (relevant.some((d) => d.type === 'error')) return 'disconnected';
  return undefined;
}

interface Mailbox {
  sender: SequenceSender;
  userId: string;
}

async function listMailboxes(ctx: ProviderCtx): Promise<Mailbox[]> {
  const res = await call(ctx, 'GET', '/senders');
  if (!isObj(res) || !isObj(res.data) || !Array.isArray(res.data.senders)) throw unreadable('senders');
  const out: Mailbox[] = [];
  for (const s of res.data.senders.filter(isObj)) {
    const userId = str(s.userId);
    if (!userId || !Array.isArray(s.channels)) continue;
    const userState = diagnosticsState(s.diagnostics);
    for (const c of s.channels.filter(isObj)) {
      if (c.type !== 'email') continue;
      const id = str(c.id);
      const address = str(c.label) ?? str(s.email);
      if (!id || !address) continue;
      // lemlist documents no daily sending limit per mailbox in this answer.
      out.push({ userId, sender: { id, address, state: diagnosticsState(c.diagnostics) ?? userState ?? 'ok', dailyLimit: 0 } });
    }
  }
  return out;
}

// ---- campaign setup ---------------------------------------------------------------------------

function mainSequenceSteps(res: unknown, sequenceId: string): Record<string, unknown>[] {
  if (!isObj(res)) throw unreadable('sequences');
  const seq = isObj(res[sequenceId]) ? res[sequenceId] : Object.values(res).find((s) => isObj(s) && (s.level === 0 || s.level === undefined));
  if (!isObj(seq) || !Array.isArray(seq.steps)) throw unreadable('sequences');
  return seq.steps.filter(isObj).sort((a, b) => num(a.index) - num(b.index));
}

/** Everything after the create; safe to run again (settings, senders and schedule are replaced, steps are only added when missing). */
async function finishSetup(ctx: ProviderCtx, marker: string, entry: SetupEntry & { campaignId: string }, mailboxes?: Mailbox[]): Promise<void> {
  const { spec, campaignId } = entry;
  const store = ctx.store;
  let { sequenceId, scheduleId } = entry;
  if (!sequenceId || !scheduleId) {
    const c = await call(ctx, 'GET', `/campaigns/${encodeURIComponent(campaignId)}`);
    if (!isObj(c)) throw unreadable('campaign');
    sequenceId = str(c.sequenceId);
    scheduleId = Array.isArray(c.scheduleIds) ? str(c.scheduleIds[0]) : undefined;
    if (!sequenceId || !scheduleId) throw unreadable('campaign without sequence or schedule');
    await store.set(keys.setup(marker), { ...entry, sequenceId, scheduleId } satisfies SetupEntry);
  }

  await call(ctx, 'PATCH', `/campaigns/${encodeURIComponent(campaignId)}/settings`, {
    body: {
      automation: { autoReview: false },
      tracking: { trackOpens: false, trackClicks: false },
      onReplied: { campaignProgress: 'stop' },
      // lemlist's unsubscribe link on every email, so a recipient can always opt out.
      general: { addUnsubscribeLink: true },
    },
  });

  // Steps: those already on the sequence (an earlier, interrupted setup) are kept, the rest added in order.
  const wanted = toSteps(spec.steps);
  const existing = mainSequenceSteps(await call(ctx, 'GET', `/campaigns/${encodeURIComponent(campaignId)}/sequences`), sequenceId).filter((s) => s.type === 'email');
  const map: StepMap = { byId: {}, order: wanted.map((w) => w.index) };
  for (const [k, w] of wanted.entries()) {
    let id = str(existing[k]?._id);
    if (!existing[k]) {
      const added = await call(ctx, 'POST', `/sequences/${encodeURIComponent(sequenceId)}/steps`, { body: w.body });
      id = isObj(added) ? str(added._id) : undefined;
      if (!id) throw unreadable('step without id');
    }
    if (id) map.byId[id] = w.index;
  }
  await store.set(keys.steps(campaignId), map);

  // Senders: the picked mailboxes, grouped by the team member who owns them.
  const boxes = mailboxes ?? (await listMailboxes(ctx));
  const byUser = new Map<string, string[]>();
  for (const id of spec.senderIds) {
    const m = boxes.find((b) => b.sender.id === id);
    if (!m) throw new ZtrError('invalid_input', `not a mailbox in this lemlist team: ${id}`, { reason: 'unknown_sender' });
    byUser.set(m.userId, [...(byUser.get(m.userId) ?? []), id]);
  }
  await call(ctx, 'PUT', `/campaigns/${encodeURIComponent(campaignId)}/senders`, {
    body: { senders: [...byUser].map(([userId, ids]) => ({ userId, channels: ids.map((id) => ({ type: 'email', id })) })) },
  });

  await call(ctx, 'PATCH', `/schedules/${encodeURIComponent(scheduleId)}`, { body: toSchedule(spec.window, spec.dailyCap, spec.senderIds.length) });
}

function checkSpec(spec: Omit<CampaignSpec, 'marker'>): void {
  if (spec.steps.length === 0) throw new ZtrError('invalid_input', 'a campaign needs at least one email step');
  if (!(Number.isInteger(spec.dailyCap) && spec.dailyCap >= 1)) throw new ZtrError('invalid_input', 'the daily cap must be a whole number of at least 1');
  if (spec.senderIds.length === 0) throw new ZtrError('invalid_input', 'pick at least one lemlist mailbox to send from');
  toSchedule(spec.window, spec.dailyCap, spec.senderIds.length);
}

// ---- leads ------------------------------------------------------------------------------------

function toLead(p: SequenceProspect): Record<string, unknown> {
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.fields)) vars[k] = k.endsWith('_body') ? bodyAsHtml(v) : v;
  return {
    email: p.email,
    ...(p.firstName ? { firstName: p.firstName } : {}),
    ...(p.lastName ? { lastName: p.lastName } : {}),
    ...(p.company ? { companyName: p.company } : {}),
    ...vars,
    ztr_ref: p.externalRef,
  };
}

/** The lead id of `email` in `campaignId`, or undefined (`GET /leads/{email}` lists every campaign's lead). */
async function findLead(ctx: ProviderCtx, campaignId: string, email: string): Promise<string | undefined> {
  let res: unknown;
  try {
    res = await call(ctx, 'GET', `/leads/${encodeURIComponent(email.trim())}`, { query: { version: 'v2' } });
  } catch (err) {
    if (err instanceof ZtrError && err.code === 'not_found') return undefined;
    throw err;
  }
  const list = Array.isArray(res) ? res : isObj(res) ? [res] : null;
  if (!list) throw unreadable('lead lookup');
  const hit = list.filter(isObj).find((l) => (isObj(l.campaign) ? l.campaign.id : l.campaignId) === campaignId);
  return hit ? str(hit._id) : undefined;
}

const REJECT_REASON: Record<string, string> = { INVALID_EMAIL: 'invalid_email', EMAIL_IN_GRAVEYARD: 'blocklisted' };

interface Place {
  campaignId: string;
  ref: string;
}

async function placesOf(store: KeyValue, contactId: string): Promise<Place[]> {
  const v = await store.get(keys.contact(contactId));
  return Array.isArray(v) ? (v as Place[]) : [];
}

async function rememberContact(store: KeyValue, campaignId: string, ref: string, contactId: string): Promise<void> {
  const places = await placesOf(store, contactId);
  if (places.some((p) => p.campaignId === campaignId && p.ref === ref)) return;
  await store.set(keys.contact(contactId), [...places, { campaignId, ref }]);
  await store.set(keys.contactOf(campaignId, ref), contactId);
}

async function remember(store: KeyValue, campaignId: string, ref: string, leadId: string): Promise<void> {
  await store.set(keys.lead(campaignId, ref), leadId);
  await store.set(keys.byLead(leadId), { campaignId, ref });
  const pending = await pendingOf(store, campaignId);
  if (!pending.some((p) => p.ref === ref)) await store.set(keys.pending(campaignId), [...pending, { ref, leadId }]);
}

// ---- launching leads --------------------------------------------------------------------------

/** Per-lead launch refusals: the person cannot be sent to, so their steps end. */
const LEAD_REFUSED: ReadonlySet<string> = new Set(['CAMPAIGN_LEAD_REVIEW_LEAD_PAUSED', 'CAMPAIGN_LEAD_REVIEW_LEAD_AI_VARIABLE_INVALID']);
const LEAD_DONE: ReadonlySet<string> = new Set(['CAMPAIGN_LEAD_REVIEW_LEAD_ALREADY_REVIEWED', 'CAMPAIGN_LEAD_REVIEW_LEAD_NOT_FOUND']);
const LEAD_LATER: ReadonlySet<string> = new Set(['CAMPAIGN_LEAD_REVIEW_LEAD_NOT_SCANNED']);

const LAUNCH_BLOCKED: Record<string, string> = {
  CAMPAIGN_LEAD_REVIEW_LEAD_NO_SENDER_AVAILABLE: 'lemlist has no mailbox available to send this campaign',
  CAMPAIGN_LEAD_REVIEW_CAMPAIGN_STEP_ERRORS: 'the lemlist campaign has step errors',
  CAMPAIGN_LEAD_REVIEW_CAMPAIGN_NOT_RUNNING: 'the lemlist campaign is archived',
  CAMPAIGN_LEAD_REVIEW_CAMPAIGN_END_DATE_PASSED: 'the lemlist campaign has reached its end date',
  CAMPAIGN_LEAD_REVIEW_CAMPAIGN_NOT_FOUND: 'the lemlist campaign no longer exists',
};

/**
 * Launches every added lead not launched yet (`POST /leads/review/{leadId}`), one at a time and saving
 * progress after each. "Already reviewed" means launched before (a retry). A lead still importing stays
 * for the next call; a lead lemlist refuses becomes a `failed` event. A campaign-wide refusal stops
 * here with `invalid_input` and keeps the rest for later.
 */
async function launchPending(ctx: ProviderCtx, campaignId: string): Promise<void> {
  let pending = await pendingOf(ctx.store, campaignId);
  const later: Pending[] = [];
  while (pending.length > 0) {
    const p = pending[0]!;
    try {
      await call(ctx, 'POST', `/leads/review/${encodeURIComponent(p.leadId)}`);
    } catch (err) {
      const code = codeOf(err);
      if (code && LAUNCH_BLOCKED[code]) {
        await ctx.store.set(keys.pending(campaignId), [...later, ...pending]);
        throw new ZtrError('invalid_input', LAUNCH_BLOCKED[code], { reason: 'launch_refused', vendorCode: code });
      }
      if (code && LEAD_LATER.has(code)) later.push(p);
      else if (code && LEAD_REFUSED.has(code)) await failLater(ctx.store, { id: `launch:${p.leadId}`, campaignId, ref: p.ref, at: new Date().toISOString() });
      else if (!(code && LEAD_DONE.has(code)) && !(err instanceof ZtrError && err.code === 'not_found')) {
        await ctx.store.set(keys.pending(campaignId), [...later, ...pending]);
        throw err;
      }
    }
    pending = pending.slice(1);
    await ctx.store.set(keys.pending(campaignId), [...later, ...pending]);
  }
}

async function failLater(store: KeyValue, f: FailedLaunch): Promise<void> {
  const v = await store.get(keys.failed);
  const list = Array.isArray(v) ? (v as FailedLaunch[]) : [];
  if (!list.some((x) => x.id === f.id)) list.push(f);
  await store.set(keys.failed, list.slice(-200));
}

// ---- events -----------------------------------------------------------------------------------

interface Cursor {
  /** `minDate` of the current pass. */
  ts: string | null;
  /** `maxDate` of the current pass (fixed while it is paged). */
  until: string | null;
  /** Activities of this pass already read. */
  offset: number;
}

function parseCursor(raw: string | null): Cursor {
  if (!raw) return { ts: null, until: null, offset: 0 };
  try {
    const c = JSON.parse(raw) as Partial<Cursor>;
    return {
      ts: typeof c.ts === 'string' ? c.ts : null,
      until: typeof c.until === 'string' ? c.until : null,
      offset: typeof c.offset === 'number' && c.offset >= 0 ? Math.floor(c.offset) : 0,
    };
  } catch {
    throw new ZtrError('invalid_input', 'the lemlist sync cursor is unreadable');
  }
}

const KIND: Record<string, VendorEvent['kind']> = {
  emailsSent: 'sent',
  emailsOpened: 'opened',
  emailsClicked: 'clicked',
  emailsReplied: 'replied',
  emailsBounced: 'bounced',
  emailsFailed: 'failed',
  // Before 30 March 2026; since then lemlist names the person (`entityUnsubscribed`) or one address, phone number or
  // profile of theirs (`variableUnsubscribed`). Each counts as "no more messages".
  emailsUnsubscribed: 'unsubscribed',
  entityUnsubscribed: 'unsubscribed',
  variableUnsubscribed: 'unsubscribed',
  apiUnsubscribed: 'unsubscribed',
  manualUnsubscribed: 'unsubscribed',
  stopped: 'stopped',
};

const campaignIdOf = (a: Record<string, unknown>): string | undefined => str(a.campaignId) ?? (isObj(a.campaign) ? str(a.campaign.id) : undefined);
const leadIdOf = (a: Record<string, unknown>): string | undefined => str(a.leadId) ?? (isObj(a.lead) ? str(a.lead._id) : undefined);

/** Keeps the contact id that an activity of one of our leads names (people added before contact ids were kept). */
async function learnContact(store: KeyValue, a: Record<string, unknown>, ours: ReadonlySet<string>): Promise<void> {
  const [campaignId, leadId, contactId] = [campaignIdOf(a), leadIdOf(a), str(a.contactId)];
  if (!campaignId || !leadId || !contactId || !ours.has(campaignId)) return;
  const known = await store.get(keys.byLead(leadId));
  if (isObj(known) && known.campaignId === campaignId && str(known.ref)) await rememberContact(store, campaignId, known.ref as string, contactId);
}

/** Everywhere this tool added the person of a contact; `null` when their address must be looked up and may not be now. */
async function findPlaces(ctx: ProviderCtx, contactId: string, campaigns: Watched[], mayAsk: () => boolean): Promise<Place[] | null> {
  const known = await placesOf(ctx.store, contactId);
  if (known.length > 0) return known;
  if (!mayAsk()) return null;
  let contact: unknown;
  try {
    contact = await call(ctx, 'GET', `/contacts/${encodeURIComponent(contactId)}`);
  } catch (err) {
    if (err instanceof ZtrError && err.code === 'not_found') return [];
    throw err;
  }
  const email = isObj(contact) ? str(contact.email) : undefined;
  if (!email) return [];
  const out: Place[] = [];
  for (const c of campaigns) {
    const ref = await refForEmail(ctx.store, c.id, email);
    if (!ref) continue;
    await rememberContact(ctx.store, c.id, ref, contactId);
    out.push({ campaignId: c.id, ref });
  }
  return out;
}

/** The messages of a contact, by activity id (`GET /inbox/{contactId}`); an activity does not hold the words of a reply. */
async function inboxOf(ctx: ProviderCtx, contactId: string): Promise<Map<string, NonNullable<VendorEvent['message']>>> {
  const res = await call(ctx, 'GET', `/inbox/${encodeURIComponent(contactId)}`, { query: { limit: PAGE } });
  if (!isObj(res) || !Array.isArray(res.data)) throw unreadable('inbox');
  const out = new Map<string, NonNullable<VendorEvent['message']>>();
  for (const m of res.data.filter(isObj)) {
    const id = str(m._id);
    const subject = str(m.subject);
    const html = str(m.message) ?? str(m.body);
    const messageId = str(m.messageId);
    if (id && html) out.set(id, { ...(subject ? { subject } : {}), html, ...(messageId ? { messageId } : {}) });
  }
  return out;
}

async function toVendorEvent(store: KeyValue, a: Record<string, unknown>, ours: ReadonlySet<string>, maps: Map<string, StepMap | null>): Promise<VendorEvent | null> {
  const kind = KIND[String(a.type)];
  const id = str(a._id);
  const at = str(a.createdAt);
  if (!id || !at) throw unreadable('activity without id or date');
  const lead = isObj(a.lead) ? a.lead : {};
  const campaignId = campaignIdOf(a);
  if (!kind || !campaignId || !ours.has(campaignId)) return null;
  const leadId = leadIdOf(a);
  const email = str(a.leadEmail) ?? str(lead.email);
  const known = leadId ? await store.get(keys.byLead(leadId)) : undefined;
  const ref = isObj(known) && known.campaignId === campaignId ? str(known.ref) : undefined;
  if (!ref && !email) return null;

  if (!maps.has(campaignId)) {
    const m = await store.get(keys.steps(campaignId));
    maps.set(campaignId, isObj(m) ? (m as unknown as StepMap) : null);
  }
  const map = maps.get(campaignId);
  const stepId = str(a.stepId);
  let stepIndex: number | undefined = map && stepId ? map.byId[stepId] : undefined;
  if (stepIndex === undefined && map && typeof a.sequenceStep === 'number') stepIndex = map.order[a.sequenceStep];

  let message: VendorEvent['message'];
  if (kind === 'replied' || kind === 'sent') {
    const subject = str(a.subject);
    const text = str(a.text);
    const html = str(a.html);
    const messageId = str(a.messageId);
    if (subject || text || html || messageId) {
      message = kind === 'sent' ? (messageId ? { messageId } : undefined) : { ...(subject ? { subject } : {}), ...(text ? { text } : {}), ...(html ? { html } : {}), ...(messageId ? { messageId } : {}) };
    }
  }
  return {
    id: `activity:${id}`,
    kind,
    at,
    campaignId,
    ...(ref ? { externalRef: ref } : {}),
    ...(email ? { email } : {}),
    ...(stepIndex !== undefined ? { stepIndex } : {}),
    ...(message ? { message } : {}),
  };
}

async function pollEvents(ctx: ProviderCtx, o: { cursor: string | null; limit: number }): Promise<{ events: VendorEvent[]; cursor: string }> {
  const cur = parseCursor(o.cursor);
  const campaigns = await watched(ctx.store);
  if (campaigns.length === 0) return { events: [], cursor: JSON.stringify(cur) };
  const now = new Date().toISOString();
  const events: VendorEvent[] = [];

  // Leads still waiting to be launched (lemlist was importing them), unless the campaign is paused.
  for (const c of campaigns) {
    if ((await ctx.store.get(keys.state(c.id))) === 'paused') continue;
    if ((await pendingOf(ctx.store, c.id)).length === 0) continue;
    try {
      await launchPending(ctx, c.id);
    } catch (err) {
      // A launch that cannot go on now is tried again next time; a bad key fails the sync.
      if (!(err instanceof ZtrError) || err.code === 'invalid_credentials' || err.code === 'needs_key') throw err;
    }
  }
  // Leads lemlist refused to launch: their remaining steps end. Each is reported for a day (the sync
  // applies an event id once), then dropped.
  const failedRaw = await ctx.store.get(keys.failed);
  const failed = Array.isArray(failedRaw) ? (failedRaw as FailedLaunch[]) : [];
  for (const f of failed) events.push({ id: f.id, kind: 'failed', at: f.at, campaignId: f.campaignId, externalRef: f.ref });
  const fresh = failed.filter((f) => Date.parse(now) - Date.parse(f.at) < FAILED_KEEP_MS);
  if (fresh.length !== failed.length) await ctx.store.set(keys.failed, fresh);

  // Activities in [ts, until], paged by offset; `until` stays fixed until the pass is read through.
  const ts = cur.ts ?? new Date(Date.parse(campaigns.map((c) => c.at).sort()[0]!) - SKEW_MS).toISOString();
  const until = cur.until ?? now;
  if (Date.parse(until) <= Date.parse(ts)) return { events, cursor: JSON.stringify({ ts, until: null, offset: 0 } satisfies Cursor) };
  const ours = new Set(campaigns.map((c) => c.id));
  const maps = new Map<string, StepMap | null>();
  const pages = Math.max(1, Math.min(MAX_ACTIVITY_PAGES, Math.ceil(o.limit / PAGE)));
  let offset = cur.offset;
  let done = false;
  let asked = 0;
  const mayAsk = (): boolean => asked < CONTACT_LOOKUPS && ++asked > 0;
  const inboxes = new Map<string, Promise<Map<string, NonNullable<VendorEvent['message']>>>>();
  /** A reply with its words, which are in the contact's inbox. */
  const withWords = async (e: VendorEvent, a: Record<string, unknown>): Promise<VendorEvent> => {
    if (e.kind !== 'replied' || e.message?.text || e.message?.html) return e;
    const contactId = str(a.contactId) ?? (e.externalRef ? str(await ctx.store.get(keys.contactOf(e.campaignId, e.externalRef))) : undefined);
    if (!contactId) return e;
    try {
      if (!inboxes.has(contactId)) inboxes.set(contactId, inboxOf(ctx, contactId));
      const message = (await inboxes.get(contactId)!).get(String(a._id));
      return message ? { ...e, message: { ...e.message, ...message } } : e;
    } catch (err) {
      if (!(err instanceof ZtrError)) throw err;
      const passing = err.code === 'unavailable' || err.code === 'throttled';
      if (passing && Date.parse(now) - Date.parse(e.at) < WORDS_WAIT_MS) throw err;
      return e;
    }
  };
  read: for (let page = 0; page < pages; page++) {
    const res = await call(ctx, 'GET', '/activities', { query: { version: 'v2', minDate: ts, maxDate: until, limit: PAGE, offset } });
    if (!Array.isArray(res)) throw unreadable('activities');
    for (const a of res) {
      if (!isObj(a)) throw unreadable('activity');
      await learnContact(ctx.store, a, ours);
    }
    for (const a of res as Record<string, unknown>[]) {
      const contactId = str(a.contactId);
      if (KIND[String(a.type)] === 'unsubscribed' && !campaignIdOf(a) && contactId) {
        // An unsubscribe of the person, not of one campaign: it counts wherever this tool added them.
        const id = str(a._id);
        const at = str(a.createdAt);
        if (!id || !at) throw unreadable('activity without id or date');
        const places = await findPlaces(ctx, contactId, campaigns, mayAsk);
        if (!places) break read; // enough requests for one call: the next one goes on from this activity
        for (const p of places) events.push({ id: `activity:${id}:${p.campaignId}`, kind: 'unsubscribed', at, campaignId: p.campaignId, externalRef: p.ref });
      } else {
        const e = await toVendorEvent(ctx.store, a, ours, maps);
        if (e) events.push(await withWords(e, a));
      }
      offset++;
    }
    if (res.length < PAGE) {
      done = true;
      break;
    }
  }
  const next: Cursor = done
    ? { ts: new Date(Math.max(Date.parse(ts), Date.parse(until) - OVERLAP_MS)).toISOString(), until: null, offset: 0 }
    : { ts, until, offset };
  events.sort((x, y) => x.at.localeCompare(y.at));
  return { events, cursor: JSON.stringify(next) };
}

// ---- the adapter ------------------------------------------------------------------------------

const STATS_FROM = '2020-01-01T00:00:00.000Z';

export function createLemlistAdapter(): VendorAdapter {
  return {
    id: PROVIDER_ID,
    name: 'lemlist',
    supportedSteps: ['email', 'wait'],
    addChunk: ADD_CHUNK,
    personKeys: (campaignId, ref) => ({
      keys: [keys.lead(campaignId, ref.externalRef), keys.contactOf(campaignId, ref.externalRef)],
      derived: [
        { key: keys.lead(campaignId, ref.externalRef), toKey: (v) => (typeof v === 'string' && v ? keys.byLead(v) : null) },
        { key: keys.contactOf(campaignId, ref.externalRef), toKey: (v) => (typeof v === 'string' && v ? keys.contact(v) : null) },
      ],
    }),

    async check(ctx: ProviderCtx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the lemlist API key is not set' };
      try {
        await listMailboxes(ctx);
        return { ok: true };
      } catch (err) {
        if (!(err instanceof ZtrError)) throw err;
        return { ok: false, message: err.message };
      }
    },

    senders: async (ctx) => (await listMailboxes(ctx)).map((m) => m.sender),

    async createCampaign(ctx, spec) {
      const { marker, ...rest } = spec;
      checkSpec(rest);
      const mailboxes = await listMailboxes(ctx);
      const known = new Set(mailboxes.map((m) => m.sender.id));
      const missing = spec.senderIds.filter((s) => !known.has(s));
      if (missing.length) throw new ZtrError('invalid_input', `not a mailbox in this lemlist team: ${missing.join(', ')}`, { reason: 'unknown_sender' });

      const entry: SetupEntry = { spec: rest };
      await ctx.store.set(keys.setup(marker), entry);
      const created = await call(ctx, 'POST', '/campaigns', { body: { name: `${spec.name.slice(0, 200)} [${marker}]`, timezone: spec.window.tz, autoReview: false } });
      const campaignId = isObj(created) ? str(created._id) : undefined;
      if (!campaignId || !isObj(created)) throw unreadable('campaign without id');
      const full: SetupEntry & { campaignId: string } = {
        ...entry,
        campaignId,
        ...(str(created.sequenceId) ? { sequenceId: str(created.sequenceId) } : {}),
        ...(Array.isArray(created.scheduleIds) && str(created.scheduleIds[0]) ? { scheduleId: str(created.scheduleIds[0]) } : {}),
      };
      await ctx.store.set(keys.setup(marker), full);
      await watch(ctx.store, campaignId, new Date().toISOString());
      await finishSetup(ctx, marker, full, mailboxes);
      return { campaignId };
    },

    async findCampaignByMarker(ctx, marker) {
      const entry = (await ctx.store.get(keys.setup(marker))) as SetupEntry | undefined;
      let campaignId = entry?.campaignId;
      let at: string | undefined;
      if (!campaignId) {
        for (let page = 0; page < MAX_CAMPAIGN_PAGES && !campaignId; page++) {
          const res = await call(ctx, 'GET', '/campaigns', { query: { version: 'v2', limit: PAGE, offset: page * PAGE, sortBy: 'createdAt', sortOrder: 'desc' } });
          if (!Array.isArray(res)) throw unreadable('campaigns');
          const hit = res.filter(isObj).find((c) => typeof c.name === 'string' && c.name.includes(marker));
          campaignId = hit ? str(hit._id) : undefined;
          at = hit ? str(hit.createdAt) : undefined;
          if (res.length < PAGE) break;
        }
      }
      if (!campaignId) return null;
      if (!entry) {
        throw new ZtrError('outcome_unknown', 'a lemlist campaign for this launch exists but its setup was lost; check lemlist before trying again', {
          reason: 'create_outcome_unknown',
        });
      }
      await watch(ctx.store, campaignId, at ?? new Date().toISOString());
      const full = { ...entry, campaignId };
      await ctx.store.set(keys.setup(marker), full);
      await finishSetup(ctx, marker, full);
      return campaignId;
    },

    async addProspects(ctx, campaignId, people) {
      const accepted: string[] = [];
      const rejected: { externalRef: string; reason: string }[] = [];
      for (const p of people) {
        const known = await ctx.store.get(keys.lead(campaignId, p.externalRef));
        if (typeof known === 'string') {
          accepted.push(p.externalRef);
          continue;
        }
        let leadId: string | undefined;
        let contactId: string | undefined;
        try {
          const res = await call(ctx, 'POST', `/campaigns/${encodeURIComponent(campaignId)}/leads/`, { body: toLead(p) });
          leadId = isObj(res) ? str(res._id) : undefined;
          if (!leadId) throw unreadable('lead without id');
          contactId = isObj(res) ? str(res.contactId) : undefined;
        } catch (err) {
          const code = codeOf(err);
          if (code === 'LEAD_ALREADY_IN_CAMPAIGN') {
            // A retried add: the lead is there with the copy it was first given.
            leadId = await findLead(ctx, campaignId, p.email);
            if (!leadId) throw unreadable('lead reported in the campaign but not found');
          } else if (err instanceof ZtrError && err.code === 'invalid_input' && statusOf(err) !== 402) {
            rejected.push({ externalRef: p.externalRef, reason: (code && REJECT_REASON[code]) ?? 'not_added' });
            continue;
          } else throw err;
        }
        await remember(ctx.store, campaignId, p.externalRef, leadId);
        if (contactId) await rememberContact(ctx.store, campaignId, p.externalRef, contactId);
        accepted.push(p.externalRef);
      }
      return { accepted, rejected };
    },

    async removeProspect(ctx, campaignId, ref, o) {
      const key = keys.lead(campaignId, ref.externalRef);
      let leadId = await ctx.store.get(key);
      if (typeof leadId !== 'string' && ref.email) leadId = await findLead(ctx, campaignId, ref.email);
      if (typeof leadId !== 'string') return;
      let stays = false;
      if (!o?.erase) {
        // An ended lead gets no email any more, and stays at lemlist so that what the person writes later still arrives.
        try {
          await call(ctx, 'POST', `/leads/end/${encodeURIComponent(leadId)}`, { query: { campaignId } });
          stays = true;
        } catch (err) {
          if (!(err instanceof ZtrError)) throw err;
          if (err.code === 'not_found') stays = true; // already gone
          else if (err.code !== 'invalid_input' && err.code !== 'conflict' && statusOf(err) !== 403) throw err;
          // Not launched yet (or it cannot be ended): delete it, so that nothing is sent.
        }
      }
      if (!stays) {
        try {
          await call(ctx, 'DELETE', `/campaigns/${encodeURIComponent(campaignId)}/leads/${encodeURIComponent(leadId)}`, { query: { action: 'remove' } });
        } catch (err) {
          if (!(err instanceof ZtrError && err.code === 'not_found')) throw err;
        }
        await ctx.store.delete(key);
      }
      const pending = await pendingOf(ctx.store, campaignId);
      await ctx.store.set(
        keys.pending(campaignId),
        pending.filter((p) => p.ref !== ref.externalRef),
      );
    },

    async setState(ctx, campaignId, state) {
      const id = encodeURIComponent(campaignId);
      if (state === 'paused') {
        await call(ctx, 'POST', `/campaigns/${id}/pause`);
        await ctx.store.set(keys.state(campaignId), 'paused');
        return;
      }
      if ((await ctx.store.get(keys.state(campaignId))) === 'paused') {
        try {
          await call(ctx, 'POST', `/campaigns/${id}/start`);
        } catch (err) {
          if (codeOf(err) !== 'CAMPAIGN_ALREADY_RUNNING') throw err;
        }
      }
      await ctx.store.set(keys.state(campaignId), 'running');
      await launchPending(ctx, campaignId);
    },

    events: (ctx, o) => pollEvents(ctx, o),

    async stats(ctx, campaignId) {
      const res = await call(ctx, 'GET', `/v2/campaigns/${encodeURIComponent(campaignId)}/stats`, {
        query: { startDate: STATS_FROM, endDate: new Date().toISOString() },
      });
      if (!isObj(res)) throw unreadable('stats');
      const email = isObj(res.perChannel) && isObj(res.perChannel.email) ? res.perChannel.email : undefined;
      return {
        sent: num(email?.sent ?? res.messagesSent),
        opened: num(email?.opened ?? res.opened),
        clicked: num(email?.clicked ?? res.clicked),
        replied: num(email?.replied ?? res.replied),
        bounced: num(email?.bounced ?? res.messagesBounced),
        unsubscribed: num(email?.unsubscribed ?? res.nbLeadsUnsubscribed),
      };
    },
  };
}
