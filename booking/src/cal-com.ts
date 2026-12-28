// The `cal-com` provider (mode `api`, recommended). Capability: calendar.book@1.
// API: Cal.com v2 (`https://api.cal.com/v2`, `Authorization: Bearer <API key>`). The booking link is
// the user's public page `https://cal.com/<username>[/<event slug>]` with the person id carried in
// `metadata[ztrPersonId]`; Cal.com returns that metadata in its webhook payload. Webhooks are
// signed with hmac-sha256 (`x-cal-signature-256`) and verified by core before the tool sees them.
import { ZtrError, jsonApi, type CalendarBook, type CalendarBooked, type JsonApi, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { DEAL_PARAM, PERSON_PARAM, isUuid, isoTime, obj, plain, readSettings, str, type ParsedBooking } from './common.js';

export const CAL_COM_ID = 'cal-com';
export const CAL_COM_API = 'https://api.cal.com/v2';
export const CAL_COM_PUBLIC = 'https://cal.com';
const LABEL = 'Cal.com';

/**
 * Whether a Cal.com booking webhook returns our deal reference (`metadata[ztrDealId]` on the link).
 * While this is false, links carry no deal reference and an incoming booking is matched to its deal
 * by the stored link and the invitee's email.
 */
export const webhookCarriesReference: boolean = false;

// `/v2/me`, the one endpoint used, takes no version; the date is the one Cal.com gives for bookings.
// Another endpoint needs its own (`/v2/event-types`: 2024-06-14).
export function calComClient(ctx: ProviderCtx): JsonApi {
  return jsonApi(ctx, { base: CAL_COM_API, auth: { type: 'bearer' }, label: LABEL, headers: { 'cal-api-version': '2024-08-13' } });
}

/**
 * The account's public username (`GET /v2/me`). `meter: false` for the health check, where core
 * refuses usage metering (a check that metered could never pass).
 */
export async function calComUsername(ctx: ProviderCtx, o: { meter?: boolean } = {}): Promise<string> {
  const body = await calComClient(ctx)
    .get<unknown>('/me')
    .catch((err: unknown) => {
      throw plain(err, LABEL, { name: 'API key', short: 'key', rights: '' });
    });
  const me = obj(obj(body)?.data);
  const username = me?.username;
  if (me && (username === null || username === '')) {
    throw new ZtrError('invalid_input', `Your ${LABEL} account has no username yet: choose one in your ${LABEL} profile, then try again`);
  }
  if (typeof username !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(username)) {
    throw new ZtrError('unavailable', `${LABEL} returned an unexpected response`);
  }
  if (o.meter !== false) await ctx.usage({ costMicros: 0, units: 1, unit: 'request' });
  return username;
}

export async function calComLink(
  ctx: ProviderCtx,
  i: { personId: string; dealId?: string },
  o: { carriesReference?: boolean } = {},
): Promise<{ url: string }> {
  if (!isUuid(i.personId)) throw new ZtrError('invalid_input', 'personId must be a uuid');
  const username = await calComUsername(ctx);
  const slug = readSettings(ctx.settings).calComEventSlug;
  const url = new URL(`${CAL_COM_PUBLIC}/${encodeURIComponent(username)}${slug ? `/${slug}` : ''}`);
  url.searchParams.set(`metadata[${PERSON_PARAM}]`, i.personId);
  if ((o.carriesReference ?? webhookCarriesReference) && isUuid(i.dealId)) url.searchParams.set(`metadata[${DEAL_PARAM}]`, i.dealId);
  return { url: url.href };
}

const TRIGGERS: Record<string, ParsedBooking['kind']> = {
  BOOKING_CREATED: 'booked',
  BOOKING_RESCHEDULED: 'rescheduled',
  BOOKING_CANCELLED: 'cancelled',
};

/**
 * Parses a Cal.com webhook body (`{ triggerEvent, payload: { uid, startTime, endTime, attendees,
 * metadata } }`). Null for an event the tool does not handle (ping, meeting ended, ...).
 */
export function parseCalCom(body: unknown, o: { readReference?: boolean } = {}): ParsedBooking | null {
  const b = obj(body);
  const trigger = typeof b?.triggerEvent === 'string' ? b.triggerEvent : null;
  const kind = trigger ? TRIGGERS[trigger] : undefined;
  if (!kind) return null;
  const p = obj(b!.payload);
  if (!p) throw new ZtrError('invalid_input', 'Cal.com payload is missing');
  const externalId = str(p.uid, 300);
  if (!externalId) throw new ZtrError('invalid_input', 'Cal.com payload has no booking uid');
  const attendee = Array.isArray(p.attendees) ? obj(p.attendees[0]) : null;
  const meta = obj(p.metadata);
  const personId = meta && isUuid(meta[PERSON_PARAM]) ? (meta[PERSON_PARAM] as string).toLowerCase() : undefined;
  // Our deal reference is read only while the flag says Cal.com returns it (F1).
  const dealId =
    (o.readReference ?? webhookCarriesReference) && meta && isUuid(meta[DEAL_PARAM]) ? (meta[DEAL_PARAM] as string).toLowerCase() : undefined;
  const previous = str(p.rescheduleUid, 300) ?? str(p.fromReschedule, 300);
  const email = str(attendee?.email, 320);
  const name = str(attendee?.name, 200);
  const title = str(p.title, 300);
  return {
    kind,
    externalId,
    ...(kind === 'rescheduled' && previous ? { previousExternalId: previous } : {}),
    ...(personId ? { personId } : {}),
    ...(dealId ? { dealId } : {}),
    startsAt: isoTime(p.startTime, 'startTime'),
    endsAt: isoTime(p.endTime, 'endTime'),
    ...(email ? { attendeeEmail: email } : {}),
    ...(name ? { attendeeName: name } : {}),
    ...(title ? { title } : {}),
  };
}

/** `calendar.book@1` `onBooked`: only booking (and reschedule) events are bookings. */
export function toBooked(p: ParsedBooking | null, label: string): CalendarBooked {
  if (!p || p.kind === 'cancelled') throw new ZtrError('invalid_input', `${label} payload is not a new booking`);
  return { externalId: p.externalId, ...(p.personId ? { personId: p.personId } : {}), startsAt: p.startsAt, endsAt: p.endsAt };
}

export function createCalComProvider(): ProviderImpl {
  const cap: CalendarBook = {
    link: calComLink,
    onBooked: async (_ctx, payload) => toBooked(parseCalCom(payload), LABEL),
  };
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: `the ${LABEL} API key is not set` };
      try {
        await calComUsername(ctx, { meter: false });
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'calendar.book@1': cap },
  };
}
