// Shared types and helpers of the booking tool: the parsed form of a provider's booking event,
// settings, and small validators. No I/O here.
import { z } from 'zod';
import { ZtrError } from '@ztr/sdk';

export const TOOL_ID = 'booking';

/** Webhook slugs (manifest `webhooks[]`) and the provider each one belongs to. */
export const WEBHOOK_SLUGS = {
  'booking.cal-com': 'cal-com',
  'booking.calendly': 'calendly',
} as const;
export type WebhookSlug = keyof typeof WEBHOOK_SLUGS;

/** Provider id stored on bookings recorded by hand (`booking.record`). */
export const MANUAL_PROVIDER = 'manual';

/** Name of the pipeline stage a booking moves the person's open deals to (core default). */
export const BOOKED_STAGE_NAME = 'Meeting booked';

/** Query parameter (Cal.com `metadata[...]`, Calendly `utm_content`) that carries the person id. */
export const PERSON_PARAM = 'ztrPersonId';

/**
 * Query parameter (Cal.com `metadata[...]`, Calendly `utm_term`) that carries our deal reference.
 * Links carry it, and webhooks are read for it, only while the provider's
 * `*_WEBHOOK_CARRIES_REFERENCE` flag is true.
 */
export const DEAL_PARAM = 'ztrDealId';

/** How long a handed-out booking link counts when matching a booking to its deal. */
export const LINK_TTL_DAYS = 30;

/** One booking event from a provider, after parsing. */
export interface ParsedBooking {
  kind: 'booked' | 'rescheduled' | 'cancelled';
  /** The provider's booking id (unique per provider). */
  externalId: string;
  /** For `rescheduled`: the booking it replaces, when the provider names it. */
  previousExternalId?: string;
  personId?: string;
  /** Our deal reference from the webhook; set only when the provider's flag says webhooks carry it. */
  dealId?: string;
  /** ISO 8601. */
  startsAt: string;
  /** ISO 8601. */
  endsAt: string;
  attendeeEmail?: string;
  attendeeName?: string;
  title?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

/** A string field trimmed and capped, or undefined. */
export function str(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t ? t.slice(0, max) : undefined;
}

/** A valid ISO date-time, normalised; throws `invalid_input` otherwise. */
export function isoTime(v: unknown, what: string): string {
  if (typeof v !== 'string' || v.length > 64) throw new ZtrError('invalid_input', `booking payload: ${what} is missing`);
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new ZtrError('invalid_input', `booking payload: ${what} is not a date`);
  return d.toISOString();
}

/** What the vendor answered with, when the error of the shared client says so. */
export const statusOf = (err: unknown): number | undefined => {
  const s = err instanceof ZtrError ? obj(err.details)?.status : undefined;
  return typeof s === 'number' ? s : undefined;
};

/** A refusal in words that say what to do next; never the key or the vendor's own text. */
export function plain(err: unknown, label: string, key: { name: string; short: string; rights: string }): unknown {
  const details = obj((err as ZtrError).details) ?? {};
  switch (statusOf(err)) {
    case 401:
      return new ZtrError('invalid_credentials', `${label} did not accept the ${key.name} (HTTP 401): make a new ${key.short} in ${label} and enter it here`, details);
    case 403:
      return new ZtrError('invalid_credentials', `${label} does not let this ${key.short} do that (HTTP 403): make a new ${key.short} in ${label}${key.rights} and enter it here`, details);
    case 429:
      return new ZtrError('throttled', `${label} is getting too many requests (HTTP 429): wait a few minutes and try again`, details);
    default:
      return err;
  }
}

export const obj = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** Tool settings (`settings.schema.json`); unknown or bad values fall back to defaults. */
export const Settings = z.object({
  calComEventSlug: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).optional(),
  calendlyEventSlug: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/).optional(),
  builtinReplyTo: z.email().max(320).optional(),
  builtinWorkdayStartHour: z.number().int().min(0).max(23).default(9),
  builtinWorkdayEndHour: z.number().int().min(1).max(24).default(17),
  builtinSlotMinutes: z.number().int().min(15).max(240).default(30),
  builtinDays: z.number().int().min(1).max(21).default(7),
});
export type Settings = z.output<typeof Settings>;

export function readSettings(v: unknown): Settings {
  const r = Settings.safeParse(v ?? {});
  return r.success ? r.data : Settings.parse({});
}
