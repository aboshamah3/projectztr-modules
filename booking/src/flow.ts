// What a booking does: store it once (a duplicate webhook books once), end the person's live
// campaign enrollments, and move the one deal it is for to the "Meeting booked" stage (creating
// one when the person has none). Which deal: our reference in the webhook (only where the
// provider returns it, F1), else the most recent unexpired link handed out to the person, else
// the person's only open deal; with several open deals none moves and the booking waits for a
// person to pick (`booking.needs_deal`, `booking.assign_deal`). Core state changes go through
// core actions (`ctx.run`).
import { ZtrError, type ActionCtx } from '@ztr/sdk';
import { BOOKED_STAGE_NAME, WEBHOOK_SLUGS, type ParsedBooking } from './common.js';
import { CAL_COM_ID, parseCalCom, webhookCarriesReference as CAL_COM_WEBHOOK_CARRIES_REFERENCE } from './cal-com.js';
import { CALENDLY_ID, parseCalendly, webhookCarriesReference as CALENDLY_WEBHOOK_CARRIES_REFERENCE } from './calendly.js';
import type { BookingRepo } from './repo.js';

export const BOOKING_BOOKED = 'booking.booked';
export const BOOKING_CANCELLED = 'booking.cancelled';
export const BOOKING_NEEDS_DEAL = 'booking.needs_deal';
export const CAMPAIGN_EXIT_REASON = 'meeting booked';

export interface Outcome {
  bookingId: string | null;
  duplicate: boolean;
  cancelled: boolean;
  personId: string | null;
  campaignsEnded: number;
  stageMoved: boolean;
  /** The deal the booking is for (moved, or already at/past Meeting booked); null when none. */
  dealId: string | null;
  /** True when the person has several open deals and nothing named one: no deal moved. */
  needsDeal: boolean;
  /** How the deal was found. */
  via: DealVia;
}

type Stage = { id: string; name: string; position: number; kind: 'open' | 'won' | 'lost' };
type Opp = { id: string; stageId: string };

async function endCampaigns(ctx: ActionCtx, personId: string): Promise<number> {
  let n = 0;
  for (const state of ['active', 'paused']) {
    const { enrollments } = await ctx.run<unknown, { enrollments: { id: string }[] }>('enrollments.list', { personId, state, limit: 200 });
    for (const e of enrollments) {
      const r = await ctx.run<unknown, { state: string }>('campaigns.unenroll', { enrollmentId: e.id, reason: CAMPAIGN_EXIT_REASON });
      if (r.state === 'failed') n++;
    }
  }
  return n;
}

/** Whether each provider's booking webhook returns our deal reference (the `webhookCarriesReference` F1 flag in each provider file). */
export const WEBHOOK_CARRIES_REFERENCE: Readonly<Record<string, boolean>> = {
  [CAL_COM_ID]: CAL_COM_WEBHOOK_CARRIES_REFERENCE,
  [CALENDLY_ID]: CALENDLY_WEBHOOK_CARRIES_REFERENCE,
};

async function bookedStage(ctx: ActionCtx): Promise<{ target: Stage | undefined; pos: Map<string, number> }> {
  const { stages } = await ctx.run<unknown, { stages: Stage[] }>('pipeline.get', {});
  const target = stages.find((s) => s.kind === 'open' && s.name.trim().toLowerCase() === BOOKED_STAGE_NAME.toLowerCase());
  return { target, pos: new Map(stages.map((s) => [s.id, s.position])) };
}

/** Moves one deal to Meeting booked, only forward: a deal at or past that stage (or closed) stays. */
async function moveForward(ctx: ActionCtx, deal: Opp): Promise<boolean> {
  const { target, pos } = await bookedStage(ctx);
  if (!target) return false;
  if ((pos.get(deal.stageId) ?? Infinity) >= target.position) return false;
  await ctx.run('deals.move', { dealId: deal.id, stageId: target.id });
  return true;
}

export type DealVia = 'reference' | 'link' | 'only_open' | 'created' | 'none';

/**
 * The deal a booking is for, in order: (1) our reference from the webhook (only when the provider's
 * flag says webhooks carry it), (2) the deal of the most recent unexpired link handed out to the
 * person for a deal (a link handed out without a deal, as from the inbox, names none), (3) the
 * person's only open deal. Steps (1) and (2) count only a deal that is still open. A person with no deal at all gets one in Meeting booked.
 * Otherwise none: with several open deals nothing is moved and the booking needs a deal picked.
 */
