// The `smartlead` sequencing provider (Smartlead, API v1, https://server.smartlead.ai/api/v1). Only the
// vendor calls live here; idempotency per launch id, the frozen copy as custom fields, the ledger and
// event application are shared (../shared.ts). API reference read 2026-12-25:
// https://api.smartlead.ai/llms.txt (index) and the pages named per function below.
//
// - Auth: the `X-API-Key` header (https://api.smartlead.ai/authentication; Smartlead also takes an
//   `api_key` query parameter, which would put the key into URLs, so it is not used). Errors through
//   `jsonApi`: 401/403 invalid_credentials, 429 throttled with `Retry-After` (Smartlead sends it on every
//   429, https://api.smartlead.ai/guides/rate-limits), 404 not_found, 5xx and unreadable bodies unavailable.
// - Senders: `GET /email-accounts/` (a bare array of the account's connected mailboxes, ≤100 a page).
//   The sender id is Smartlead's numeric email account id (what a campaign's `email_account_ids` takes).
// - Campaign (`POST /campaigns/create`, then configured with four idempotent calls):
//   `POST /campaigns/{id}/sequences` (steps whose subject and body only reference the per-lead custom
//   fields `{{step<i>_subject}}` / `{{step<i>_body}}`; the call replaces the whole list),
//   `POST /campaigns/{id}/schedule`, `POST /campaigns/{id}/settings` (stop on reply, no open or click
//   tracking) and `POST /campaigns/{id}/email-accounts`. A new campaign is a draft; nothing is sent until
//   `POST /campaigns/{id}/status` with `START`. The idempotency marker goes into the name, and
//   `GET /campaigns/?name=` (contains, case-insensitive) finds a create whose answer was lost; the
//   campaign is then configured again from the spec kept for that marker.
// - Leads: `POST /campaigns/{id}/leads` (≤1000 per call) with `return_lead_ids` so each lead id is known;
//   leads Smartlead reports as already in this campaign (a retried add) count as added. A stop is
//   `POST /campaigns/{id}/leads/{lead_id}/pause`: no email goes out until that lead itself is resumed, and its replies
//   still arrive (Smartlead stops listening to a deleted lead). An erasure, and a lead that cannot be paused:
//   `DELETE /campaigns/{id}/leads/{lead_id}`, or `POST /leads/delete-from-campaigns` where the account has that one
//   switched off. 404 means already gone. A lead id not stored here is looked up with `GET /leads/?email=`.
// - Pause / resume: `POST /campaigns/{id}/status` with `PAUSED` / `START`.
// - Stats: `GET /campaigns/{id}/analytics` (counts come back as strings).
// - Events by polling (Smartlead's webhooks are signed, and the tool's `sequencers.smartlead` webhook
//   only triggers an early poll; a provider cannot register its own webhook URL, so the owner adds it in
//   Smartlead): sends from `GET /campaigns/{id}/statistics` (one row per email sent, from five minutes before the
//   newest one read), replies, bounces and unsubscribes from the same endpoint filtered by `email_status`,
//   reply text from `GET /campaigns/{id}/leads/{lead_id}/message-history`, and leads Smartlead stopped
//   from `GET /campaigns/{id}/leads?status=STOPPED`. 20 campaigns a call, in turn.
import { ZtrError, jsonApi, type JsonApi, type KeyValue, type ProviderCtx, type SequenceProspect, type SequenceSender } from '@ztr/sdk';
import { plainApi, storeKeys, type CampaignSpec, type VendorAdapter, type VendorEvent } from '../shared.js';

export const PROVIDER_ID = 'smartlead';
export const API_BASE = 'https://server.smartlead.ai/api/v1';
export const SMARTLEAD_EGRESS = ['server.smartlead.ai'] as const;
/** Leads per `POST /campaigns/{id}/leads` (the API takes up to 1000). */
export const ADD_CHUNK = 500;
/** Page size of the email account and campaign lead lists (their maximum). */
export const PAGE = 100;
/** Page size of the statistics feed. */
export const STATS_PAGE = 500;
/** Statistics pages per campaign in one poll. */
export const SENT_PAGES = 4;
/** Pages per campaign and filter in one sweep (replies, bounces, unsubscribes, stopped leads). */
export const SWEEP_PAGES = 5;
/** Campaigns this tool watches (newest first). */
export const MAX_WATCHED = 200;
/** Campaigns read in one call, in turn: Smartlead allows 200 requests a minute per account. */
export const BATCH = 20;
/** Sends are asked for from this long before the newest one: Smartlead may write a send down late. */
export const OVERLAP_MS = 5 * 60_000;
/** Smartlead's shortest gap between two emails of a campaign, in minutes. */
export const MIN_GAP = 3;
/** A sweep runs at most once per this many ms (one sync run calls `events` several times). */
export const SWEEP_EVERY_MS = 60_000;
/** Most email steps in one campaign (the statistics filter `email_sequence_number` runs 1 to 20). */
export const MAX_STEPS = 20;
const MAX_ACCOUNT_PAGES = 20;
const SKEW_MS = 5 * 60_000;

