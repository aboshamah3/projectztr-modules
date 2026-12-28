// The `calendly` provider (mode `api`). Capability: calendar.book@1.
// API: `https://api.calendly.com` with a personal access token (`Authorization: Bearer`). The link
// is the user's `scheduling_url` (plus an optional event slug) with the person id in
// `utm_content`; Calendly returns it as `payload.tracking.utm_content` in `invitee.created`.
// Webhooks are signed with `Calendly-Webhook-Signature` (core's `calendly-signature` verifier).
import { ZtrError, jsonApi, type CalendarBook, type JsonApi, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { isUuid, isoTime, obj, plain, readSettings, str, type ParsedBooking } from './common.js';
import { toBooked } from './cal-com.js';

export const CALENDLY_ID = 'calendly';
export const CALENDLY_API = 'https://api.calendly.com';
const LABEL = 'Calendly';

/**
 * Whether a Calendly `invitee.created` webhook returns our deal reference (`utm_term` on the link,
 * back as `payload.tracking.utm_term`). While this is false, links carry no deal
 * reference and an incoming booking is matched to its deal by the stored link and the invitee's email.
 */
export const webhookCarriesReference: boolean = false;

export function calendlyClient(ctx: ProviderCtx): JsonApi {
  return jsonApi(ctx, { base: CALENDLY_API, auth: { type: 'bearer' }, label: LABEL });
}

/** The account's scheduling page (`GET /users/me` → `resource.scheduling_url`). */
export async function calendlySchedulingUrl(ctx: ProviderCtx): Promise<string> {
  const body = await calendlyClient(ctx)
    .get<unknown>('/users/me')
    .catch((err: unknown) => {
      throw plain(err, LABEL, { name: 'access token', short: 'token', rights: ' that may read your user (users:read)' });
    });
  const raw = obj(obj(body)?.resource)?.scheduling_url;
  let url: URL | null = null;
  try {
    url = typeof raw === 'string' ? new URL(raw) : null;
  } catch {
    url = null;
  }
  if (!url || url.protocol !== 'https:' || !/(^|\.)calendly\.com$/.test(url.hostname)) {
    throw new ZtrError('unavailable', `${LABEL} returned an unexpected response`);
  }
  await ctx.usage({ costMicros: 0, units: 1, unit: 'request' });
  return url.href.replace(/\/+$/, '');
}

export async function calendlyLink(
  ctx: ProviderCtx,
  i: { personId: string; dealId?: string },
  o: { carriesReference?: boolean } = {},
): Promise<{ url: string }> {
  if (!isUuid(i.personId)) throw new ZtrError('invalid_input', 'personId must be a uuid');
  const base = await calendlySchedulingUrl(ctx);
  const slug = readSettings(ctx.settings).calendlyEventSlug;
  const url = new URL(slug ? `${base}/${slug}` : base);
  url.searchParams.set('utm_source', 'ztr');
  url.searchParams.set('utm_content', i.personId);
  if ((o.carriesReference ?? webhookCarriesReference) && isUuid(i.dealId)) url.searchParams.set('utm_term', i.dealId);
  return { url: url.href };
}

/**
 * Parses a Calendly webhook body (`{ event: 'invitee.created' | 'invitee.canceled', payload: {
 * uri, email, name, rescheduled, old_invitee, tracking, scheduled_event: { start_time, end_time } } }`).
 * Null for other events, and for the cancellation Calendly sends for the old meeting of a reschedule
 * (`rescheduled: true`): the new `invitee.created` names that meeting (`old_invitee`) and replaces it,
 * with its deal, whichever of the two arrives first.
 */
export function parseCalendly(body: unknown, o: { readReference?: boolean } = {}): ParsedBooking | null {
  const b = obj(body);
  const event = typeof b?.event === 'string' ? b.event : null;
  if (event !== 'invitee.created' && event !== 'invitee.canceled') return null;
  const p = obj(b!.payload);
  if (!p) throw new ZtrError('invalid_input', 'Calendly payload is missing');
  if (event === 'invitee.canceled' && p.rescheduled === true) return null;
  const externalId = str(p.uri, 300);
  if (!externalId) throw new ZtrError('invalid_input', 'Calendly payload has no invitee uri');
  const ev = obj(p.scheduled_event);
  const tracking = obj(p.tracking);
  const personId = isUuid(tracking?.utm_content) ? (tracking!.utm_content as string).toLowerCase() : undefined;
  // Our deal reference (sent as utm_term) is read only while the flag says Calendly returns it (F1).
  const dealId = (o.readReference ?? webhookCarriesReference) && isUuid(tracking?.utm_term) ? (tracking!.utm_term as string).toLowerCase() : undefined;
  const previous = str(p.old_invitee, 300);
  const kind: ParsedBooking['kind'] = event === 'invitee.canceled' ? 'cancelled' : previous ? 'rescheduled' : 'booked';
  const email = str(p.email, 320);
  const name = str(p.name, 200);
  const title = str(ev?.name, 300);
  return {
    kind,
    externalId,
    ...(kind === 'rescheduled' && previous ? { previousExternalId: previous } : {}),
    ...(personId ? { personId } : {}),
    ...(dealId ? { dealId } : {}),
    startsAt: isoTime(ev?.start_time, 'start_time'),
    endsAt: isoTime(ev?.end_time, 'end_time'),
    ...(email ? { attendeeEmail: email } : {}),
    ...(name ? { attendeeName: name } : {}),
    ...(title ? { title } : {}),
  };
}

export function createCalendlyProvider(): ProviderImpl {
  const cap: CalendarBook = {
    link: calendlyLink,
    onBooked: async (_ctx, payload) => toBooked(parseCalendly(payload), LABEL),
  };
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: `the ${LABEL} access token is not set` };
      try {
        await calendlySchedulingUrl(ctx);
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'calendar.book@1': cap },
  };
}