async function resolveDeal(
  ctx: ActionCtx,
  repo: BookingRepo,
  personId: string,
  b: ParsedBooking,
  label: string,
  previousDealId: string | null = null,
): Promise<{ deal: Opp | null; via: DealVia; created: boolean; needsDeal: boolean }> {
  const all = (await ctx.run<unknown, { deals: Opp[] }>('deals.list', { personId, limit: 200 })).deals;
  const open = (await ctx.run<unknown, { deals: Opp[] }>('deals.list', { personId, status: 'open', limit: 200 })).deals;
  // Steps (1), (2) and the reschedule carry-over name a deal only while it is open: a reference or
  // link to a deal that was won or lost since falls through to the person's only open deal.
  const mine = (id: string | null | undefined) => (id ? open.find((d) => d.id === id) ?? null : null);
  const byRef = mine(b.dealId);
  if (byRef) return { deal: byRef, via: 'reference', created: false, needsDeal: false };
  const byPrevious = mine(previousDealId);
  if (byPrevious) return { deal: byPrevious, via: 'link', created: false, needsDeal: false };
  const link = await repo.latestLink(ctx.tx, personId, ctx.now());
  const byLink = mine(link?.dealId);
  if (byLink) return { deal: byLink, via: 'link', created: false, needsDeal: false };
  if (all.length === 0) {
    const { target } = await bookedStage(ctx);
    if (!target) return { deal: null, via: 'none', created: false, needsDeal: false };
    const created = await ctx.run<unknown, Opp>('deals.create', { title: `Meeting: ${label}`.slice(0, 500), personId, stageId: target.id });
    return { deal: created, via: 'created', created: true, needsDeal: false };
  }
  if (open.length === 1) return { deal: open[0]!, via: 'only_open', created: false, needsDeal: false };
  return { deal: null, via: 'none', created: false, needsDeal: open.length > 1 };
}

/** Applies one parsed booking event from `provider` in the caller's transaction. */
export async function applyBooking(ctx: ActionCtx, repo: BookingRepo, provider: string, b: ParsedBooking): Promise<Outcome> {
  const at = ctx.now();
  const none = { dealId: null, needsDeal: false, via: 'none' as DealVia };
  if (b.kind === 'cancelled') {
    // A cancellation never moves a deal back; the booking stays listed (status cancelled) with its deal.
    const cancelled = await repo.cancelBooking(ctx.tx, provider, b.externalId, at);
    // `bookingId` and `personId` let core match this cancellation to its `booking.booked` event (stage chip).
    if (cancelled) await ctx.emit(BOOKING_CANCELLED, { bookingId: cancelled.id, personId: cancelled.personId, provider, externalId: b.externalId });
    return { bookingId: null, duplicate: !cancelled, cancelled: !!cancelled, personId: null, campaignsEnded: 0, stageMoved: false, ...none };
  }
  // A person id from the payload counts only when that person is in this workspace.
  let personId: string | null = b.personId && (await repo.personExists(ctx.tx, b.personId)) ? b.personId : null;
  if (!personId && b.attendeeEmail) personId = await repo.personByEmail(ctx.tx, b.attendeeEmail);

  let previousDealId: string | null = null;
  if (b.kind === 'rescheduled' && b.previousExternalId) {
    const prev = await repo.cancelBooking(ctx.tx, provider, b.previousExternalId, at);
    // A rescheduled meeting stays with the deal its first booking was for.
    if (prev) previousDealId = (await repo.get(ctx.tx, prev.id))?.dealId ?? null;
    if (prev) await ctx.emit(BOOKING_CANCELLED, { bookingId: prev.id, personId: prev.personId, provider, externalId: b.previousExternalId });
  }
  const bookingId = await repo.insertBooking(ctx.tx, provider, { ...b, personId }, at);
  if (!bookingId) return { bookingId: null, duplicate: true, cancelled: false, personId, campaignsEnded: 0, stageMoved: false, ...none };

  let campaignsEnded = 0;
  let stageMoved = false;
  let resolved: Awaited<ReturnType<typeof resolveDeal>> = { deal: null, via: 'none', created: false, needsDeal: false };
  if (personId) {
    campaignsEnded = await endCampaigns(ctx, personId);
    resolved = await resolveDeal(ctx, repo, personId, b, b.attendeeName ?? b.attendeeEmail ?? 'booked', previousDealId);
    if (resolved.created) stageMoved = true;
    else if (resolved.deal) stageMoved = await moveForward(ctx, resolved.deal);
    await repo.markOutcome(ctx.tx, bookingId, { campaignsEnded, stageMoved });
    await repo.setDeal(ctx.tx, bookingId, { dealId: resolved.deal?.id ?? null, needsDeal: resolved.needsDeal });
  }
  const dealId = resolved.deal?.id ?? null;
  await ctx.emit(BOOKING_BOOKED, { bookingId, provider, personId, dealId, startsAt: b.startsAt, endsAt: b.endsAt });
  // Several open deals and nothing names one: no deal moves; Today asks which deal it is for.
  if (resolved.needsDeal) await ctx.emit(BOOKING_NEEDS_DEAL, { bookingId, personId });
  return { bookingId, duplicate: false, cancelled: false, personId, campaignsEnded, stageMoved, dealId, needsDeal: resolved.needsDeal, via: resolved.via };
}

