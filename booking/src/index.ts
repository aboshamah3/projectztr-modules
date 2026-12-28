// Meeting booking tool (`booking`). Capability calendar.book@1 from three providers: Cal.com
// (recommended), Calendly and a built-in option on a Google or Microsoft calendar feed. A booking
// (provider webhook, or recorded by hand) is stored once, ends the person's campaign and moves the
// pipeline stage to "Meeting booked".
//
// Every action declared here is also declared in tool.json (`actions[]`, same id and effects).
import { z } from 'zod';
import { ZtrError, defineAction, defineTool, practiceProviders, type ActionCtx, type CalendarBook, type ToolDef } from '@ztr/sdk';
import { LINK_TTL_DAYS, MANUAL_PROVIDER, TOOL_ID } from './common.js';
import { CAL_COM_ID, createCalComProvider } from './cal-com.js';
import { CALENDLY_ID, createCalendlyProvider } from './calendly.js';
import { BUILTIN_ID, createBuiltinProvider, parseManual } from './builtin-freebusy.js';
import { applyBooking, assignDeal, onWebhook, pendingDeals } from './flow.js';
import { sqlRepo, type BookingRepo } from './repo.js';

export { TOOL_ID } from './common.js';
export { CAL_COM_ID, BUILTIN_ID, CALENDLY_ID };
export { BOOKING_BOOKED, BOOKING_CANCELLED, BOOKING_NEEDS_DEAL, CAMPAIGN_EXIT_REASON } from './flow.js';
export { webhookCarriesReference as CAL_COM_WEBHOOK_CARRIES_REFERENCE } from './cal-com.js';
export { webhookCarriesReference as CALENDLY_WEBHOOK_CARRIES_REFERENCE } from './calendly.js';

/** The recommended provider. */
export const PROVIDER_ID = CAL_COM_ID;

const PersonId = z.uuid();

export const LinkInput = z
  .object({
    personId: PersonId,
    /** The deal this link is for: a booking made through it moves that deal to Meeting booked. */
    dealId: z.uuid().optional(),
    /** The booking service that makes the link; absent: the active one. */
    providerId: z.enum([CAL_COM_ID, CALENDLY_ID, BUILTIN_ID]).optional(),
  })
  .strict();
export const LinkOutput = z.object({ url: z.string(), provider: z.string() });

export const ListInput = z
  .object({ personId: PersonId.optional(), dealId: z.uuid().optional(), limit: z.number().int().min(1).max(200).default(50) })
  .strict();
export const ListOutput = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      startsAt: z.date(),
      endsAt: z.date(),
      title: z.string(),
      status: z.string(),
      provider: z.string(),
      attendee: z.string(),
      personId: z.string().nullable(),
      /** The deal the meeting is for; null when none is known. */
      dealId: z.string().nullable(),
      /** True while nobody has picked which of the person's open deals it is for. */
      needsDeal: z.boolean(),
    }),
  ),
});

export const AssignDealInput = z.object({ bookingId: z.uuid(), dealId: z.uuid() }).strict();
export const AssignDealOutput = z.object({ bookingId: z.string(), dealId: z.string(), stageMoved: z.boolean() });

export const PendingDealsInput = z.object({ limit: z.number().int().min(1).max(50).default(20) }).strict();
export const PendingDealsOutput = z.object({
  rows: z.array(z.object({ bookingId: z.string(), startsAt: z.date(), attendee: z.string(), dealId: z.string(), dealTitle: z.string() })),
});

export const StatusInput = z.object({}).strict();
export const StatusOutput = z.object({ state: z.enum(['ok', 'idle']), message: z.string(), bookedLast30Days: z.number().int() });

export const RecordInput = z
  .object({ personId: PersonId, startsAt: z.iso.datetime({ offset: true }), endsAt: z.iso.datetime({ offset: true }), title: z.string().max(300).optional() })
  .strict();
export const RecordOutput = z.object({
  bookingId: z.string().nullable(),
  duplicate: z.boolean(),
  campaignsEnded: z.number().int(),
  stageMoved: z.boolean(),
});

export interface ToolDeps {
  repo?: BookingRepo;
}