const UNREADABLE = 'Smartlead sent an answer this tool cannot read';

// ---- small helpers --------------------------------------------------------------------------

const WORDS = {
  name: 'Smartlead',
  // Smartlead answers 401 for a wrong key and for an ended plan.
  rejected: 'Smartlead did not accept this key, or the plan has ended. Check the plan in Smartlead, then copy the key again',
  noPlan: 'This Smartlead plan does not include sending from here. Choose a higher plan in Smartlead, then try again',
};

const api = (ctx: ProviderCtx): JsonApi =>
  plainApi(jsonApi(ctx, { base: API_BASE, auth: { type: 'header', name: 'x-api-key' }, label: 'Smartlead' }), WORDS);

const unreadable = (what: string): ZtrError => new ZtrError('unavailable', `${UNREADABLE} (${what})`, { reason: 'malformed_response' });

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
/** A number, or a numeric string (Smartlead returns database counts as strings); else 0. */
const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : 0;
};
/** An id Smartlead sends as a number (or a numeric string), as a string. */
const idOf = (v: unknown): string | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? String(v) : typeof v === 'string' && /^\d+$/.test(v) ? v : undefined;
const norm = (e: string): string => e.trim().toLowerCase();
const statusOf = (err: unknown): unknown => (err instanceof ZtrError ? (err.details as { status?: unknown } | undefined)?.status : undefined);

function array(body: unknown, what: string): Record<string, unknown>[] {
  if (!Array.isArray(body)) throw unreadable(what);
  return body.filter(isObj);
}

function dataRows(body: unknown, what: string): Record<string, unknown>[] {
  if (!isObj(body) || !Array.isArray(body.data)) throw unreadable(what);
  return body.data.filter(isObj);
}

const keys = {
  campaigns: 'smartlead:campaigns',
  /** The campaign spec kept per idempotency marker, so a recovered create is configured again. */
  spec: (marker: string) => `smartlead:spec:${marker}`,
  configured: (campaignId: string) => `smartlead:configured:${campaignId}`,
  /** Core step indexes of a campaign in sequence order (Smartlead's `seq_number` k+1 → steps[k]). */
  steps: (campaignId: string) => `smartlead:steps:${campaignId}`,
  lead: (campaignId: string, ref: string) => `smartlead:lead:${campaignId}:${ref}`,
  /** A person whose sequence ended at Smartlead (reply, bounce, unsubscribe): a later stop is not news. */
  ended: (campaignId: string, email: string) => `smartlead:ended:${campaignId}:${norm(email)}`,
  /** A reply's text, per person (so an erasure finds it by campaign and email). */
  reply: (campaignId: string, email: string, statsId: string) => `smartlead:reply:${campaignId}:${norm(email)}:${statsId}`,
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

// ---- campaign configuration -------------------------------------------------------------------

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

const minutesOf = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/**
 * Smartlead's campaign schedule for the launch window (days 0..6, 0 = Sunday; 7 also Sunday); the fields stand at the
 * top level of the body. The daily cap becomes the minimum gap between emails, so the window holds at most `dailyCap`
 * sends: Smartlead caps only the new leads of a day (`max_new_leads_per_day`), not all emails.
 */
export function toSchedule(window: CampaignSpec['window'], dailyCap: number): Record<string, unknown> {
  if (!HHMM.test(window.start) || !HHMM.test(window.end)) throw new ZtrError('invalid_input', 'the sending window needs times as HH:MM');
  if (minutesOf(window.end) <= minutesOf(window.start)) throw new ZtrError('invalid_input', 'the sending window must end after it starts');
  const days = [...new Set(window.days.map((d) => (d === 7 ? 0 : d)))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b);
  if (days.length === 0) throw new ZtrError('invalid_input', 'the sending window needs at least one day');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: window.tz });
  } catch {
    throw new ZtrError('invalid_input', `unknown time zone: ${window.tz}`);
  }
  const span = minutesOf(window.end) - minutesOf(window.start);
  return {
    timezone: window.tz,
    days_of_the_week: days,
    start_hour: window.start,
    end_hour: window.end,
    min_time_btw_emails: Math.max(MIN_GAP, Math.ceil(span / Math.max(1, dailyCap))),
    max_new_leads_per_day: Math.max(1, dailyCap),
  };
}

