// Buying one item, once. The network may drop the answer after the provider charged, the server may stop,
// and the same call may come twice, so the order of the steps is the point:
//   1. look for the item in the provider's own list;
//   2. look in the order book: an order that was sent and never settled is not sent again;
//   3. read the live price, and stop when it is above the maximum or the account cannot pay it;
//   4. write the order down (committed at once), then ask the provider;
//   5. a clear refusal takes the order off the book; anything else leaves it there, after one more look.
// Neither provider documents an idempotency key, so nothing here relies on one.
import { ZtrError, type MailboxPlatform, type ProviderCtx, type ProvisionPurchase, type ProvisionState } from '@ztr/sdk';
import { codeOf, detailsOf, isOver, money, notBought, orderKey, readOrder, unclear, writeOrder, type Order, type OrderKind, type ProviderFacts } from './common.js';

/** One entry of a provider's list. */
export interface Listed {
  reference: string;
  name: string;
  platform: MailboxPlatform | null;
  state: ProvisionState;
  renewsAt: string | null;
  /** The entry stands for nothing one has: not paid (`pending`), paid back, or over. */
  gone: boolean;
}

/** The time one purchase request may take. Longer than a read: giving up early makes an order unclear. */
export const BUY_TIMEOUT_MS = 40_000;

const UNSENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

/** `ctx` whose last request is watched: `unsent()` is true when it failed before anything left the server. */
export function watched(ctx: ProviderCtx): { ctx: ProviderCtx; unsent(): boolean } {
  let unsent = false;
  const fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    unsent = false;
    try {
      return await ctx.fetch(input, init);
    } catch (err) {
      const e = err as { code?: unknown; message?: unknown; cause?: { code?: unknown } | null } | null;
      unsent =
        e?.code === 'forbidden' ||
        (e?.code === 'unavailable' && String(e.message).startsWith('could not resolve ')) ||
        UNSENT.has(String(e?.code)) ||
        UNSENT.has(String(e?.cause?.code));
      throw err;
    }
  }) as typeof globalThis.fetch;
  return { ctx: { ...ctx, fetch }, unsent: () => unsent };
}

/** The provider certainly did not charge: it refused the request, or never got it. */
function refused(err: unknown): boolean {
  const status = detailsOf(err).status;
  if (detailsOf(err).charged === false || codeOf(err) === 'needs_key') return true;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408;
}

/** `err` as a "nothing was bought" error. Our own words only: a provider's text never gets here (`jsonApi`). */
export function asNotBought(err: unknown, f: ProviderFacts): ZtrError {
  if (detailsOf(err).charged === false && err instanceof ZtrError) return err;
  if (err instanceof ZtrError) return notBought(err.code, err.message, detailsOf(err));
  return notBought('unavailable', `${f.name} could not be asked`);
}

export interface OneItem {
  facts: ProviderFacts;
  kind: OrderKind;
  name: string;
  platform: MailboxPlatform | null;
  maxMicros: number;
  /** Every entry of this name in the provider's list. Throws when the list could not be read to its end. */
  look(): Promise<Listed[]>;
  /** The live price. Throws `notBought` when it is not for sale. */
  price(): Promise<number>;
  /** Throws `notBought` when the account cannot pay that price. */
  canPay?(priceMicros: number): Promise<void>;
  /** Asks the provider. `reference: null`: it said yes without naming the item. */
  placeOrder(priceMicros: number): Promise<{ reference: string | null; costMicros?: number | undefined }>;
  /** Whether the last request failed before it was sent. */
  unsent(): boolean;
}

const RANK: readonly ProvisionState[] = ['active', 'pending', 'ending', 'failed', 'ended'];
/** The entry that stands for the item one has, if any. */
export function owned(entries: readonly Listed[]): Listed | null {
  return entries.filter((e) => !e.gone).sort((a, b) => RANK.indexOf(a.state) - RANK.indexOf(b.state))[0] ?? null;
}

export async function buyOnce(ctx: ProviderCtx, i: OneItem): Promise<ProvisionPurchase> {
  const { facts: f, kind, name } = i;
  const before = await readOrder(ctx, f.id, kind, name);
  const base: Order = {
    providerId: f.id,
    kind,
    name,
    platform: i.platform,
    state: 'sent',
    reference: null,
    costMicros: null,
    orderedAt: new Date().toISOString(),
    renewsAt: null,
  };
  // The purchase is made by now: a store that fails leaves the order `sent`, and the follow-up settles it.
  const settle = (o: Order) => writeOrder(ctx, o).catch(() => undefined);
  const found = (e: Listed, o: Order) => settle({ ...o, state: e.state, reference: e.reference, platform: e.platform ?? o.platform, renewsAt: e.renewsAt });

  let entries: Listed[];
  try {
    entries = await i.look();
  } catch (err) {
    throw before?.state === 'sent' ? unclear(f, name, false) : asNotBought(err, f);
  }
  const have = owned(entries);
  if (have) {
    await found(have, before ?? base);
    if (have.state === 'ending') throw notBought('conflict', `${name} is still in your ${f.name} account and is ending. To keep it, undo the cancellation at ${f.site}`, { reason: 'ending' });
    if (have.state === 'failed') throw notBought('conflict', `${name} is already in your ${f.name} account, but ${f.name} reports a problem with it. Ask ${f.name} for help`, { reason: 'failed_there' });
    return { reference: have.reference, costMicros: 0 };
  }
  if (before?.state === 'sent') throw unclear(f, name, false);
  // Bought before and not in the list (yet): only an entry that says it is over lets it be bought again.
  // An unpaid entry does not say that: right after a purchase the payment may still be on its way.
  const over = before !== null && (isOver(before, new Date()) || entries.some((e) => e.reference === before.reference && e.state !== 'pending'));
  if (before?.reference && !over) return { reference: before.reference, costMicros: 0 };

  let price: number;
  try {
    price = await i.price();
  } catch (err) {
    throw asNotBought(err, f);
  }
  if (price > i.maxMicros) {
    throw notBought('conflict', `${name} costs ${money(price)} at ${f.name} now, more than the ${money(i.maxMicros)} agreed for it`, { reason: 'price_above_maximum', priceMicros: price });
  }

  try {
    await i.canPay?.(price);
  } catch (err) {
    throw asNotBought(err, f);
  }

  const order: Order = { ...base, costMicros: price };
  try {
    await writeOrder(ctx, order);
  } catch {
    throw notBought('unavailable', 'the order could not be written down first');
  }
  let answer: { reference: string | null; costMicros?: number | undefined } | null = null;
  try {
    answer = await i.placeOrder(price);
  } catch (err) {
    if (i.unsent() || refused(err)) {
      await ctx.store.delete(orderKey(f.id, kind, name)).catch(() => undefined);
      throw asNotBought(err, f);
    }
  }
  if (answer?.reference) {
    const costMicros = answer.costMicros ?? price;
    await settle({ ...order, state: 'pending', reference: answer.reference, costMicros });
    return { reference: answer.reference, costMicros };
  }
  // No clear answer: it may be in the list by now.
  const late = owned(await i.look().catch(() => []));
  if (!late) throw unclear(f, name, true);
  await found(late, order);
  return { reference: late.reference, costMicros: price };
}

/** What `cancelMailbox` leaves in the order book. */
export async function noteCancelled(ctx: ProviderCtx, f: ProviderFacts, address: string, state: 'ending' | 'ended', endsAt: string | null): Promise<void> {
  const o = await readOrder(ctx, f.id, 'mailbox', address);
  if (o) await writeOrder(ctx, { ...o, state, renewsAt: endsAt }).catch(() => undefined);
}