/**
 * `booking.assign_deal`: the deal a booking is for, picked by a person (the Today card). Moves that
 * deal to Meeting booked (only forward) and clears the needs-deal state. The deal must be the
 * booking's person's.
 */
export async function assignDeal(
  ctx: ActionCtx,
  repo: BookingRepo,
  bookingId: string,
  dealId: string,
): Promise<{ bookingId: string; dealId: string; stageMoved: boolean }> {
  const b = await repo.get(ctx.tx, bookingId);
  if (!b) throw new ZtrError('not_found', `booking "${bookingId}" not found`);
  if (!b.personId) throw new ZtrError('invalid_input', 'this meeting is not linked to a contact, so no deal can be picked for it');
  const all = (await ctx.run<unknown, { deals: Opp[] }>('deals.list', { personId: b.personId, limit: 200 })).deals;
  const deal = all.find((d) => d.id === dealId);
  if (!deal) throw new ZtrError('not_found', `deal "${dealId}" not found for this contact`);
  // A cancelled meeting is recorded against the deal but moves nothing.
  const stageMoved = b.status === 'booked' ? await moveForward(ctx, deal) : false;
  await repo.setDeal(ctx.tx, b.id, { dealId: deal.id, needsDeal: false, stageMoved: b.stageMoved || stageMoved });
  return { bookingId: b.id, dealId: deal.id, stageMoved };
}

/** Bookings waiting for a deal to be picked, one row per candidate open deal (the Today card's picker). */
export async function pendingDeals(
  ctx: ActionCtx,
  repo: BookingRepo,
  limit: number,
): Promise<{ bookingId: string; startsAt: Date; attendee: string; dealId: string; dealTitle: string }[]> {
  const rows: { bookingId: string; startsAt: Date; attendee: string; dealId: string; dealTitle: string }[] = [];
  for (const b of await repo.list(ctx.tx, { needsDeal: true, limit })) {
    if (!b.personId || b.status !== 'booked') continue;
    const open = (await ctx.run<unknown, { deals: (Opp & { title?: string })[] }>('deals.list', { personId: b.personId, status: 'open', limit: 50 })).deals;
    for (const d of open) {
      rows.push({ bookingId: b.id, startsAt: b.startsAt, attendee: b.attendeeName ?? b.attendeeEmail ?? '', dealId: d.id, dealTitle: d.title ?? 'Deal' });
    }
  }
  return rows;
}

const PARSERS: Record<string, (body: unknown, o: { readReference?: boolean }) => ParsedBooking | null> = {
  'cal-com': parseCalCom,
  calendly: parseCalendly,
};

/**
 * Handles `webhook.received` for this tool's slugs. Core verified the signature before it stored
 * the receipt; a body that is not JSON or not a booking event is ignored (nothing to retry).
 */
export async function onWebhook(
  ctx: ActionCtx,
  repo: BookingRepo,
  payload: unknown,
  /** Tests only: force whether webhooks carry our deal reference (default: the provider's F1 flag). */
  o: { readReference?: boolean } = {},
): Promise<Outcome | null> {
  const p = payload as { receiptId?: unknown; slug?: unknown } | null;
  const slug = typeof p?.slug === 'string' ? p.slug : '';
  const provider = (WEBHOOK_SLUGS as Record<string, string>)[slug];
  if (!provider || typeof p?.receiptId !== 'string') return null;
  const raw = await repo.receiptBody(ctx.tx, p.receiptId);
  if (!raw) return null;
  let body: unknown;
  let parsed: ParsedBooking | null;
  try {
    body = JSON.parse(Buffer.from(raw).toString('utf8'));
    parsed = PARSERS[provider]!(body, { readReference: o.readReference ?? WEBHOOK_CARRIES_REFERENCE[provider] ?? false });
  } catch {
    return null;
  }
  if (!parsed) return null;
  return applyBooking(ctx, repo, provider, parsed);
}
