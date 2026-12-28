// What the tool's parts share: the providers' facts, the order book and the two errors of a purchase.
//
// The order book is this tool's provider store (`ProviderCtx.store`, core's `tool_kv`). For
// `mailbox.provision@1` core commits every write there at once, on its own connection, so an order is on
// record before the provider is asked to charge, and stays when the action fails, rolls back or the
// server stops. The tool has no tables of its own. An order never holds the registrant's name or address,
// a password or a key.
import { ZtrError, type ErrorCode, type MailboxPlatform, type ProviderCtx, type ProvisionState } from '@ztr/sdk';

export const TOOL_ID = 'mailbox-providers';
export const INBOXKIT_ID = 'inboxkit';
export const MAILFORGE_ID = 'mailforge';
export type ProviderId = typeof INBOXKIT_ID | typeof MAILFORGE_ID;

/** The dearest domain and mailbox this version buys: the prices `tool.json` declares for the two buying methods. */
export const MAX_DOMAIN_MICROS = 20_000_000;
export const MAX_MAILBOX_MICROS = 5_000_000;
export const MAX_ITEMS = 5;

export interface ProviderFacts {
  id: ProviderId;
  name: string;
  site: string;
  /** Where the person adds money, or buys the mailbox slots. */
  payAt: string;
  platforms: readonly MailboxPlatform[];
  /** Whether ZTR can buy a domain there. */
  buysDomains: boolean;
  /** Mailboxes come out of slots the person bought on the provider's site: buying one charges nothing now. */
  slots: boolean;
}

export const PROVIDERS: Readonly<Record<ProviderId, ProviderFacts>> = {
  inboxkit: { id: INBOXKIT_ID, name: 'InboxKit', site: 'https://app.inboxkit.com', payAt: 'https://app.inboxkit.com', platforms: ['google', 'microsoft'], buysDomains: true, slots: false },
  mailforge: { id: MAILFORGE_ID, name: 'Mailforge', site: 'https://app.mailforge.ai', payAt: 'https://app.mailforge.ai', platforms: ['smtp'], buysDomains: false, slots: true },
};

export function factsOf(id: string): ProviderFacts | null {
  return Object.hasOwn(PROVIDERS, id) ? PROVIDERS[id as ProviderId] : null;
}

/** `$9`, `$3.50`. */
export function money(micros: number): string {
  const usd = micros / 1_000_000;
  return `$${Number.isInteger(usd) ? usd : usd.toFixed(2)}`;
}
export const toMicros = (usd: number): number => Math.round(usd * 1_000_000);

// ---- the order book --------------------------------------------------------------------------------

export type OrderKind = 'domain' | 'mailbox';
/** `sent`: the provider was asked, and nothing it said settled the order yet. */
export type OrderState = 'sent' | ProvisionState;

export interface Order {
  providerId: ProviderId;
  kind: OrderKind;
  /** The domain, or the mailbox address. */
  name: string;
  platform: MailboxPlatform | null;
  state: OrderState;
  /** The provider's id of the item: what `mailboxes.connect_bought` and `.mailboxes.cancel` name. */
  reference: string | null;
  /** What it cost, or for a `sent` order what it was going to cost. Null: bought outside ZTR. */
  costMicros: number | null;
  /** ISO 8601: when the provider was asked. */
  orderedAt: string;
  renewsAt: string | null;
}

/** The item is not in the account any more, or never got there: it may be bought (again). */
export const isOver = (o: Order, now: Date): boolean =>
  o.state === 'ended' || o.state === 'failed' || (o.state === 'ending' && o.renewsAt !== null && Date.parse(o.renewsAt) <= now.getTime());

export const ORDER_PREFIX = 'order:';
export const orderKey = (providerId: string, kind: OrderKind, name: string): string => `${ORDER_PREFIX}${providerId}:${kind}:${name}`;

export function asOrder(v: unknown): Order | null {
  const o = v as Partial<Order> | null | undefined;
  if (!o || typeof o !== 'object' || typeof o.name !== 'string' || typeof o.state !== 'string' || typeof o.orderedAt !== 'string') return null;
  if (typeof o.providerId !== 'string' || !factsOf(o.providerId) || (o.kind !== 'domain' && o.kind !== 'mailbox')) return null;
  return {
    providerId: o.providerId,
    kind: o.kind,
    name: o.name,
    platform: o.platform ?? null,
    state: o.state,
    reference: typeof o.reference === 'string' ? o.reference : null,
    costMicros: typeof o.costMicros === 'number' ? o.costMicros : null,
    orderedAt: o.orderedAt,
    renewsAt: typeof o.renewsAt === 'string' ? o.renewsAt : null,
  };
}

export async function readOrder(ctx: ProviderCtx, providerId: string, kind: OrderKind, name: string): Promise<Order | null> {
  return asOrder(await ctx.store.get(orderKey(providerId, kind, name)));
}
export const writeOrder = (ctx: ProviderCtx, o: Order): Promise<void> => ctx.store.set(orderKey(o.providerId, o.kind, o.name), o);

// ---- the two ways a purchase does not happen ---------------------------------------------------------

/** Certainly nothing was charged by this call: core gives the reserved money back (`details.charged`). */
export function notBought(code: ErrorCode, message: string, details: Record<string, unknown> = {}): ZtrError {
  return new ZtrError(code, `nothing was bought: ${message}`, { ...details, charged: false });
}

/** Nobody knows whether the provider charged. It is never bought again. `asked`: this call sent the order. */
export function unclear(f: ProviderFacts, name: string, asked: boolean): ZtrError {
  return new ZtrError('outcome_unknown', unclearText(f, name), { reason: 'purchase_unclear', name, ...(asked ? {} : { charged: false }) });
}
export const unclearText = (f: ProviderFacts, name: string): string =>
  `it is unclear whether ${f.name} bought ${name}, and ZTR does not try again. Look at your account at ${f.site}: if it is there, ZTR finds it by itself; if it is not, buy it there`;

export const codeOf = (err: unknown): string | null => {
  const c = (err as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : null;
};
export const detailsOf = (err: unknown): Record<string, unknown> => {
  const d = (err as { details?: unknown } | null)?.details;
  return d !== null && typeof d === 'object' ? (d as Record<string, unknown>) : {};
};
