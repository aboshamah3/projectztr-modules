// The `instantly` sequencing provider (Instantly, API v2, https://api.instantly.ai). Only the vendor
// calls live here; idempotency per launch id, the frozen copy as custom fields, the ledger and event
// application are shared (../shared.ts). API reference read 2026-12-25:
// https://developer.instantly.ai/api-reference (endpoints named per function below).
//
// - Auth: `Authorization: Bearer <API key>` (API v2 keys carry scopes; the key needs accounts, campaigns,
//   leads and emails read/write). Errors through `jsonApi`: 401/403 invalid_credentials, 429 throttled
//   with `Retry-After` when sent, 402 (no paid plan) invalid_input, 5xx and unreadable bodies unavailable.
// - Senders: `GET /api/v2/accounts` (the workspace's connected mailboxes; the sender id is the address,
//   which is what a campaign's `email_list` takes).
// - Campaign: `POST /api/v2/campaigns` with one sequence whose steps reference only the per-lead
//   custom variables `{{step<i>_subject}}` / `{{step<i>_body}}`; created as a draft (Instantly does not
//   send until `POST /api/v2/campaigns/{id}/activate`). The idempotency marker goes into the name, and
//   `GET /api/v2/campaigns?search=` (matches names) finds a create whose answer was lost.
// - Leads: `POST /api/v2/leads/add` (up to 1000 per call, with Instantly's own `idempotency_key`);
//   `created_leads[].index` ties each created lead back to its input row. Leads Instantly reports as
//   already in the campaign (a retried add) are looked up with `POST /api/v2/leads/list` and count as
//   added. A stop: `DELETE /api/v2/leads/{id}` (a 404 means already gone); what the person writes later is still
//   kept, under "Others".
// - Pause / resume: `POST /api/v2/campaigns/{id}/pause` and `/activate`.
// - Stats: `GET /api/v2/campaigns/analytics?id=` (an array, even for one id).
// - Events by polling (Instantly's webhooks carry no signature and need its Hypergrowth plan, so none is
//   declared): sends and replies from `GET /api/v2/emails` (oldest first from the cursor's timestamp, `mode=emode_all`
//   so that "Others" is in it; `ue_type` 1 = sent from a campaign, 2 = received; a body cut in the list is read with
//   `GET /api/v2/emails/{id}`), bounces, unsubscribes and skipped leads from `POST /api/v2/leads/list` with the
//   `FILTER_VAL_*` filters, for the campaigns of this tool whose counts in `GET /api/v2/campaigns/analytics` changed.
//   Instantly's `step` on an email is an opaque string, so the step index of a send is counted here:
//   the n-th campaign send to a lead in a campaign is step n-1 (kept per email id, so a replay gives
//   the same answer).
import { createHash } from 'node:crypto';
import { ZtrError, jsonApi, type JsonApi, type KeyValue, type ProviderCtx, type SequenceProspect, type SequenceSender } from '@ztr/sdk';
import { plainApi, refForEmail, type CampaignSpec, type VendorAdapter, type VendorEvent } from '../shared.js';

export const PROVIDER_ID = 'instantly';
export const API_BASE = 'https://api.instantly.ai';
export const INSTANTLY_EGRESS = ['api.instantly.ai'] as const;
/** Leads per `POST /api/v2/leads/add` (the API takes up to 1000; smaller keeps one failure small). */
export const ADD_CHUNK = 500;
/** Page size of Instantly's list endpoints (their maximum). */
export const PAGE = 100;
/** Campaigns this tool watches (newest first). */
export const MAX_WATCHED = 200;
/** Email pages one call reads at most while they hold nothing of this tool's campaigns (Instantly allows 20 a minute). */
export const MAIL_PAGES = 5;
/** Newest campaigns searched for the person of a reply that names no campaign. */
export const LOOSE_CAMPAIGNS = 50;
/** Pages per campaign and filter in one lead sweep. */
export const SWEEP_PAGES = 5;
/** A lead sweep runs at most once per this many ms (one sync run calls `events` several times). */
export const SWEEP_EVERY_MS = 60_000;
/** Campaigns whose leads one sweep lists (those not listed for longest first): Instantly limits the rows a key reads. */
export const SWEEP_CAMPAIGNS = 20;
/** A campaign whose bounce and unsubscribe counts did not change is listed again after this long (for skipped leads). */
export const SWEEP_ANYWAY_MS = 60 * 60_000;
const MAX_ACCOUNT_PAGES = 20;
const SKEW_MS = 5 * 60_000;