/** The sequence: every subject and body only references the lead's own fields. */
export function toSequences(steps: CampaignSpec['steps']): Record<string, unknown>[] {
  const sorted = [...steps].sort((a, b) => a.index - b.index);
  return sorted.map((s, k) => ({
    id: null,
    seq_number: k + 1,
    subject: `{{${s.subjectField}}}`,
    email_body: `{{${s.bodyField}}}`,
    // Smartlead: days to wait before this step; core: wait after the previous one.
    seq_delay_details: { delay_in_days: k === 0 ? 0 : Math.max(0, Math.floor(s.waitDays)) },
  }));
}

/**
 * The campaign settings this tool always sets: stop on reply, no open or click tracking, and
 * Smartlead's unsubscribe option on every email (`add_unsubscribe_tag`, like Instantly's
 * unsubscribe header), so a recipient can always opt out and the opt-out comes back here.
 */
export const CAMPAIGN_SETTINGS = {
  track_settings: ['DONT_TRACK_EMAIL_OPEN', 'DONT_TRACK_LINK_CLICK'],
  stop_lead_settings: 'REPLY_TO_AN_EMAIL',
  add_unsubscribe_tag: true,
  send_as_plain_text: false,
  follow_up_percentage: 100,
} as const;

/** Configures a campaign from its spec; every call is safe to repeat. */
async function configure(ctx: ProviderCtx, campaignId: string, spec: CampaignSpec, accountIds: number[]): Promise<void> {
  const client = api(ctx);
  const c = encodeURIComponent(campaignId);
  await client.post(`/campaigns/${c}/sequences`, { sequences: toSequences(spec.steps) });
  await client.post(`/campaigns/${c}/schedule`, toSchedule(spec.window, spec.dailyCap));
  await client.post(`/campaigns/${c}/settings`, CAMPAIGN_SETTINGS);
  await client.post(`/campaigns/${c}/email-accounts`, { email_account_ids: accountIds });
  await ctx.store.set(keys.steps(campaignId), [...spec.steps].sort((a, b) => a.index - b.index).map((s) => s.index));
  await ctx.store.set(keys.configured(campaignId), true);
}

// ---- copy -------------------------------------------------------------------------------------

const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * The value of a body field as Smartlead sends it: Smartlead bodies are HTML, so the reviewed plain text
 * is escaped and its line breaks become `<br>`. The words are unchanged. Subjects travel as they are.
 */
export const bodyAsHtml = (text: string): string => escapeHtml(text.replace(/\r\n?/g, '\n')).replace(/\n/g, '<br>');

// ---- senders ----------------------------------------------------------------------------------

interface Account {
  id: string;
  address: string;
  state: SequenceSender['state'];
  dailyLimit: number;
}

function senderState(a: Record<string, unknown>): SequenceSender['state'] {
  if (a.is_smtp_success === false || a.is_imap_success === false) return 'disconnected';
  if (isObj(a.warmup_details) && a.warmup_details.status === 'PAUSED' && str(a.warmup_details.blocked_reason)) return 'paused';
  return 'ok';
}

async function listAccounts(ctx: ProviderCtx, limit = PAGE, pages = MAX_ACCOUNT_PAGES): Promise<Account[]> {
  const client = api(ctx);
  const out: Account[] = [];
  for (let page = 0; page < pages; page++) {
    const rows = array(await client.get('/email-accounts/', { query: { offset: page * limit, limit } }), 'email accounts');
    for (const a of rows) {
      const id = idOf(a.id);
      const address = str(a.from_email);
      if (!id || !address) continue;
      out.push({ id, address, state: senderState(a), dailyLimit: Math.max(0, Math.floor(num(a.message_per_day))) });
    }
    if (rows.length < limit) break;
  }
  return out;
}

// ---- leads ------------------------------------------------------------------------------------

function toLead(p: SequenceProspect): Record<string, unknown> {
  const fields: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.fields)) fields[k] = k.endsWith('_body') ? bodyAsHtml(v) : v;
  fields.ztr_ref = p.externalRef;
  return {
    email: p.email,
    ...(p.firstName ? { first_name: p.firstName } : {}),
    ...(p.lastName ? { last_name: p.lastName } : {}),
    ...(p.company ? { company_name: p.company } : {}),
    custom_fields: fields,
  };
}

/**
 * Email → lead id from one group of `emailToLeadIdMap` (an `{ email: id }` object, or an array of
 * `{ email, id }`; the reference names the groups but not their exact form).
 */
