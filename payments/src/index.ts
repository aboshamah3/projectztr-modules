// Payments and invoices tool (`payments`). Capability payment.link@1 from three providers:
// Stripe (recommended), Paddle and PayPal. `payments.create_link` makes a payment link for a person
// (spend-free: creating a link costs nothing) and puts its amount on the person's deal, so
// the pipeline card shows it. `payments.send_link` is the outbound step: it drafts the message
// carrying the link through core's dispatch route (policy gate plus a human approval); the tool
// never sends anything itself. A paid webhook (Stripe), or `payments.mark_paid`, records the payment
// once and marks the deal won once.
//
// Every action declared here is also declared in tool.json (`actions[]`, same id and effects).
import { z } from 'zod';
import { ZtrError, defineAction, defineTool, practiceProviders, type ActionCtx, type ToolDef, type PaymentLink } from '@ztr/sdk';
import { TOOL_ID, MANUAL_PROVIDER, currencyCode, majorAmount } from './common.js';

/** Refusal of `payments.mark_paid` on a Stripe link: Stripe's signed webhook records the payment. */
export const STRIPE_REPORTS_ITSELF = 'Stripe reports payments itself';
import { STRIPE_ID, createStripeProvider } from './stripe.js';
import { PADDLE_ID, createPaddleProvider } from './paddle.js';
import { PAYPAL_ID, createPaypalProvider } from './paypal.js';
import { PAYMENT_LINK_CREATED, applyPayment, attachAmount, onWebhook } from './flow.js';
import { sqlRepo, type LinkRow, type PaymentsRepo } from './repo.js';

export { TOOL_ID } from './common.js';
export { PADDLE_ID, PAYPAL_ID, STRIPE_ID };
export { PAYMENT_LINK_CREATED, PAYMENT_PAID } from './flow.js';

/** The recommended provider. */
export const PROVIDER_ID = STRIPE_ID;

const Uuid = z.uuid();

export const CreateLinkInput = z
  .object({
    personId: Uuid,
    /** Minor units (cents). */
    amount: z.number().int().min(1).max(99_999_999),
    currency: z.string().regex(/^[A-Za-z]{3}$/),
    description: z.string().trim().min(1).max(500),
    /**
     * The deal this payment is for. Omitted: the person's newest open deal (or a new one).
     * `null`: no deal (the link is attached to none, and its payment wins none).
     */
    dealId: Uuid.nullable().optional(),
  })
  .strict();
export const CreateLinkOutput = z.object({
  linkId: z.string(),
  url: z.string(),
  externalId: z.string(),
  provider: z.string(),
  /** Null when the link was created with `dealId: null` (no deal). */
  dealId: z.string().nullable(),
});

export const SendLinkInput = z
  .object({
    linkId: Uuid,
    /** Send as an email reply in this inbox conversation. */
    conversationId: z.string().min(1).max(200).optional(),
    /** Or send on another channel through its tool (needs the person's permission for it). */
    channel: z.enum(['whatsapp', 'telegram', 'linkedin']).optional(),
    /** Text before the link; a plain default is used when absent. */
    message: z.string().trim().min(1).max(2000).optional(),
  })
  .strict()
  .refine((v) => (v.conversationId === undefined) !== (v.channel === undefined), 'give exactly one of conversationId or channel');
export const SendLinkOutput = z.object({ linkId: z.string(), dispatchId: z.string(), state: z.string() });

export const MarkPaidInput = z.object({ linkId: Uuid }).strict();
export const MarkPaidOutput = z.object({ linkId: z.string(), duplicate: z.boolean(), wonDealId: z.string().nullable() });

export const ListInput = z
  .object({ personId: Uuid.optional(), dealId: Uuid.optional(), limit: z.number().int().min(1).max(200).default(50) })
  .strict();
export const ListOutput = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      createdAt: z.date(),
      description: z.string(),
      amount: z.object({ amount: z.number(), currency: z.string() }),
      status: z.enum(['open', 'paid']),
      provider: z.string(),
      url: z.string(),
      sentAt: z.date().nullable(),
      paidAt: z.date().nullable(),
      personId: z.string().nullable(),
      /** The deal the link is for; null for a "No deal" link. */
      dealId: z.string().nullable(),
    }),
  ),
});