export function createTool(deps: ToolDeps = {}): ToolDef {
  const repo = deps.repo ?? sqlRepo;

  const link = defineAction({
    id: 'booking.link',
    version: 1,
    title: 'Booking link',
    description:
      "Returns the person's booking link from the active booking provider (Cal.com, Calendly, or the built-in calendar option) or the connected one named in providerId, for a deal when dealId is given, and remembers the link handed out. A meeting booked through it ends the person's campaign and moves the matching open deal to Meeting booked.",
    input: LinkInput,
    output: LinkOutput,
    // Records the link it hands out (person, deal, expiry), so a booking can be matched to its deal.
    effects: ['write'],
    permissions: ['people:read'],
    idempotent: false,
    async handler(ctx, input) {
      if (!(await repo.personExists(ctx.tx, input.personId))) throw new ZtrError('not_found', `person "${input.personId}" not found`);
      if (input.dealId) {
        const { deals } = await ctx.run<unknown, { deals: { id: string }[] }>('deals.list', { personId: input.personId, limit: 200 });
        if (!deals.some((d) => d.id === input.dealId)) throw new ZtrError('not_found', `deal "${input.dealId}" not found for this person`);
      }
      // needs_key (naming the provider and its signupUrl) comes from core when the provider has no key.
      // Named, so no other connected service steps in and the link is remembered under the right one.
      const provider = input.providerId ?? (await repo.activeProvider(ctx.tx)) ?? PROVIDER_ID;
      const cap = (await ctx.capability('calendar.book@1', { providerId: `${TOOL_ID}/${provider}` })) as CalendarBook;
      const ask: { personId: string; dealId?: string } = { personId: input.personId, ...(input.dealId ? { dealId: input.dealId } : {}) };
      const out = await cap.link(undefined as never, ask);
      const at = ctx.now();
      await repo.insertLink(ctx.tx, { personId: input.personId, dealId: input.dealId ?? null, provider }, at, new Date(at.getTime() + LINK_TTL_DAYS * 86_400_000));
      return { url: out.url, provider };
    },
  });

  const list = defineAction({
    id: 'booking.list',
    version: 1,
    title: 'Bookings',
    description: 'Lists booked meetings, newest first: all, or one person’s.',
    input: ListInput,
    output: ListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.list(ctx.tx, {
        ...(input.personId ? { personId: input.personId } : {}),
        ...(input.dealId ? { dealId: input.dealId } : {}),
        limit: input.limit,
      });
      return {
        rows: rows.map((r) => ({
          id: r.id,
          startsAt: r.startsAt,
          endsAt: r.endsAt,
          title: r.title ?? 'Meeting',
          status: r.status,
          provider: r.provider,
          attendee: r.attendeeName ?? r.attendeeEmail ?? '',
          personId: r.personId,
          dealId: r.dealId,
          needsDeal: r.needsDeal,
        })),
      };
    },
  });

  const status = defineAction({
    id: 'booking.status',
    version: 1,
    title: 'Booking status',
    description: 'How many meetings were booked in the last 30 days.',
    input: StatusInput,
    output: StatusOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx) {
      const since = new Date(ctx.now().getTime() - 30 * 86_400_000);
      const n = await repo.countSince(ctx.tx, since);
      return {
        state: n > 0 ? ('ok' as const) : ('idle' as const),
        message: n > 0 ? `${n} meeting${n === 1 ? '' : 's'} booked in the last 30 days` : 'No meetings booked in the last 30 days yet',
        bookedLast30Days: n,
      };
    },
  });

  const record = defineAction({
    id: 'booking.record',
    version: 1,
    title: 'Record a meeting',
    description:
      "Records a meeting agreed outside a booking provider (for example after the built-in calendar option's email). Ends the person's campaign and moves them to the Meeting booked stage; recording the same meeting twice books it once.",
    input: RecordInput,
    output: RecordOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      if (!(await repo.personExists(ctx.tx, input.personId))) throw new ZtrError('not_found', `person "${input.personId}" not found`);
      const o = await applyBooking(ctx, repo, MANUAL_PROVIDER, parseManual(input));
      return { bookingId: o.bookingId, duplicate: o.duplicate, campaignsEnded: o.campaignsEnded, stageMoved: o.stageMoved };
    },
  });

  const assign = defineAction({
    id: 'booking.assign_deal',
    version: 1,
    title: 'Pick the deal for a meeting',
    description:
      "Says which deal a booked meeting is for, when the contact has several open deals and the booking did not name one. Moves that deal to Meeting booked (never backwards) and clears the question on the Dashboard.",
    input: AssignDealInput,
    output: AssignDealOutput,
    effects: ['write'],
    permissions: ['pipeline:write'],
    idempotent: true,
    handler: (ctx, input) => assignDeal(ctx, repo, input.bookingId, input.dealId),
  });

  const pending = defineAction({
    id: 'booking.pending_deals',
    version: 1,
    title: 'Meetings waiting for a deal',
    description:
      "Booked meetings whose contact has several open deals and nothing said which one: one row per meeting and candidate deal, for picking with booking.assign_deal.",
    input: PendingDealsInput,
    output: PendingDealsOutput,
    effects: ['read'],
    permissions: ['pipeline:read'],
    idempotent: true,
    async handler(ctx, input) {
      return { rows: await pendingDeals(ctx, repo, input.limit) };
    },
  });

  return defineTool({
    actions: [link, list, status, record, assign, pending],
    providers: practiceProviders('booking', {
      [CAL_COM_ID]: createCalComProvider(),
      [CALENDLY_ID]: createCalendlyProvider(),
      [BUILTIN_ID]: createBuiltinProvider(),
    }),
    subscribers: {
      'webhook.received': async (ctx: ActionCtx, ev) => {
        await onWebhook(ctx, repo, ev.payload);
      },
    },
    async exportPerson(ctx, personId) {
      return { bookings: await repo.list(ctx.tx, { personId, limit: 200 }) };
    },
    async purgePerson(ctx, personId) {
      return (await repo.purgePerson(ctx.tx, personId)) as unknown as void;
    },
  });
}

export default createTool();