const UNREADABLE = 'Instantly sent an answer this tool cannot read';

// ---- small helpers --------------------------------------------------------------------------

const WORDS = {
  name: 'Instantly',
  rejected: 'Instantly did not accept this key. Copy it again, or make a new one in Instantly',
  noPlan: 'This Instantly account has no paid plan, and sending from here needs one. Choose a plan in Instantly, then try again',
};

const api = (ctx: ProviderCtx): JsonApi => plainApi(jsonApi(ctx, { base: API_BASE, auth: { type: 'bearer' }, label: 'Instantly' }), WORDS);

const unreadable = (what: string): ZtrError => new ZtrError('unavailable', `${UNREADABLE} (${what})`, { reason: 'malformed_response' });

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function items(body: unknown, what: string): { items: Record<string, unknown>[]; next: string | undefined } {
  if (!isObj(body) || !Array.isArray(body.items)) throw unreadable(what);
  return { items: body.items.filter(isObj), next: str(body.next_starting_after) };
}

const keys = {
  campaigns: 'instantly:campaigns',
  lead: (campaignId: string, ref: string) => `instantly:lead:${campaignId}:${ref}`,
  sentStep: (emailId: string) => `instantly:sent:${emailId}`,
  sentCount: (campaignId: string, email: string) => `instantly:sentn:${campaignId}:${email.trim().toLowerCase()}`,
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

// ---- schedule ---------------------------------------------------------------------------------

/**
 * The time zones Instantly's campaign schedule accepts (`campaign_schedule.schedules[].timezone`, a
 * fixed list in the create-campaign reference, read 2026-12-25). It lacks many IANA names (for
 * example Europe/London, America/New_York, UTC), so `instantlyTimezone` picks a listed zone with the
 * same offsets.
 */
export const INSTANTLY_TIMEZONES: readonly string[] = [
  'Etc/GMT+12', 'Etc/GMT+11', 'Etc/GMT+10', 'America/Anchorage', 'America/Dawson', 'America/Creston', 'America/Chihuahua',
  'America/Boise', 'America/Belize', 'America/Chicago', 'America/Bahia_Banderas', 'America/Regina', 'America/Bogota',
  'America/Detroit', 'America/Indiana/Marengo', 'America/Caracas', 'America/Asuncion', 'America/Glace_Bay',
  'America/Campo_Grande', 'America/Anguilla', 'America/Santiago', 'America/St_Johns', 'America/Sao_Paulo',
  'America/Argentina/La_Rioja', 'America/Araguaina', 'America/Godthab', 'America/Montevideo', 'America/Bahia',
  'America/Noronha', 'America/Scoresbysund', 'Atlantic/Cape_Verde', 'Africa/Casablanca', 'America/Danmarkshavn',
  'Europe/Isle_of_Man', 'Atlantic/Canary', 'Africa/Abidjan', 'Arctic/Longyearbyen', 'Europe/Belgrade', 'Africa/Ceuta',
  'Europe/Sarajevo', 'Africa/Algiers', 'Africa/Windhoek', 'Asia/Nicosia', 'Asia/Beirut', 'Africa/Cairo', 'Asia/Damascus',
  'Europe/Bucharest', 'Africa/Blantyre', 'Europe/Helsinki', 'Europe/Istanbul', 'Asia/Jerusalem', 'Africa/Tripoli',
  'Asia/Amman', 'Asia/Baghdad', 'Europe/Kaliningrad', 'Asia/Aden', 'Africa/Addis_Ababa', 'Europe/Kirov', 'Europe/Astrakhan',
  'Asia/Tehran', 'Asia/Dubai', 'Asia/Baku', 'Indian/Mahe', 'Asia/Tbilisi', 'Asia/Yerevan', 'Asia/Kabul', 'Antarctica/Mawson',
  'Asia/Yekaterinburg', 'Asia/Karachi', 'Asia/Kolkata', 'Asia/Colombo', 'Asia/Kathmandu', 'Antarctica/Vostok', 'Asia/Dhaka',
  'Asia/Rangoon', 'Antarctica/Davis', 'Asia/Novokuznetsk', 'Asia/Hong_Kong', 'Asia/Krasnoyarsk', 'Asia/Brunei',
  'Australia/Perth', 'Asia/Taipei', 'Asia/Choibalsan', 'Asia/Irkutsk', 'Asia/Dili', 'Asia/Pyongyang', 'Australia/Adelaide',
  'Australia/Darwin', 'Australia/Brisbane', 'Australia/Melbourne', 'Antarctica/DumontDUrville', 'Australia/Currie',
  'Asia/Chita', 'Antarctica/Macquarie', 'Asia/Sakhalin', 'Pacific/Auckland', 'Etc/GMT-12', 'Pacific/Fiji', 'Asia/Anadyr',
  'Asia/Kamchatka', 'Etc/GMT-13', 'Pacific/Apia',
];

const UTC_NAMES: ReadonlySet<string> = new Set(['UTC', 'Etc/UTC', 'GMT', 'Etc/GMT', 'Etc/UCT', 'UCT', 'Etc/Universal', 'Etc/Zulu']);

/** Minutes east of UTC of `tz` at `at`; null for a zone this runtime does not know. */
function offsetMinutes(tz: string, at: Date): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(at);
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    const local = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
    return Math.round((local - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000);
  } catch {
    return null;
  }
}