function idMap(group: unknown, into: Map<string, string>): void {
  if (Array.isArray(group)) {
    for (const g of group) {
      if (!isObj(g)) continue;
      const email = str(g.email);
      const id = idOf(g.id) ?? idOf(g.lead_id);
      if (email && id) into.set(norm(email), id);
    }
  } else if (isObj(group)) {
    for (const [email, v] of Object.entries(group)) {
      const id = idOf(v) ?? (isObj(v) ? (idOf(v.id) ?? idOf(v.lead_id)) : undefined);
      if (id) into.set(norm(email), id);
    }
  }
}

function emailList(v: unknown): Set<string> {
  const out = new Set<string>();
  if (Array.isArray(v)) for (const e of v) if (typeof e === 'string') out.add(norm(e));
  return out;
}

/** Why a lead was not added: from the per-email lists when Smartlead names it, else from the counts. */
function skipReasons(r: Record<string, unknown>): (email: string) => string {
  const invalid = emailList(r.invalid_emails);
  const blocked = emailList(r.blocked_emails);
  const counts: [string, unknown][] = [
    ['invalid_email', r.invalid_email_count],
    ['blocklisted', r.block_count],
    ['unsubscribed', Array.isArray(r.unsubscribed_leads) ? r.unsubscribed_leads.length : r.unsubscribed_leads],
    ['bounced_before', r.bounce_count],
    ['in_other_campaign', r.skipped_in_other_campaign_count],
    ['duplicate_email', r.duplicate_count],
  ];
  const nonzero = counts.filter(([, n]) => num(n) > 0);
  const fallback = r.is_lead_limit_exhausted === true ? 'lead_limit_reached' : nonzero.length === 1 ? nonzero[0]![0] : 'not_added';
  return (email) => (invalid.has(norm(email)) ? 'invalid_email' : blocked.has(norm(email)) ? 'blocklisted' : fallback);
}

/** The id of `email`'s lead in `campaignId` (`GET /leads/?email=`); undefined when not there. */
async function leadIdByEmail(client: JsonApi, campaignId: string, email: string): Promise<string | undefined> {
  const res = await client.get('/leads/', { query: { email } });
  if (!isObj(res)) throw unreadable('lead');
  const id = idOf(res.id);
  if (!id) return undefined;
  const inCampaigns = Array.isArray(res.lead_campaign_data) ? res.lead_campaign_data.filter(isObj) : [];
  return inCampaigns.some((c) => idOf(c.campaign_id) === campaignId) ? id : undefined;
}

// ---- events -----------------------------------------------------------------------------------

interface SentCursor {
  /** `sent_time` of the newest send seen. */
  ts: string | null;
  /** Stats id → `sent_time` of the sends seen in the last `OVERLAP_MS` before `ts` (the next read repeats them). */
  ids: Record<string, string>;
}

interface Cursor {
  sent: Record<string, SentCursor>;
  /** When the last sweep ran (ISO). */
  swept: string | null;
  /** The first campaign of the next batch. */
  from: number;
}

function parseCursor(raw: string | null): Cursor {
  if (!raw) return { sent: {}, swept: null, from: 0 };
  try {
    const c = JSON.parse(raw) as Partial<Cursor>;
    const sent: Record<string, SentCursor> = {};
    if (isObj(c.sent)) {
      for (const [id, v] of Object.entries(c.sent)) {
        if (!isObj(v)) continue;
        const ts = typeof v.ts === 'string' ? v.ts : null;
        // Cursors before 1.1.3 hold a list of the ids seen at `ts`.
        const ids = Array.isArray(v.ids) ? v.ids.map((x) => [String(x), ts]) : isObj(v.ids) ? Object.entries(v.ids) : [];
        sent[id] = { ts, ids: Object.fromEntries(ids.filter((x): x is [string, string] => typeof x[1] === 'string')) };
      }
    }
    return { sent, swept: typeof c.swept === 'string' ? c.swept : null, from: Number.isInteger(c.from) && c.from! > 0 ? c.from! : 0 };
  } catch {
    throw new ZtrError('invalid_input', 'the Smartlead sync cursor is unreadable');
  }
}

/** Core's step index for Smartlead's 1-based `sequence_number`; undefined when unknown. */
async function stepFor(store: KeyValue, campaignId: string, seq: unknown): Promise<number | undefined> {
  const n = num(seq);
  if (!Number.isInteger(n) || n < 1) return undefined;
  const map = await store.get(keys.steps(campaignId));
  if (Array.isArray(map)) {
    const s = map[n - 1];
    return typeof s === 'number' ? s : undefined;
  }
  return n - 1;
}

async function statistics(client: JsonApi, campaignId: string, query: Record<string, string | number>, pages: number): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (let page = 0; page < pages; page++) {
    const rows = dataRows(
      await client.get(`/campaigns/${encodeURIComponent(campaignId)}/statistics`, { query: { ...query, offset: page * STATS_PAGE, limit: STATS_PAGE } }),
      'statistics',
    );
    out.push(...rows);
    if (rows.length < STATS_PAGE) break;
  }
  return out;
}

