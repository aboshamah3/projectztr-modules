// The `builtin-freebusy` provider (mode `api`, no vendor account). Capability: calendar.book@1.
// It reads the owner's busy times from the private iCal address of a Google or Microsoft calendar
// (the credential: Google "Secret address in iCal format", Outlook "Publish calendar" ICS link),
// and `link` returns a `mailto:` link to the owner offering the next free slots. The owner then
// records the agreed meeting with `booking.record`, which ends the campaign and moves the stage.
// Limits (documented in docs/tools/booking.md): times are read as UTC (TZID and floating times
// are taken as UTC), recurring events (RRULE) are not expanded, and nothing is written to the
// calendar. A real booking page on the B5/B6 mailbox accounts needs core seams (see the report).
import { ZtrError, httpError, type CalendarBook, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { MANUAL_PROVIDER, isUuid, isoTime, obj, readSettings, statusOf, str, type ParsedBooking, type Settings } from './common.js';

export const BUILTIN_ID = 'builtin-freebusy';
const LABEL = 'Calendar feed';
/** Hosts that serve private calendar feeds (must match the manifest's `egress`). */
export const FEED_HOSTS = ['calendar.google.com', 'outlook.office365.com', 'outlook.live.com'] as const;
const MAX_FEED_BYTES = 5 * 1024 * 1024;

export interface Busy {
  start: number;
  end: number;
}

/** The credential as a feed URL on an allowed host; never echoes the URL (it is a secret). */
function feedUrl(secret: string): URL {
  let u: URL;
  try {
    u = new URL(secret.trim());
  } catch {
    throw new ZtrError('invalid_credentials', 'This is not a calendar address: copy the private iCal link from your Google or Outlook calendar settings');
  }
  if (u.protocol === 'webcal:') u.protocol = 'https:';
  if (u.protocol !== 'https:' || !(FEED_HOSTS as readonly string[]).includes(u.hostname.toLowerCase())) {
    throw new ZtrError('invalid_credentials', `the calendar address must be an https link on ${FEED_HOSTS.join(', ')}`);
  }
  return u;
}

/** Fetches the iCal feed text through `ctx.fetch`. */
export async function fetchFeed(ctx: ProviderCtx): Promise<string> {
  const secret = await ctx.secret();
  if (!secret) throw new ZtrError('needs_key', 'the private calendar address is not set');
  const url = feedUrl(secret);
  let res: Response;
  try {
    res = await ctx.fetch(url, { headers: { accept: 'text/calendar' }, signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    if (err instanceof ZtrError) throw err;
    throw new ZtrError('unavailable', `${LABEL} GET failed (network error)`);
  }
  if (res.status >= 400) {
    await res.body?.cancel().catch(() => {});
    const err = httpError(LABEL, 'GET', res.status, res.headers.get('retry-after'));
    // Google and Microsoft answer 404 (or a refusal) for an address that was reset or unpublished.
    if ([401, 403, 404, 410].includes(statusOf(err) ?? res.status)) {
      throw new ZtrError('invalid_credentials', `The private calendar address does not work any more (HTTP ${res.status}): copy it again from your calendar settings and enter it here`, { status: res.status });
    }
    throw err;
  }
  const text = await res.text().catch(() => '');
  if (text.length > MAX_FEED_BYTES || !/^\s*BEGIN:VCALENDAR/.test(text)) {
    throw new ZtrError('unavailable', `${LABEL} returned something that is not a calendar`);
  }
  await ctx.usage({ costMicros: 0, units: 1, unit: 'request' });
  return text;
}

/** `20260105T090000Z`, `20260105T090000` (taken as UTC) or `20260105` (a whole day). */
function icsTime(v: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(v.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m;
  const t = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h ?? 0), Number(mi ?? 0), Number(s ?? 0));
  return Number.isNaN(t) ? null : t;
}

/** Busy intervals of an iCal feed: VEVENTs that are not cancelled and not marked free. */
export function parseBusy(ics: string): Busy[] {
  const lines = ics.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '').split(/\r?\n/);
  const out: Busy[] = [];
  let ev: Record<string, string> | null = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') ev = {};
    else if (line === 'END:VEVENT') {
      if (ev && ev.STATUS !== 'CANCELLED' && ev.TRANSP !== 'TRANSPARENT' && ev.DTSTART) {
        const start = icsTime(ev.DTSTART);
        const dateOnly = /^\d{8}$/.test(ev.DTSTART.trim());
        const end = ev.DTEND ? icsTime(ev.DTEND) : start === null ? null : start + (dateOnly ? 86_400_000 : 0);
        if (start !== null && end !== null && end >= start) out.push({ start, end });
      }
      ev = null;
    } else if (ev) {
      const i = line.indexOf(':');
      if (i <= 0) continue;
      const name = line.slice(0, i).split(';')[0]!.toUpperCase();
      if (name === 'DTSTART' || name === 'DTEND' || name === 'STATUS' || name === 'TRANSP') ev[name] = line.slice(i + 1).trim().toUpperCase();
    }
  }
  return out;
}