/**
 * The Instantly zone for an IANA zone: itself when listed; else a listed zone with the same offset in
 * January and July (same daylight-saving behaviour); else one with the same offset now. Throws
 * `invalid_input` when none matches.
 */
export function instantlyTimezone(tz: string, now: Date = new Date()): string {
  if (INSTANTLY_TIMEZONES.includes(tz)) return tz;
  if (UTC_NAMES.has(tz)) return 'Africa/Abidjan';
  const y = now.getUTCFullYear();
  const probes = [new Date(Date.UTC(y, 0, 15, 12)), new Date(Date.UTC(y, 6, 15, 12))];
  const want = probes.map((d) => offsetMinutes(tz, d));
  if (want.some((o) => o === null)) throw new ZtrError('invalid_input', `unknown time zone: ${tz}`);
  const same = INSTANTLY_TIMEZONES.find((z) => probes.every((d, k) => offsetMinutes(z, d) === want[k]));
  if (same) return same;
  const nowOffset = offsetMinutes(tz, now);
  const close = INSTANTLY_TIMEZONES.find((z) => offsetMinutes(z, now) === nowOffset);
  if (close) return close;
  throw new ZtrError('invalid_input', `Instantly has no time zone matching ${tz}`, { reason: 'timezone_unsupported' });
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Instantly's `campaign_schedule` for the launch window (day keys "0".."6", 0 = Sunday; 7 also Sunday). */
export function toSchedule(window: CampaignSpec['window'], now: Date = new Date()): Record<string, unknown> {
  if (!HHMM.test(window.start) || !HHMM.test(window.end)) throw new ZtrError('invalid_input', 'the sending window needs times as HH:MM');
  const on = new Set(window.days.map((d) => (d === 7 ? 0 : d)));
  if (![...on].some((d) => d >= 0 && d <= 6)) throw new ZtrError('invalid_input', 'the sending window needs at least one day');
  const days: Record<string, boolean> = {};
  for (let d = 0; d <= 6; d++) days[String(d)] = on.has(d);
  return {
    schedules: [{ name: 'Sending window', timing: { from: window.start, to: window.end }, days, timezone: instantlyTimezone(window.tz, now) }],
  };
}

// ---- copy -------------------------------------------------------------------------------------

const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * The value of a body field as Instantly sends it: Instantly bodies are HTML ("use <br/> for line
 * breaks"), so the reviewed plain text is escaped and its line breaks become `<br/>`. The words are
 * unchanged. Subjects travel as they are.
 */
export const bodyAsHtml = (text: string): string => escapeHtml(text.replace(/\r\n?/g, '\n')).replace(/\n/g, '<br/>');

/** The sequence steps of a campaign: every subject and body only references the lead's own fields. */
export function toSequence(steps: CampaignSpec['steps']): Record<string, unknown>[] {
  const sorted = [...steps].sort((a, b) => a.index - b.index);
  return [
    {
      steps: sorted.map((s, k) => ({
        type: 'email',
        // Instantly: "delay before the next email"; core: wait after the previous one.
        delay: sorted[k + 1]?.waitDays ?? 0,
        delay_unit: 'days',
        variants: [{ subject: `{{${s.subjectField}}}`, body: `{{${s.bodyField}}}` }],
      })),
    },
  ];
}

// ---- senders ----------------------------------------------------------------------------------

function senderState(a: Record<string, unknown>): SequenceSender['state'] {
  if (a.setup_pending === true) return 'disconnected';
  switch (a.status) {
    case 1:
      return 'ok';
    case 2:
    case 3:
      return 'paused';
    default:
      return 'disconnected';
  }
}

async function listSenders(ctx: ProviderCtx): Promise<SequenceSender[]> {
  const client = api(ctx);
  const out: SequenceSender[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_ACCOUNT_PAGES; page++) {
    const res = items(await client.get('/api/v2/accounts', { query: { limit: PAGE, starting_after: after } }), 'accounts');
    for (const a of res.items) {
      const address = str(a.email);
      if (!address) continue;
      out.push({ id: address, address, state: senderState(a), dailyLimit: Math.max(0, Math.floor(num(a.daily_limit))) });
    }
    if (!res.next || res.items.length < PAGE) break;
    after = res.next;
  }
  return out;
}

// ---- leads ------------------------------------------------------------------------------------

/** Instantly's own idempotency key for one add call: stable for the same campaign and people. */
export function addKey(campaignId: string, people: SequenceProspect[]): string {
  const h = createHash('sha256').update(campaignId);
  for (const p of [...people].sort((a, b) => a.externalRef.localeCompare(b.externalRef))) h.update(`\n${p.externalRef}`);
  return `ztr-${h.digest('hex')}`;
}

function toLead(p: SequenceProspect): Record<string, unknown> {
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.fields)) vars[k] = k.endsWith('_body') ? bodyAsHtml(v) : v;
  vars.ztr_ref = p.externalRef;
  return {
    email: p.email,
    ...(p.firstName ? { first_name: p.firstName } : {}),
    ...(p.lastName ? { last_name: p.lastName } : {}),
    ...(p.company ? { company_name: p.company } : {}),
    custom_variables: vars,
  };
}