/** Sends of one campaign after its cursor; returns the events and the new cursor. */
async function pollSends(ctx: ProviderCtx, client: JsonApi, c: Watched, cur: SentCursor): Promise<{ events: VendorEvent[]; cursor: SentCursor }> {
  const since = new Date(cur.ts ? Date.parse(cur.ts) - OVERLAP_MS : Date.parse(c.at) - SKEW_MS).toISOString();
  const rows = await statistics(client, c.id, { sent_time_start_date: since }, SENT_PAGES);
  let ts = cur.ts;
  const ids = { ...cur.ids };
  const events: VendorEvent[] = [];
  for (const r of rows) {
    const statsId = idOf(r.stats_id) ?? str(r.stats_id);
    const sent = str(r.sent_time);
    const email = str(r.lead_email);
    if (!statsId || !sent || !email) throw unreadable('statistics row without stats_id, sent_time or lead_email');
    if (ids[statsId]) continue;
    ids[statsId] = sent;
    if (ts === null || Date.parse(sent) > Date.parse(ts)) ts = sent;
    const stepIndex = await stepFor(ctx.store, c.id, r.sequence_number);
    events.push({ id: `stat:${statsId}:sent`, kind: 'sent', at: sent, campaignId: c.id, email, ...(stepIndex !== undefined ? { stepIndex } : {}) });
  }
  // A full read with nothing new: step past it.
  if (rows.length >= STATS_PAGE * SENT_PAGES && events.length === 0 && ts !== null) ts = new Date(Date.parse(ts) + OVERLAP_MS).toISOString();
  const keep = ts === null ? 0 : Date.parse(ts) - OVERLAP_MS;
  return { events, cursor: { ts, ids: Object.fromEntries(Object.entries(ids).filter(([, at]) => Date.parse(at) >= keep)) } };
}

/** What was read of the replies to one email of ours. */
interface ReplyEntry {
  /** Smartlead's `reply_time` when they were read. */
  at?: string;
  /** Message ids (or times) already handed on. */
  done: string[];
  /** The replies of the last read, repeated until there is a newer one (the sync applies an event id once). */
  last: { id: string; at?: string; message?: NonNullable<VendorEvent['message']> }[];
}

/**
 * The replies to one email of ours, with their words from the lead's message history. The history is read again only
 * when `reply_time` changed, which is a further reply: it gets its own event id.
 */
async function repliesTo(ctx: ProviderCtx, client: JsonApi, campaignId: string, statsId: string, email: string, replyTime: string | undefined): Promise<ReplyEntry['last']> {
  const key = keys.reply(campaignId, email, statsId);
  const first = `stat:${statsId}:replied`;
  const kept = await ctx.store.get(key);
  let prior: ReplyEntry | undefined;
  if (isObj(kept)) {
    // Entries before 1.1.3 are the message itself.
    prior = Array.isArray(kept.last)
      ? (kept as unknown as ReplyEntry)
      : { ...(replyTime ? { at: replyTime } : {}), done: str(kept.messageId) ? [kept.messageId as string] : [], last: [{ id: first, message: kept as NonNullable<VendorEvent['message']> }] };
    if (!replyTime || prior.at === replyTime) {
      if (!Array.isArray(kept.last)) await ctx.store.set(key, prior);
      return prior.last;
    }
  }
  const leadId = (await storedLeadId(ctx.store, campaignId, email)) ?? (await leadIdByEmail(client, campaignId, email));
  if (!leadId) return prior?.last ?? [{ id: first }];
  const res = await client.get(`/campaigns/${encodeURIComponent(campaignId)}/leads/${encodeURIComponent(leadId)}/message-history`);
  if (!isObj(res) || !Array.isArray(res.history)) throw unreadable('message history');
  const all = res.history.filter((h): h is Record<string, unknown> => isObj(h) && h.type === 'REPLY');
  const toThis = all.filter((h) => String(h.stats_id) === statsId);
  const done = prior?.done ?? [];
  const mark = (h: Record<string, unknown>): string => str(h.message_id) ?? str(h.time) ?? '';
  const news = (toThis.length > 0 ? toThis : all.slice(-1)).filter((h) => !done.includes(mark(h)));
  // The history is behind the statistics: a first reply counts without its words, a further one waits.
  if (news.length === 0) return prior?.last ?? [{ id: first }];
  const last = news.map((h, k) => {
    const subject = str(h.subject);
    const html = str(h.email_body);
    const messageId = str(h.message_id);
    const at = news.length === 1 ? (replyTime ?? str(h.time)) : (str(h.time) ?? replyTime);
    return {
      id: !prior && k === 0 ? first : `${first}:${at ?? mark(h)}`,
      ...(at ? { at } : {}),
      message: { ...(subject ? { subject } : {}), ...(html ? { html } : {}), ...(messageId ? { messageId } : {}) },
    };
  });
  await ctx.store.set(key, { ...(replyTime ? { at: replyTime } : {}), done: [...done, ...news.map(mark)], last } satisfies ReplyEntry);
  return last;
}