export const StatusInput = z.object({}).strict();
export const StatusOutput = z.object({
  state: z.enum(['ok', 'idle']),
  message: z.string(),
  openLinks: z.number().int(),
  paidLast30Days: z.number().int(),
});

export interface ToolDeps {
  repo?: PaymentsRepo;
}

const viewRow = (r: LinkRow) => ({
  id: r.id,
  createdAt: r.createdAt,
  description: r.description,
  amount: { amount: majorAmount(r.amountMinor, r.currency), currency: r.currency },
  status: r.status,
  provider: r.provider,
  url: r.url,
  sentAt: r.sentAt,
  paidAt: r.paidAt,
  personId: r.personId,
  dealId: r.dealId,
});

export function createTool(deps: ToolDeps = {}): ToolDef {
  const repo = deps.repo ?? sqlRepo;

  async function linkOf(ctx: ActionCtx, id: string): Promise<LinkRow> {
    const link = await repo.getLink(ctx.tx, id);
    if (!link) throw new ZtrError('not_found', `payment link "${id}" not found`);
    return link;
  }

  const createLink = defineAction({
    id: 'payments.create_link',
    version: 1,
    title: 'Create a payment link',
    description:
      "Creates a payment link for a person with the active payment provider (Stripe, Paddle or PayPal) and puts the amount on the person's deal (the one given, else their newest open one, else a new one; dealId: null attaches none). Creating a link costs nothing and sends nothing: use payments.send_link to send it. When the person pays, the deal is marked won.",
    input: CreateLinkInput,
    output: CreateLinkOutput,
    effects: ['write'],
    permissions: ['pipeline:write'],
    idempotent: false,
    async handler(ctx, input) {
      if (!(await repo.personExists(ctx.tx, input.personId))) throw new ZtrError('not_found', `person "${input.personId}" not found`);
      const currency = currencyCode(input.currency);
      // needs_key (naming the provider and its signupUrl) comes from core when the provider has no key;
      // the active one is named, so no other connected provider steps in and the link is stored under the right one.
      const provider = (await repo.activeProvider(ctx.tx)) ?? PROVIDER_ID;
      const link = (await ctx.capability('payment.link@1', { providerId: `${TOOL_ID}/${provider}` })) as PaymentLink;
      // The deal next: an unknown one fails before anything is created at the provider. An explicit
      // `dealId: null` ("No deal") attaches none.
      const dealId =
        input.dealId === null
          ? null
          : await attachAmount(ctx, {
              personId: input.personId,
              ...(input.dealId ? { dealId: input.dealId } : {}),
              amountMinor: input.amount,
              currency,
              description: input.description,
            });
      const out = await link(undefined as never, { amount: input.amount, currency, description: input.description, personId: input.personId });
      const row = await repo.insertLink(
        ctx.tx,
        { provider, externalId: out.externalId, personId: input.personId, dealId, amountMinor: input.amount, currency, description: input.description, url: out.url },
        ctx.now(),
      );
      await ctx.emit(PAYMENT_LINK_CREATED, { linkId: row.id, provider, personId: input.personId, dealId, amountMinor: input.amount, currency });
      return { linkId: row.id, url: row.url, externalId: row.externalId, provider, dealId };
    },
  });

  const sendLink = defineAction({
    id: 'payments.send_link',
    version: 2,
    title: 'Send a payment link',
    description:
      'Drafts a message with the payment link to the person: an email reply in an inbox conversation (conversationId), or a WhatsApp, Telegram or LinkedIn message (channel). Core runs the policy gate and a human approves the message before it is sent; this action never sends on its own.',
    input: SendLinkInput,
    output: SendLinkOutput,
    effects: ['write', 'outbound', 'spend'],
    permissions: ['messages:draft'],
    idempotent: true,
    async handler(ctx, input) {
      const link = await linkOf(ctx, input.linkId);
      if (link.status === 'paid') throw new ZtrError('conflict', 'this payment link is already paid');
      if (!link.personId) throw new ZtrError('invalid_input', 'this payment link has no person to send it to');
      const text = `${input.message ?? `Here is the payment link for ${link.description}:`}\n\n${link.url}`;
      // Never calls a provider or a transport: core's dispatch route gates, waits for approval, sends.
      const r = input.conversationId
        ? // Core refuses the draft (recipient_mismatch) when the conversation is with another person.
          await ctx.run<Record<string, unknown>, { dispatchId: string; state: string }>('inbox.reply.draft', { conversationId: input.conversationId, text, personId: link.personId })
        : await ctx.run<Record<string, unknown>, { dispatchId: string; state: string }>('dispatch.channel.create', {
            channel: input.channel,
            personId: link.personId,
            purpose: 'service',
            text,
            operationId: `payments:${link.id}:${input.channel}`,
          });
      await repo.markSent(ctx.tx, link.id, r.dispatchId, ctx.now());
      return { linkId: link.id, dispatchId: r.dispatchId, state: r.state };
    },
  });

  const markPaid = defineAction({
    id: 'payments.mark_paid',
    version: 1,
    title: 'Mark a payment link paid',
    description:
      "Records that a payment link was paid outside a signed webhook (Paddle and PayPal payments, a bank transfer) and marks the person's deal won. Marking it twice records it once. Refused for a Stripe link: Stripe reports payments itself.",
    input: MarkPaidInput,
    output: MarkPaidOutput,
    effects: ['write'],
    permissions: ['pipeline:write'],
    idempotent: true,
    async handler(ctx, input) {
      const link = await linkOf(ctx, input.linkId);
      if (link.provider === STRIPE_ID) throw new ZtrError('conflict', STRIPE_REPORTS_ITSELF);
      const o = await applyPayment(ctx, repo, link, MANUAL_PROVIDER, {
        externalLinkId: link.externalId,
        externalPaymentId: `manual:${link.id}`,
        status: 'paid',
        amountMinor: link.amountMinor,
        currency: link.currency,
        at: ctx.now().toISOString(),
      });
      return { linkId: link.id, duplicate: o.duplicate, wonDealId: o.wonDealId };
    },
  });

  const list = defineAction({
    id: 'payments.list',
    version: 1,
    title: 'Invoices',
    description: 'Lists payment links and whether they are paid, newest first: all, or one person’s.',
    input: ListInput,
    output: ListOutput,
    effects: ['read'],
    permissions: ['pipeline:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.list(ctx.tx, {
        ...(input.personId ? { personId: input.personId } : {}),
        ...(input.dealId ? { dealId: input.dealId } : {}),
        limit: input.limit,
      });
      return { rows: rows.map(viewRow) };
    },
  });

  const status = defineAction({
    id: 'payments.status',
    version: 1,
    title: 'Payments status',
    description: 'How many payment links are open and how many were paid in the last 30 days.',
    input: StatusInput,
    output: StatusOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx) {
      const s = await repo.stats(ctx.tx, new Date(ctx.now().getTime() - 30 * 86_400_000));
      const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
      return {
        state: s.open + s.paid > 0 ? ('ok' as const) : ('idle' as const),
        message: s.open + s.paid > 0 ? `${plural(s.open, 'open link')}, ${plural(s.paid, 'payment')} in the last 30 days` : 'No payment links yet',
        openLinks: s.open,
        paidLast30Days: s.paid,
      };
    },
  });

  return defineTool({
    actions: [createLink, sendLink, markPaid, list, status],
    providers: practiceProviders('payments', {
      [STRIPE_ID]: createStripeProvider(),
      [PADDLE_ID]: createPaddleProvider(),
      [PAYPAL_ID]: createPaypalProvider(),
    }),
    subscribers: {
      'webhook.received': async (ctx: ActionCtx, ev) => {
        await onWebhook(ctx, repo, ev.payload);
      },
    },
    async exportPerson(ctx, personId) {
      return { paymentLinks: await repo.list(ctx.tx, { personId, limit: 200 }) };
    },
    async purgePerson(ctx, personId) {
      return (await repo.purgePerson(ctx.tx, personId)) as unknown as void;
    },
  });
}

export default createTool();