/** The reason for leads Instantly did not create, from the counts it returns (it names no lead). */
function skipReason(r: Record<string, unknown>): string {
  const counts: [string, unknown][] = [
    ['blocklisted', r.in_blocklist],
    ['invalid_email', r.invalid_email_count],
    ['duplicate_email', r.duplicate_email_count],
    ['skipped', r.skipped_count],
  ];
  const nonzero = counts.filter(([, n]) => num(n) > 0);
  return nonzero.length === 1 ? nonzero[0]![0] : 'not_added';
}

async function findLeads(client: JsonApi, campaignId: string, emails: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (let at = 0; at < emails.length; at += PAGE) {
    const res = items(await client.post('/api/v2/leads/list', { campaign: campaignId, contacts: emails.slice(at, at + PAGE), limit: PAGE }), 'leads');
    for (const l of res.items) {
      const id = str(l.id);
      const email = str(l.email);
      if (id && email && (l.campaign === undefined || l.campaign === null || l.campaign === campaignId)) found.set(email.trim().toLowerCase(), id);
    }
  }
  return found;
}

// ---- events -----------------------------------------------------------------------------------

interface Cursor {
  /** `timestamp_created` of the newest email seen. */
  ts: string | null;
  /** Ids of the emails seen at exactly `ts` (the next page starts at `ts` inclusive). */
  ids: string[];
  /** When the last lead sweep ran (ISO). */
  swept: string | null;
  /** Per campaign: its bounce and unsubscribe counts when its leads were last listed, and when that was. */
  leads: Record<string, { n?: string; at: string }>;
}