/** The lead id kept when the lead was added (ledger email → ref → lead id). */
async function storedLeadId(store: KeyValue, campaignId: string, email: string): Promise<string | undefined> {
  const ref = await store.get(storeKeys.email(campaignId, email));
  if (typeof ref !== 'string') return undefined;
  const id = await store.get(keys.lead(campaignId, ref));
  return typeof id === 'string' ? id : undefined;
}

/** Replies, bounces, unsubscribes and leads Smartlead stopped, for one campaign. */
async function sweep(ctx: ProviderCtx, client: JsonApi, c: Watched, now: string): Promise<VendorEvent[]> {
  const out: VendorEvent[] = [];
  const end = async (email: string) => ctx.store.set(keys.ended(c.id, email), true);
  // Smartlead goes on listing a person who was erased here: nothing about them is read or kept again.
  const known = async (email: string) => typeof (await ctx.store.get(storeKeys.email(c.id, email))) === 'string';

  for (const r of await statistics(client, c.id, { email_status: 'replied' }, SWEEP_PAGES)) {
    const statsId = idOf(r.stats_id) ?? str(r.stats_id);
    const email = str(r.lead_email);
    if (!statsId || !email || r.ignore_reply === true || !(await known(email))) continue;
    const stepIndex = await stepFor(ctx.store, c.id, r.sequence_number);
    for (const reply of await repliesTo(ctx, client, c.id, statsId, email, str(r.reply_time))) {
      out.push({
        id: reply.id,
        kind: 'replied',
        at: reply.at ?? str(r.reply_time) ?? now,
        campaignId: c.id,
        email,
        ...(stepIndex !== undefined ? { stepIndex } : {}),
        ...(reply.message ? { message: reply.message } : {}),
      });
    }
    await end(email);
  }

  for (const r of await statistics(client, c.id, { email_status: 'bounced' }, SWEEP_PAGES)) {
    const statsId = idOf(r.stats_id) ?? str(r.stats_id);
    const email = str(r.lead_email);
    if (!statsId || !email || !(await known(email))) continue;
    const stepIndex = await stepFor(ctx.store, c.id, r.sequence_number);
    // A bounce from the sending mailbox is not the recipient's address failing: the step failed.
    const kind: VendorEvent['kind'] = r.sender_bounce === true ? 'failed' : 'bounced';
    out.push({ id: `stat:${statsId}:${kind}`, kind, at: str(r.sent_time) ?? now, campaignId: c.id, email, ...(stepIndex !== undefined ? { stepIndex } : {}) });
    await end(email);
  }

  for (const r of await statistics(client, c.id, { email_status: 'unsubscribed' }, SWEEP_PAGES)) {
    const email = str(r.lead_email);
    if (!email || !(await known(email))) continue;
    out.push({ id: `unsub:${c.id}:${norm(email)}`, kind: 'unsubscribed', at: str(r.sent_time) ?? now, campaignId: c.id, email });
    await end(email);
  }

  for (let page = 0; page < SWEEP_PAGES; page++) {
    const rows = dataRows(
      await client.get(`/campaigns/${encodeURIComponent(c.id)}/leads`, { query: { status: 'STOPPED', offset: page * PAGE, limit: PAGE } }),
      'campaign leads',
    );
    for (const row of rows) {
      const lead = isObj(row.lead) ? row.lead : {};
      const id = idOf(lead.id);
      const email = str(lead.email);
      if (!id || !email) continue;
      if ((await ctx.store.get(keys.ended(c.id, email))) === true) continue;
      const ref = isObj(lead.custom_fields) ? str(lead.custom_fields.ztr_ref) : undefined;
      out.push({ id: `lead:${id}:stopped`, kind: 'stopped', at: now, campaignId: c.id, email, ...(ref ? { externalRef: ref } : {}) });
    }
    if (rows.length < PAGE) break;
  }
  return out;
}

