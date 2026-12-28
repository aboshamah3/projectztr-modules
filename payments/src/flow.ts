// What a payment does: record it once (a duplicate or late webhook changes nothing), mark the link
// paid, and move the deal's deal to the pipeline's won stage exactly once. Creating a link
// puts its amount on the deal, so the pipeline card shows it. Core state changes go through
// core actions (`ctx.run`).
import { ZtrError, type ActionCtx } from '@ztr/sdk';
import { WEBHOOK_SLUGS, type ParsedPayment, type PaymentStatus } from './common.js';
import { parseStripe } from './stripe.js';
import type { LinkRow, PaymentsRepo } from './repo.js';

export const PAYMENT_LINK_CREATED = 'payments.link_created';
export const PAYMENT_PAID = 'payments.paid';

type Stage = { id: string; name: string; position: number; kind: 'open' | 'won' | 'lost' };
type Opp = { id: string; stageId: string; valueCents?: number | null; currency?: string | null };

export interface PaidOutcome {
  linkId: string | null;
  /** True when nothing changed: the payment was already recorded with this status or a later one. */
  duplicate: boolean;
  status: PaymentStatus | null;
  /** The deal moved to won by this call (null when none moved). */
  wonDealId: string | null;
}

const stagesOf = async (ctx: ActionCtx) => (await ctx.run<unknown, { stages: Stage[] }>('pipeline.get', {})).stages;
const oppsOf = async (ctx: ActionCtx, personId: string, status?: 'open') =>
  (await ctx.run<unknown, { deals: Opp[] }>('deals.list', { personId, ...(status ? { status } : {}), limit: 200 })).deals;

/**
 * The deal a link is for: the one given (it must be the person's), else the person's newest
 * open deal, else a new one in the first stage. Its value becomes the link's amount (the
 * amount shown on the pipeline card).
 */
export async function attachAmount(
  ctx: ActionCtx,
  i: { personId: string; dealId?: string; amountMinor: number; currency: string; description: string },
): Promise<string> {
  let id: string | undefined;
  if (i.dealId) {
    const mine = await oppsOf(ctx, i.personId);
    if (!mine.some((o) => o.id === i.dealId)) throw new ZtrError('not_found', `deal "${i.dealId}" not found for this person`);
    id = i.dealId;
  } else {
    id = (await oppsOf(ctx, i.personId, 'open'))[0]?.id;
  }
  if (!id) {
    const created = await ctx.run<unknown, { id: string }>('deals.create', {
      title: i.description.slice(0, 500),
      personId: i.personId,
      valueCents: i.amountMinor,
      currency: i.currency,
    });
    return created.id;
  }
  await ctx.run('deals.update', { dealId: id, valueCents: i.amountMinor, currency: i.currency });
  return id;
}

/**
 * Moves the link's deal to the won stage. `dealId` is null when none moved (no deal, or no won
 * stage); `alreadyWon` when the deal was in a won stage before (won by hand, or by another link).
 */
async function markWon(ctx: ActionCtx, link: LinkRow): Promise<{ dealId: string | null; alreadyWon: boolean }> {
  const nothing = { dealId: null, alreadyWon: false };
  // A link created with no deal (`dealId: null`, "No deal") wins none: nothing is attached by guess.
  if (!link.personId || !link.dealId) return nothing;
  const stages = await stagesOf(ctx);
  const won = stages.filter((s) => s.kind === 'won').sort((a, b) => a.position - b.position)[0];
  if (!won) return nothing;
  const wonIds = new Set(stages.filter((s) => s.kind === 'won').map((s) => s.id));
  const all = await oppsOf(ctx, link.personId);
  let target = link.dealId ? all.find((o) => o.id === link.dealId) : undefined;
  if (!target) target = (await oppsOf(ctx, link.personId, 'open'))[0];
  if (!target) {
    const created = await ctx.run<unknown, { id: string }>('deals.create', {
      title: link.description.slice(0, 500),
      personId: link.personId,
      stageId: won.id,
      valueCents: link.amountMinor,
      currency: link.currency,
    });
    return { dealId: created.id, alreadyWon: false };
  }
  // Already won (by hand, or another link): leave it as is; no second deal.won.
  if (wonIds.has(target.stageId)) return { dealId: null, alreadyWon: true };
  await ctx.run('deals.move', { dealId: target.id, stageId: won.id });
  return { dealId: target.id, alreadyWon: false };
}

/**
 * Applies one payment event for a link of this workspace, in the caller's transaction. The
 * invoice row is the dedupe point: it is keyed on the provider's payment id (for Stripe the
 * checkout session every event of one payment carries), so a redelivered event (same event id)
 * and a second event about the same payment record once. The link's open → paid transition is the
 * "once" guard for the deal, so two payments of one link win it once.
 */
export async function applyPayment(ctx: ActionCtx, repo: PaymentsRepo, link: LinkRow, provider: string, p: ParsedPayment): Promise<PaidOutcome> {
  const at = new Date(p.at);
  const rec = await repo.recordInvoice(
    ctx.tx,
    {
      linkId: link.id,
      provider,
      externalId: p.externalPaymentId,
      status: p.status,
      ...(p.amountMinor !== undefined ? { amountMinor: p.amountMinor } : {}),
      ...(p.currency ? { currency: p.currency } : {}),
    },
    Number.isNaN(at.getTime()) ? ctx.now() : at,
  );
  if (!rec.changed || rec.status !== 'paid') return { linkId: link.id, duplicate: !rec.changed, status: rec.status, wonDealId: null };
  if (!(await repo.markLinkPaid(ctx.tx, link.id, ctx.now()))) return { linkId: link.id, duplicate: true, status: 'paid', wonDealId: null };
  const { dealId: wonDealId, alreadyWon } = await markWon(ctx, link);
  await repo.setWonDeal(ctx.tx, link.id, wonDealId);
  // The deal was already won (by hand): the link is recorded paid and nothing new is emitted.
  if (alreadyWon) return { linkId: link.id, duplicate: false, status: 'paid', wonDealId: null };
  await ctx.emit(PAYMENT_PAID, {
    linkId: link.id,
    provider,
    personId: link.personId,
    dealId: wonDealId,
    amountMinor: p.amountMinor ?? link.amountMinor,
    currency: p.currency ?? link.currency,
  });
  return { linkId: link.id, duplicate: false, status: 'paid', wonDealId };
}

const PARSERS: Record<string, (body: unknown) => ParsedPayment | null> = {
  stripe: parseStripe,
};

/**
 * Handles `webhook.received` for this tool's slugs. Core verified the signature before it stored
 * the receipt; a body that is not JSON, not a payment event, or for a link this workspace did not
 * create is ignored (nothing to retry).
 */
export async function onWebhook(ctx: ActionCtx, repo: PaymentsRepo, payload: unknown): Promise<PaidOutcome | null> {
  const p = payload as { receiptId?: unknown; slug?: unknown } | null;
  const slug = typeof p?.slug === 'string' ? p.slug : '';
  const provider = (WEBHOOK_SLUGS as Record<string, string>)[slug];
  if (!provider || typeof p?.receiptId !== 'string') return null;
  const raw = await repo.receiptBody(ctx.tx, p.receiptId);
  if (!raw) return null;
  let parsed: ParsedPayment | null;
  try {
    parsed = PARSERS[provider]!(JSON.parse(Buffer.from(raw).toString('utf8')));
  } catch {
    return null;
  }
  if (!parsed) return null;
  const link = await repo.linkByExternal(ctx.tx, provider, parsed.externalLinkId);
  if (!link) return null;
  return applyPayment(ctx, repo, link, provider, parsed);
}