function parseCursor(raw: string | null): Cursor {
  if (!raw) return { ts: null, ids: [], swept: null, leads: {} };
  try {
    const c = JSON.parse(raw) as Partial<Cursor>;
    return {
      ts: typeof c.ts === 'string' ? c.ts : null,
      ids: Array.isArray(c.ids) ? c.ids.filter((x): x is string => typeof x === 'string') : [],
      swept: typeof c.swept === 'string' ? c.swept : null,
      leads: isObj(c.leads) ? (c.leads as Cursor['leads']) : {},
    };
  } catch {
    throw new ZtrError('invalid_input', 'the Instantly sync cursor is unreadable');
  }
}

/** The step index of a campaign send: the n-th send to this lead in this campaign is step n-1. */
async function stepOfSend(store: KeyValue, emailId: string, campaignId: string, lead: string): Promise<number> {
  const known = await store.get(keys.sentStep(emailId));
  if (typeof known === 'number') return known;
  const n = await store.get(keys.sentCount(campaignId, lead));
  const index = typeof n === 'number' ? n : 0;
  await store.set(keys.sentStep(emailId), index);
  await store.set(keys.sentCount(campaignId, lead), index + 1);
  return index;
}

async function lastStep(store: KeyValue, campaignId: string, lead: string): Promise<number | undefined> {
  const n = await store.get(keys.sentCount(campaignId, lead));
  return typeof n === 'number' && n > 0 ? n - 1 : undefined;
}

const SWEEPS: { filter: string; kind: VendorEvent['kind'] }[] = [
  { filter: 'FILTER_VAL_BOUNCED', kind: 'bounced' },
  { filter: 'FILTER_VAL_UNSUBSCRIBED', kind: 'unsubscribed' },
  { filter: 'FILTER_VAL_SKIPPED', kind: 'stopped' },
];

/** The leads of one campaign that bounced, unsubscribed or were skipped. */
async function sweepCampaign(client: JsonApi, c: Watched, now: string): Promise<VendorEvent[]> {
  const out: VendorEvent[] = [];
  for (const s of SWEEPS) {
    let after: string | undefined;
    for (let page = 0; page < SWEEP_PAGES; page++) {
      const res = items(
        await client.post('/api/v2/leads/list', { campaign: c.id, filter: s.filter, limit: PAGE, ...(after ? { starting_after: after } : {}) }),
        'leads',
      );
      for (const l of res.items) {
        const id = str(l.id);
        const email = str(l.email);
        if (!id || !email) continue;
        const ref = isObj(l.payload) ? str(l.payload.ztr_ref) : undefined;
        out.push({
          id: `lead:${id}:${s.kind}`,
          kind: s.kind,
          at: str(l.timestamp_updated) ?? now,
          campaignId: c.id,
          email,
          ...(ref ? { externalRef: ref } : {}),
        });
      }
      if (res.items.length < PAGE || !res.next) break;
      after = res.next;
    }
  }
  return out;
}

/** Lead states of the campaigns whose counts changed, or that were not listed for an hour. */
async function sweepLeads(client: JsonApi, campaigns: Watched[], before: Cursor['leads'], now: string): Promise<{ events: VendorEvent[]; leads: Cursor['leads'] }> {
  const res = await client.get('/api/v2/campaigns/analytics', { query: { exclude_total_leads_count: true } });
  if (!Array.isArray(res)) throw unreadable('analytics');
  const counts = new Map(res.filter(isObj).map((r) => [String(r.campaign_id), `${num(r.bounced_count)}:${num(r.unsubscribed_count)}`]));
  const leads: Cursor['leads'] = {};
  for (const c of campaigns) if (before[c.id]) leads[c.id] = before[c.id]!;
  const due = campaigns.filter((c) => {
    const last = leads[c.id];
    const n = counts.get(c.id);
    return !last || n === undefined || n !== last.n || Date.parse(now) - Date.parse(last.at) >= SWEEP_ANYWAY_MS;
  });
  due.sort((x, y) => (leads[x.id]?.at ?? '').localeCompare(leads[y.id]?.at ?? ''));
  const events: VendorEvent[] = [];
  for (const c of due.slice(0, SWEEP_CAMPAIGNS)) {
    try {
      events.push(...(await sweepCampaign(client, c, now)));
    } catch (err) {
      // A campaign deleted at Instantly must not hold up the others.
      if (!(err instanceof ZtrError && err.code === 'not_found')) throw err;
    }
    const n = counts.get(c.id);
    leads[c.id] = { ...(n !== undefined ? { n } : {}), at: now };
  }
  return { events, leads };
}