async function pollEvents(ctx: ProviderCtx, o: { cursor: string | null; limit: number }): Promise<{ events: VendorEvent[]; cursor: string }> {
  void o.limit;
  const cur = parseCursor(o.cursor);
  const campaigns = await watched(ctx.store);
  if (campaigns.length === 0) return { events: [], cursor: JSON.stringify(cur) };
  const client = api(ctx);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const events: VendorEvent[] = [];
  const sent: Record<string, SentCursor> = {};
  for (const c of campaigns) if (cur.sent[c.id]) sent[c.id] = cur.sent[c.id]!;
  const first = cur.from < campaigns.length ? cur.from : 0;
  const batch = campaigns.slice(first, first + BATCH);
  const sweeping = !cur.swept || nowMs - Date.parse(cur.swept) >= SWEEP_EVERY_MS;
  for (const c of batch) {
    try {
      const res = await pollSends(ctx, client, c, sent[c.id] ?? { ts: null, ids: {} });
      const states = sweeping ? await sweep(ctx, client, c, now) : [];
      events.push(...res.events, ...states);
      sent[c.id] = res.cursor;
    } catch (err) {
      // A campaign deleted at Smartlead must not hold up the others.
      if (!(err instanceof ZtrError && err.code === 'not_found')) throw err;
    }
  }
  // The next batch only after a sweep, so that every campaign's replies are read in its turn.
  const from = !sweeping ? first : first + BATCH < campaigns.length ? first + BATCH : 0;
  return { events, cursor: JSON.stringify({ sent, swept: sweeping ? now : cur.swept, from } satisfies Cursor) };
}

// ---- the adapter ------------------------------------------------------------------------------

/** Smartlead account ids for the launch's senders (ids, or addresses of the account's mailboxes). */
async function accountIdsFor(ctx: ProviderCtx, senderIds: string[]): Promise<number[]> {
  const accounts = await listAccounts(ctx);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const byAddress = new Map(accounts.map((a) => [norm(a.address), a]));
  const missing: string[] = [];
  const ids: number[] = [];
  for (const s of senderIds) {
    const a = byId.get(s) ?? byAddress.get(norm(s));
    if (!a) missing.push(s);
    else if (!ids.includes(Number(a.id))) ids.push(Number(a.id));
  }
  if (missing.length) throw new ZtrError('invalid_input', `not a mailbox in this Smartlead account: ${missing.join(', ')}`, { reason: 'unknown_sender' });
  return ids;
}