/** The next free working-hour slots (UTC, Monday to Friday), at most `max`. */
export function freeSlots(busy: Busy[], from: Date, s: Pick<Settings, 'builtinWorkdayStartHour' | 'builtinWorkdayEndHour' | 'builtinSlotMinutes' | 'builtinDays'>, max = 6): Busy[] {
  const step = s.builtinSlotMinutes * 60_000;
  const out: Busy[] = [];
  const day0 = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  for (let d = 0; d <= s.builtinDays && out.length < max; d++) {
    const day = day0 + d * 86_400_000;
    const wd = new Date(day).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    const end = day + s.builtinWorkdayEndHour * 3_600_000;
    for (let t = day + s.builtinWorkdayStartHour * 3_600_000; t + step <= end && out.length < max; t += step) {
      if (t < from.getTime()) continue;
      if (busy.some((b) => b.start < t + step && b.end > t)) continue;
      out.push({ start: t, end: t + step });
    }
  }
  return out;
}

const fmt = (t: number) =>
  new Date(t).toLocaleString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + ' UTC';

export async function builtinLink(ctx: ProviderCtx, i: { personId: string }, now: () => Date = () => new Date()): Promise<{ url: string }> {
  if (!isUuid(i.personId)) throw new ZtrError('invalid_input', 'personId must be a uuid');
  const s = readSettings(ctx.settings);
  if (!s.builtinReplyTo) throw new ZtrError('invalid_input', 'Enter the email address people should reply to (builtinReplyTo) in the settings of Meeting booking first');
  const from = new Date(Math.ceil((now().getTime() + 3_600_000) / 900_000) * 900_000);
  const slots = freeSlots(parseBusy(await fetchFeed(ctx)), from, s);
  if (slots.length === 0) throw new ZtrError('unavailable', 'There is no free time in your calendar in the coming days: offer more days or hours in the settings of Meeting booking');
  const body = `Hello,\n\nThese times suit me for a call (reply with the one you prefer):\n\n${slots.map((x) => `- ${fmt(x.start)}`).join('\n')}\n`;
  const url = `mailto:${encodeURIComponent(s.builtinReplyTo).replace('%40', '@')}?subject=${encodeURIComponent('Meeting request')}&body=${encodeURIComponent(body)}`;
  return { url };
}

/** A booking recorded by hand (`booking.record`): `{ personId, startsAt, endsAt, title? }`. */
export function parseManual(body: unknown): ParsedBooking {
  const b = obj(body);
  if (!b || !isUuid(b.personId)) throw new ZtrError('invalid_input', 'personId must be a uuid');
  const personId = (b.personId as string).toLowerCase();
  const startsAt = isoTime(b.startsAt, 'startsAt');
  const endsAt = isoTime(b.endsAt, 'endsAt');
  if (endsAt < startsAt) throw new ZtrError('invalid_input', 'endsAt is before startsAt');
  const title = str(b.title, 300);
  return { kind: 'booked', externalId: `${MANUAL_PROVIDER}:${personId}:${startsAt}`, personId, startsAt, endsAt, ...(title ? { title } : {}) };
}

export function createBuiltinProvider(): ProviderImpl {
  const cap: CalendarBook = {
    link: (ctx, i) => builtinLink(ctx, i),
    onBooked: async (_ctx, payload) => {
      const p = parseManual(payload);
      return { externalId: p.externalId, personId: p.personId!, startsAt: p.startsAt, endsAt: p.endsAt };
    },
  };
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the private calendar address is not set' };
      try {
        parseBusy(await fetchFeed(ctx));
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'calendar.book@1': cap },
  };
}