/** The words of a reply. A body that Instantly cut in the list is read in full; when that fails, the part that came is kept. */
async function replyMessage(client: JsonApi, id: string, e: Record<string, unknown>): Promise<VendorEvent['message']> {
  let body = isObj(e.body) ? e.body : {};
  if (str(e.body_fallback_reason)) {
    try {
      const full = await client.get(`/api/v2/emails/${encodeURIComponent(id)}`);
      if (isObj(full) && isObj(full.body) && (str(full.body.text) || str(full.body.html))) body = full.body;
    } catch (err) {
      if (!(err instanceof ZtrError)) throw err;
    }
  }
  const subject = str(e.subject);
  const text = str(body.text) ?? str(e.content_preview);
  const html = str(body.html);
  const messageId = str(e.message_id);
  return { ...(subject ? { subject } : {}), ...(text ? { text } : {}), ...(html ? { html } : {}), ...(messageId ? { messageId } : {}) };
}

/** The newest campaign of this tool that `email` is in, for a reply that Instantly ties to no campaign. */
async function campaignOf(store: KeyValue, campaigns: Watched[], email: string): Promise<string | undefined> {
  for (const c of campaigns.slice(0, LOOSE_CAMPAIGNS)) if (await refForEmail(store, c.id, email)) return c.id;
  return undefined;
}