export function createSmartleadAdapter(): VendorAdapter {
  return {
    id: PROVIDER_ID,
    name: 'Smartlead',
    supportedSteps: ['email', 'wait'],
    maxSteps: MAX_STEPS,
    addChunk: ADD_CHUNK,
    personKeys: (campaignId, ref) => ({
      keys: [keys.lead(campaignId, ref.externalRef), keys.ended(campaignId, ref.email)],
      prefixes: [`smartlead:reply:${campaignId}:${norm(ref.email)}:`],
    }),

    async check(ctx: ProviderCtx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the Smartlead API key is not set' };
      try {
        await listAccounts(ctx, 1, 1);
        return { ok: true };
      } catch (err) {
        if (!(err instanceof ZtrError)) throw err;
        return { ok: false, message: err.message };
      }
    },

    async senders(ctx) {
      return (await listAccounts(ctx)).map((a) => ({ id: a.id, address: a.address, state: a.state, dailyLimit: a.dailyLimit }));
    },

    async createCampaign(ctx, spec) {
      if (spec.steps.length === 0) throw new ZtrError('invalid_input', 'a campaign needs at least one email step');
      if (!(Number.isInteger(spec.dailyCap) && spec.dailyCap >= 1)) throw new ZtrError('invalid_input', 'the daily cap must be a whole number of at least 1');
      if (spec.senderIds.length === 0) throw new ZtrError('invalid_input', 'pick at least one Smartlead mailbox to send from');
      toSchedule(spec.window, spec.dailyCap);
      const accountIds = await accountIdsFor(ctx, spec.senderIds);
      // Kept before the create, so a create whose answer is lost is configured when it is found again.
      await ctx.store.set(keys.spec(spec.marker), { spec, accountIds });
      const created = await api(ctx).post('/campaigns/create', { name: `${spec.name.slice(0, 200)} [${spec.marker}]` });
      const id = isObj(created) ? idOf(created.id) : undefined;
      if (!id) throw unreadable('campaign without id');
      await watch(ctx.store, id, new Date().toISOString());
      await configure(ctx, id, spec, accountIds);
      return { campaignId: id };
    },

    async findCampaignByMarker(ctx, marker) {
      const rows = array(await api(ctx).get('/campaigns/', { query: { name: marker } }), 'campaigns');
      const hit = rows.find((c) => typeof c.name === 'string' && c.name.includes(marker));
      const id = hit ? idOf(hit.id) : undefined;
      if (!id) return null;
      await watch(ctx.store, id, str(hit?.created_at) ?? new Date().toISOString());
      if ((await ctx.store.get(keys.configured(id))) !== true) {
        const kept = await ctx.store.get(keys.spec(marker));
        if (!isObj(kept) || !isObj(kept.spec) || !Array.isArray(kept.accountIds)) {
          throw new ZtrError('outcome_unknown', 'a Smartlead campaign for this launch exists but its setup is unknown; check it in Smartlead', {
            reason: 'create_outcome_unknown',
          });
        }
        await configure(ctx, id, kept.spec as unknown as CampaignSpec, kept.accountIds as number[]);
      }
      return id;
    },

    async addProspects(ctx, campaignId, people) {
      if (people.length === 0) return { accepted: [], rejected: [] };
      const client = api(ctx);
      const res = await client.post(`/campaigns/${encodeURIComponent(campaignId)}/leads`, {
        lead_list: people.map(toLead),
        settings: {
          ignore_global_block_list: false,
          ignore_unsubscribe_list: false,
          ignore_community_bounce_list: false,
          // Core already decided who is in this launch; a person in another Smartlead campaign is still added.
          ignore_duplicate_leads_in_other_campaign: true,
          return_lead_ids: true,
        },
      });
      if (!isObj(res) || (res.ok !== true && res.ok !== false)) throw unreadable('lead import');
      const ids = new Map<string, string>();
      if (isObj(res.emailToLeadIdMap)) {
        idMap(res.emailToLeadIdMap.newlyAddedLeads, ids);
        idMap(res.emailToLeadIdMap.existingLeads, ids);
      }
      const reasonFor = skipReasons(res);
      const accepted: string[] = [];
      const rejected: { externalRef: string; reason: string }[] = [];
      for (const p of people) {
        // For a lead that is in neither group (or without the map), ask Smartlead whether it is in the campaign: a person
        // of another Smartlead campaign is named in a third group only.
        const leadId = ids.get(norm(p.email)) ?? (await leadIdByEmail(client, campaignId, p.email));
        if (!leadId) {
          rejected.push({ externalRef: p.externalRef, reason: reasonFor(p.email) });
          continue;
        }
        await ctx.store.set(keys.lead(campaignId, p.externalRef), leadId);
        accepted.push(p.externalRef);
      }
      return { accepted, rejected };
    },

    async removeProspect(ctx, campaignId, ref, o) {
      const client = api(ctx);
      const key = keys.lead(campaignId, ref.externalRef);
      let leadId = await ctx.store.get(key);
      if (typeof leadId !== 'string' && ref.email) leadId = await leadIdByEmail(client, campaignId, ref.email);
      if (typeof leadId !== 'string') return;
      const path = `/campaigns/${encodeURIComponent(campaignId)}/leads/${encodeURIComponent(leadId)}`;
      if (!o?.erase) {
        // A paused lead gets no email until that lead itself is resumed, and its replies still arrive; Smartlead stops
        // listening to a deleted one.
        try {
          await client.post(`${path}/pause`);
          return;
        } catch (err) {
          if (!(err instanceof ZtrError)) throw err;
          if (err.code === 'not_found') return; // already gone
          if (err.code !== 'invalid_input' && err.code !== 'conflict' && statusOf(err) !== 403) throw err;
          // It cannot be paused: delete it, so that nothing more is sent.
        }
      }
      try {
        await client.delete(path);
      } catch (err) {
        if (statusOf(err) === 403) {
          // Accounts whose leads are shared by all campaigns take the deletion here.
          await client.post('/leads/delete-from-campaigns', { lead_ids: [Number(leadId)], campaign_ids: [Number(campaignId)] });
          // 404: already gone. A 200 with a plain-text body (`success` / `skipped`): done.
        } else if (!(err instanceof ZtrError && (err.code === 'not_found' || (err.code === 'unavailable' && statusOf(err) === 200)))) throw err;
      }
      await ctx.store.delete(key);
    },

    async setState(ctx, campaignId, state) {
      await api(ctx).post(`/campaigns/${encodeURIComponent(campaignId)}/status`, { status: state === 'running' ? 'START' : 'PAUSED' });
    },

    events: (ctx, o) => pollEvents(ctx, o),

    async stats(ctx, campaignId) {
      const res = await api(ctx).get(`/campaigns/${encodeURIComponent(campaignId)}/analytics`);
      if (!isObj(res) || !('sent_count' in res)) throw unreadable('analytics');
      return {
        sent: num(res.sent_count),
        opened: num(res.open_count),
        clicked: num(res.click_count),
        replied: num(res.reply_count),
        bounced: num(res.bounce_count),
        unsubscribed: num(res.unsubscribed_count),
      };
    },
  };
}