async function pollEvents(ctx: ProviderCtx, o: { cursor: string | null; limit: number }): Promise<{ events: VendorEvent[]; cursor: string }> {
  const cur = parseCursor(o.cursor);
  const campaigns = await watched(ctx.store);
  if (campaigns.length === 0) return { events: [], cursor: JSON.stringify(cur) };
  const client = api(ctx);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const ours = new Set(campaigns.map((c) => c.id));
  const events: VendorEvent[] = [];

  // Sends and replies, oldest first from the cursor (or from the oldest campaign this tool made).
  // First poll: from the oldest watched campaign's creation, less a margin for clock skew.
  const start = new Date(Date.parse(campaigns.map((c) => c.at).sort()[0]!) - SKEW_MS).toISOString();
  let { ts, ids } = cur;
  let more = true;
  for (let page = 0; page < MAIL_PAGES && more && events.length === 0; page++) {
    const from = ts;
    const seen = new Set(from ? ids : []);
    // Instantly answers with emails created AFTER the time asked for: one millisecond earlier includes the cursor's
    // own instant, so ask for as many more as were already seen there.
    const since = from ? new Date(Date.parse(from) - 1).toISOString() : start;
    const limit = Math.min(PAGE, Math.max(1, o.limit) + seen.size);
    // `emode_all`: replies of people taken out of a campaign are kept under "Others", which the default leaves out.
    const res = items(await client.get('/api/v2/emails', { query: { sort_order: 'asc', mode: 'emode_all', min_timestamp_created: since, limit } }), 'emails');
    more = res.items.length >= limit;
    ids = [...seen];
    for (const e of res.items) {
      const id = str(e.id);
      const created = str(e.timestamp_created);
      if (!id || !created) throw unreadable('email without id or timestamp');
      if (created === from && seen.has(id)) continue;
      if (ts === null || created > ts) {
        ts = created;
        ids = [id];
      } else if (created === ts) ids.push(id);
      const received = e.ue_type === 2 && e.is_auto_reply !== 1;
      if (e.ue_type !== 1 && !received) continue;
      const lead = str(e.lead) ?? (received ? str(e.from_address_email) : undefined);
      if (!lead) continue;
      const campaignId = str(e.campaign_id) ?? (received ? await campaignOf(ctx.store, campaigns, lead) : undefined);
      if (!campaignId || !ours.has(campaignId)) continue;
      const at = str(e.timestamp_email) ?? created;
      if (received) {
        const stepIndex = await lastStep(ctx.store, campaignId, lead);
        const message = await replyMessage(client, id, e);
        events.push({ id: `email:${id}`, kind: 'replied', at, campaignId, email: lead, ...(stepIndex !== undefined ? { stepIndex } : {}), message });
      } else {
        const messageId = str(e.message_id);
        const stepIndex = await stepOfSend(ctx.store, id, campaignId, lead);
        events.push({ id: `email:${id}`, kind: 'sent', at, campaignId, email: lead, stepIndex, ...(messageId ? { message: { messageId } } : {}) });
      }
    }
    // A full page of emails all seen at the cursor's instant (more than a page share it): step past that
    // instant rather than ask for the same page forever.
    if (more && ts !== null && ts === from && ids.length === seen.size) {
      ts = new Date(Date.parse(ts) + 1).toISOString();
      ids = [];
    }
  }

  // Bounces, unsubscribes and skipped leads: Instantly keeps them as lead states, not emails.
  let { swept, leads } = cur;
  if (!swept || nowMs - Date.parse(swept) >= SWEEP_EVERY_MS) {
    try {
      const res = await sweepLeads(client, campaigns, leads, now);
      events.push(...res.events);
      leads = res.leads;
      swept = now;
    } catch (err) {
      // Emails read in this call are handed on first; the next call sweeps again and reports the error.
      if (!(err instanceof ZtrError) || (events.length === 0 && !more)) throw err;
    }
  }
  return { events, cursor: JSON.stringify({ ts, ids, swept, leads } satisfies Cursor) };
}

// ---- the adapter ------------------------------------------------------------------------------

export function createInstantlyAdapter(): VendorAdapter {
  return {
    id: PROVIDER_ID,
    name: 'Instantly',
    supportedSteps: ['email', 'wait'],
    addChunk: ADD_CHUNK,
    personKeys: (campaignId, ref) => ({ keys: [keys.lead(campaignId, ref.externalRef), keys.sentCount(campaignId, ref.email)] }),

    async check(ctx: ProviderCtx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the Instantly API key is not set' };
      try {
        items(await api(ctx).get('/api/v2/accounts', { query: { limit: 1 } }), 'accounts');
        return { ok: true };
      } catch (err) {
        if (!(err instanceof ZtrError)) throw err;
        return { ok: false, message: err.message };
      }
    },

    senders: (ctx) => listSenders(ctx),

    async createCampaign(ctx, spec) {
      if (spec.steps.length === 0) throw new ZtrError('invalid_input', 'a campaign needs at least one email step');
      if (!(Number.isInteger(spec.dailyCap) && spec.dailyCap >= 1)) throw new ZtrError('invalid_input', 'the daily cap must be a whole number of at least 1');
      if (spec.senderIds.length === 0) throw new ZtrError('invalid_input', 'pick at least one Instantly mailbox to send from');
      const schedule = toSchedule(spec.window);
      const known = new Set((await listSenders(ctx)).map((s) => s.address.toLowerCase()));
      const missing = spec.senderIds.filter((s) => !known.has(s.toLowerCase()));
      if (missing.length) throw new ZtrError('invalid_input', `not a mailbox in this Instantly workspace: ${missing.join(', ')}`, { reason: 'unknown_sender' });
      const created = await api(ctx).post('/api/v2/campaigns', {
        name: `${spec.name.slice(0, 200)} [${spec.marker}]`,
        campaign_schedule: schedule,
        sequences: toSequence(spec.steps),
        email_list: spec.senderIds,
        daily_limit: spec.dailyCap,
        stop_on_reply: true,
        text_only: false,
        open_tracking: false,
        link_tracking: false,
        insert_unsubscribe_header: true,
      });
      const id = isObj(created) ? str(created.id) : undefined;
      if (!id) throw unreadable('campaign without id');
      await watch(ctx.store, id, new Date().toISOString());
      return { campaignId: id };
    },

    async findCampaignByMarker(ctx, marker) {
      const res = items(await api(ctx).get('/api/v2/campaigns', { query: { search: marker, limit: PAGE } }), 'campaigns');
      const hit = res.items.find((c) => typeof c.name === 'string' && c.name.includes(marker));
      const id = hit ? str(hit.id) : undefined;
      if (id) await watch(ctx.store, id, str(hit?.timestamp_created) ?? new Date().toISOString());
      return id ?? null;
    },

    async addProspects(ctx, campaignId, people) {
      if (people.length === 0) return { accepted: [], rejected: [] };
      const client = api(ctx);
      const res = await client.post('/api/v2/leads/add', {
        campaign_id: campaignId,
        leads: people.map(toLead),
        skip_if_in_workspace: false,
        skip_if_in_campaign: false,
        idempotency_key: addKey(campaignId, people),
      });
      if (!isObj(res) || !Array.isArray(res.created_leads)) throw unreadable('lead import');
      const ids = new Map<number, string>();
      for (const c of res.created_leads) {
        if (!isObj(c) || typeof c.index !== 'number' || !str(c.id)) throw unreadable('created lead');
        ids.set(c.index, c.id as string);
      }
      // Leads already in this campaign (a retried import): find them, they count as added.
      const missing = people.filter((_, k) => !ids.has(k));
      const existing = missing.length > 0 && num(res.duplicated_leads) > 0 ? await findLeads(client, campaignId, missing.map((p) => p.email)) : new Map<string, string>();
      const reason = skipReason(res);
      const accepted: string[] = [];
      const rejected: { externalRef: string; reason: string }[] = [];
      for (const [k, p] of people.entries()) {
        const leadId = ids.get(k) ?? existing.get(p.email.trim().toLowerCase());
        if (!leadId) {
          rejected.push({ externalRef: p.externalRef, reason });
          continue;
        }
        await ctx.store.set(keys.lead(campaignId, p.externalRef), leadId);
        accepted.push(p.externalRef);
      }
      return { accepted, rejected };
    },

    async removeProspect(ctx, campaignId, ref) {
      const client = api(ctx);
      let leadId = await ctx.store.get(keys.lead(campaignId, ref.externalRef));
      if (typeof leadId !== 'string' && ref.email) leadId = (await findLeads(client, campaignId, [ref.email])).get(ref.email.trim().toLowerCase());
      if (typeof leadId !== 'string') return;
      try {
        await client.delete(`/api/v2/leads/${encodeURIComponent(leadId)}`);
      } catch (err) {
        if (!(err instanceof ZtrError && err.code === 'not_found')) throw err;
      }
      await ctx.store.delete(keys.lead(campaignId, ref.externalRef));
    },

    async setState(ctx, campaignId, state) {
      const path = `/api/v2/campaigns/${encodeURIComponent(campaignId)}/${state === 'running' ? 'activate' : 'pause'}`;
      await api(ctx).post(path);
    },

    events: (ctx, o) => pollEvents(ctx, o),

    async stats(ctx, campaignId) {
      const res = await api(ctx).get('/api/v2/campaigns/analytics', { query: { id: campaignId, exclude_total_leads_count: true } });
      if (!Array.isArray(res)) throw unreadable('analytics');
      const row = res.find((r) => isObj(r) && r.campaign_id === campaignId) as Record<string, unknown> | undefined;
      if (!row) return { sent: 0, opened: 0, clicked: 0, replied: 0, bounced: 0, unsubscribed: 0 };
      return {
        sent: num(row.emails_sent_count),
        opened: num(row.open_count),
        clicked: num(row.link_click_count),
        replied: num(row.reply_count),
        bounced: num(row.bounced_count),
        unsubscribed: num(row.unsubscribed_count),
      };
    },
  };
}
