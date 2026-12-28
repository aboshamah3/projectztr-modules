// Mailbox providers (`mailbox-providers`, provides `mailbox.provision@1`): domains and mailboxes from InboxKit
// (recommended) or Mailforge. Only `mailbox_providers.domains.buy` and `mailbox_providers.mailboxes.buy` buy, and
// core asks a person for both in every approval mode. How one item is bought only once is in purchase.ts; the
// passwords of bought mailboxes go from the provider to core (`mailboxes.connect_bought`), never through here.
import { z } from 'zod';
import {
  ZtrError,
  defineAction,
  defineTool,
  type ActionCtx,
  type Capabilities,
  type CostEstimate,
  type EstimateCtx,
  type MailboxPlatform,
  type MailboxProvisionAccount,
  type ProviderCtx,
  type ProvisionPurchase,
  type ToolDef,
} from '@ztr/sdk';
import {
  INBOXKIT_ID,
  MAILFORGE_ID,
  MAX_DOMAIN_MICROS,
  MAX_ITEMS,
  MAX_MAILBOX_MICROS,
  TOOL_ID,
  codeOf,
  detailsOf,
  factsOf,
  isOver,
  money,
  notBought,
  toMicros,
  unclearText,
  type Order,
  type OrderKind,
  type ProviderFacts,
} from './common.js';
import { createInboxkit } from './providers/inboxkit.js';
import { createMailforge } from './providers/mailforge.js';
import { DOMAIN, domainOf } from './providers/read.js';
import { sqlRepo, type Repo } from './repo.js';

export { TOOL_ID } from './common.js';
export { createInboxkit } from './providers/inboxkit.js';
export { createMailforge } from './providers/mailforge.js';

export const FOLLOW_QUEUE = `${TOOL_ID}.follow`;
/** An order is followed this long; after that a person looks at the provider. */
export const FOLLOW_DAYS = 4;
const FOLLOW_MS = FOLLOW_DAYS * 24 * 60 * 60_000;
/** A younger order without an answer may still be on its way in another call. */
const RUNNING_MS = 2 * 60_000;

type Provision = Capabilities['mailbox.provision@1'];
/** Core builds each provider's context itself. */
const CTX = undefined as unknown as ProviderCtx;

// ---- inputs and outputs ------------------------------------------------------------------------------

const ProviderIdInput = z.enum([INBOXKIT_ID, MAILFORGE_ID]).optional().describe('Which connected provider: inboxkit or mailforge. Without it the default one is used.');
const DomainName = z.string().trim().toLowerCase().regex(DOMAIN, 'a domain name such as acme.com');
const Address = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?@[^@\s]+$/, 'an address such as ada@acme.com')
  .refine((a) => DOMAIN.test(domainOf(a)), 'an address such as ada@acme.com');
const Name = z.string().trim().min(1).max(60);
const once = <T>(key: (x: T) => string) => (list: T[]) => new Set(list.map(key)).size === list.length;
const MaxUsd = z.number().min(0).max(100).describe('The most the whole purchase may cost now, in US dollars. Above it nothing is bought.');

export const Registrant = z
  .object({
    firstName: Name,
    lastName: Name,
    organization: z.string().trim().min(1).max(120).optional(),
    email: z.email().max(254),
    phone: z.string().trim().regex(/^\+[1-9]\d{6,14}$/, 'a phone number with its country code, such as +15555550123'),
    address: z.string().trim().min(1).max(200),
    city: z.string().trim().min(1).max(100),
    region: z.string().trim().min(1).max(100).describe('State, province or region. Repeat the city where there is none.'),
    postalCode: z.string().trim().min(1).max(20),
    country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'a country code of two letters, such as US'),
  })
  .strict();

export const DomainsBuyInput = z
  .object({
    providerId: ProviderIdInput,
    domains: z.array(DomainName).min(1).max(MAX_ITEMS).refine(once<string>((d) => d), 'each domain once'),
    registrant: Registrant.describe('Who the domains are registered to. It goes to the provider.'),
    maxUsd: MaxUsd,
  })
  .strict();
export const MailboxesBuyInput = z
  .object({
    providerId: ProviderIdInput,
    platform: z.enum(['google', 'microsoft']).optional().describe('InboxKit only: google (default) or microsoft.'),
    mailboxes: z
      .array(z.object({ address: Address, firstName: Name, lastName: Name }).strict())
      .min(1)
      .max(MAX_ITEMS)
      .refine(once<{ address: string }>((m) => m.address), 'each address once'),
    maxUsd: MaxUsd,
  })
  .strict();

const Usd = z.number();
const PurchaseOutput = z.object({
  providerId: z.string(),
  message: z.string(),
  chargedUsd: Usd,
  /** What the provider charges again every month for what was bought now. */
  monthlyUsd: Usd,
  items: z.array(
    z.object({
      name: z.string(),
      result: z.enum(['bought', 'already_yours', 'not_bought', 'unclear', 'not_tried']),
      reference: z.string().nullable(),
      costUsd: Usd.nullable(),
      message: z.string().nullable(),
    }),
  ),
});
type Item = z.infer<typeof PurchaseOutput>['items'][number];

const OrderView = z.object({
  providerId: z.string(),
  provider: z.string(),
  kind: z.enum(['domain', 'mailbox']),
  name: z.string(),
  platform: z.string().nullable(),
  reference: z.string().nullable(),
  state: z.enum(['buying', 'unclear', 'pending', 'active', 'ending', 'ended', 'failed']),
  stateText: z.string(),
  costUsd: Usd.nullable(),
  orderedAt: z.string(),
  renewsAt: z.string().nullable(),
  /** A mailbox that is connected in ZTR already. */
  connected: z.boolean(),
  /** A mailbox that `mailboxes.connect_bought` can connect now. */
  canConnect: z.boolean(),
});

const micros = (m: number) => m / 1_000_000;

// ---- what a purchase would cost ------------------------------------------------------------------------

interface Quote {
  /** Name -> its price now; absent: not for sale, or dearer than this version buys. */
  prices: Map<string, number>;
  totalMicros: number;
  account: MailboxProvisionAccount;
  renewalMicros: number;
}

function accountProblem(f: ProviderFacts, a: MailboxProvisionAccount, total: number): ZtrError | null {
  if (f.slots) return null;
  if (a.billingCycle !== 'monthly') {
    return notBought('conflict', `your ${f.name} account bills ${a.billingCycle}, and ZTR buys only with monthly billing. Change it at ${f.name} first`, { reason: 'billing_cycle' });
  }
  const missing = a.balanceMicros === null ? 0 : total - a.balanceMicros;
  if (missing > 0) {
    return notBought('conflict', `your ${f.name} balance is ${money(missing)} too low. Add it at ${f.payAt}; ZTR never adds money`, { reason: 'balance_too_low', missingMicros: missing });
  }
  return null;
}

function priceProblem(f: ProviderFacts, total: number, maxUsd: number, approved?: number): ZtrError | null {
  const max = toMicros(maxUsd);
  if (total > max) return notBought('conflict', `it costs ${money(total)} at ${f.name} now, more than your maximum of ${money(max)}`, { reason: 'price_above_maximum', priceMicros: total });
  if (approved === 0 && total > 0) {
    return notBought('conflict', `the request that was approved was for $0, and it costs ${money(total)} at ${f.name} now. Ask again: the new request says what it costs`, { reason: 'price_above_maximum', priceMicros: total });
  }
  if (approved !== undefined && total > approved) {
    return notBought('conflict', `it costs ${money(total)} at ${f.name} now, more than the ${money(approved)} that was approved`, { reason: 'price_above_maximum', priceMicros: total });
  }
  return null;
}

/** What an order says about buying its item: `have` and `unclear` are not bought. */
function standing(o: Order | undefined): 'buy' | 'have' | 'unclear' {
  if (!o || isOver(o, new Date())) return 'buy';
  if (o.state === 'sent') return 'unclear';
  return o.reference ? 'have' : 'buy';
}

export interface ToolJob {
  queue: string;
  everyMinutes?: number;
  singleton: boolean;
  handler(ctx: ActionCtx, payload: unknown): Promise<unknown>;
}
/** What the job runner adds to a job's context (core `JobCtx`): a short transaction of its own. */
type JobCtx = ActionCtx & { transaction?<T>(fn: (ctx: ActionCtx) => Promise<T>): Promise<T> };

export interface MailboxProvidersOptions {
  repo?: Repo;
}

export function createTool(o: MailboxProvidersOptions = {}): ToolDef & { jobs: Record<string, ToolJob> } {
  const repo = o.repo ?? sqlRepo;

  /** The provider the call names, else the default one; and only that one: nothing falls over to the other. */
  async function provider(ctx: EstimateCtx, named: string | undefined): Promise<{ f: ProviderFacts; cap: Provision }> {
    const id = named ?? (await repo.providers(ctx.tx)).find((p) => p.isDefault)?.providerId;
    const f = id === undefined ? null : factsOf(id);
    if (!f) throw new ZtrError('needs_key', 'connect InboxKit or Mailforge first (Settings, Tools & integrations, Mailbox providers)');
    return { f, cap: await ctx.capability('mailbox.provision@1', { providerId: f.id }) };
  }

  const ordersOf = async (ctx: EstimateCtx, f: ProviderFacts, kind: OrderKind): Promise<Map<string, Order>> =>
    new Map((await repo.orders(ctx.tx)).filter((x) => x.providerId === f.id && x.kind === kind).map((x) => [x.name, x]));

  /** The live prices of the names that are still to be bought. */
  async function quoteDomains(cap: Provision, names: string[]): Promise<Quote> {
    const account = await cap.account(CTX);
    const prices = new Map<string, number>();
    let renewalMicros = 0;
    for (const n of names) {
      const d = (await cap.searchDomains(CTX, { query: n, limit: 1 })).domains.find((x) => x.domain === n);
      if (!d?.available || d.priceMicros === null || d.premium || d.priceMicros > MAX_DOMAIN_MICROS) continue;
      prices.set(d.domain, d.priceMicros);
      renewalMicros += d.renewalMicros ?? d.priceMicros;
    }
    return { prices, totalMicros: sum(prices.values()), account, renewalMicros };
  }

  async function quoteMailboxes(f: ProviderFacts, cap: Provision, platform: MailboxPlatform, names: string[]): Promise<Quote> {
    const account = await cap.account(CTX);
    const listed = account.mailboxPrices.find((p) => p.platform === platform)?.priceMicros;
    if (listed === undefined) throw notBought('conflict', `${f.name} names no price for this kind of mailbox`, { reason: 'no_price' });
    if (!f.slots && account.billingCycle === 'monthly' && listed > MAX_MAILBOX_MICROS) {
      throw notBought('conflict', `a mailbox costs ${money(listed)} at ${f.name}, and this version buys none above ${money(MAX_MAILBOX_MICROS)}`, { reason: 'too_expensive' });
    }
    const unit = f.slots ? 0 : listed;
    const prices = new Map(names.map((n) => [n, unit]));
    return { prices, totalMicros: unit * names.length, account, renewalMicros: listed * names.length };
  }

  const platformOf = (f: ProviderFacts, asked: 'google' | 'microsoft' | undefined): MailboxPlatform => {
    if (asked !== undefined && !f.platforms.includes(asked)) throw notBought('invalid_input', `${f.name} has no Google or Microsoft mailboxes; leave the platform out`);
    return asked ?? f.platforms[0]!;
  };

  /**
   * Looks for the open orders in the provider's own list and writes down what it finds. Reading only. An
   * order that is not in the list stays as it is.
   */
  async function lookUp(cap: Provision, kind: OrderKind, open: Order[]): Promise<{ seen: Order; next: Order }[]> {
    if (open.length === 0) return [];
    // An order without an answer has no reference: it is looked for by name, in the whole list.
    const references = open.every((x) => x.reference !== null) ? { references: open.map((x) => x.reference!) } : {};
    const rows =
      kind === 'domain'
        ? (await cap.listDomains(CTX, references)).domains.map((d) => ({ ...d, name: d.domain, platform: null }))
        : (await cap.listMailboxes(CTX, references)).mailboxes.map((m) => ({ ...m, name: m.address }));
    return open.flatMap((seen) => {
      const mine = rows.filter((r) => (seen.reference !== null ? r.reference === seen.reference : r.name === seen.name));
      // Without a reference only an entry that is there and alive settles it: an ended or failed one may be older.
      const hit = mine.find((r) => r.state === 'active') ?? mine.find((r) => r.state === 'pending') ?? (seen.reference !== null ? mine[0] : undefined);
      if (!hit || (hit.state === seen.state && hit.renewsAt === seen.renewsAt)) return [];
      return [{ seen, next: { ...seen, state: hit.state, reference: hit.reference, platform: hit.platform ?? seen.platform, renewsAt: hit.renewsAt } }];
    });
  }

  interface Wish {
    name: string;
    buy(maxMicros: number): Promise<ProvisionPurchase>;
  }

  /** The one path of both buying actions. */
  async function purchase(
    ctx: ActionCtx,
    a: { f: ProviderFacts; cap: Provision; kind: OrderKind; wishes: Wish[]; maxUsd: number; quote(names: string[]): Promise<Quote> },
  ): Promise<z.infer<typeof PurchaseOutput>> {
    const { f, kind } = a;
    if (!(await repo.lock(ctx.tx))) throw notBought('conflict', 'another purchase is running. Try again in a minute', { reason: 'purchase_running' });
    let orders = await ordersOf(ctx, f, kind);
    const open = a.wishes.flatMap((w) => (standing(orders.get(w.name)) === 'unclear' ? [orders.get(w.name)!] : []));
    if (open.length > 0) {
      for (const { seen, next } of await lookUp(a.cap, kind, open).catch(() => [])) await repo.update(ctx.tx, seen, next);
      orders = await ordersOf(ctx, f, kind);
    }
    const items: Item[] = [];
    const todo: Wish[] = [];
    for (const w of a.wishes) {
      const o = orders.get(w.name);
      const s = standing(o);
      if (s === 'buy') todo.push(w);
      else items.push({ name: w.name, result: s === 'have' ? 'already_yours' : 'unclear', reference: o!.reference, costUsd: s === 'have' ? 0 : null, message: s === 'unclear' ? unclearText(f, w.name) : o!.state === 'ending' ? `cancelled, but not over yet. To keep it, undo the cancellation at ${f.site}` : 'ordered before; not bought again' });
    }

    let charged = 0;
    let monthly = 0;
    let firstError: unknown;
    if (todo.length > 0) {
      const q = await a.quote(todo.map((w) => w.name)).catch((err: unknown) => {
        if (detailsOf(err).charged === false) throw err;
        throw failure(err, f);
      });
      const problem = priceProblem(f, q.totalMicros, a.maxUsd, ctx.approvedMaxMicros) ?? accountProblem(f, q.account, q.totalMicros);
      if (problem) throw problem;
      // What is not for sale may be in the account already, bought on the provider's site.
      const there = q.prices.size < todo.length ? (await a.cap.listDomains(CTX, {}).catch(() => ({ domains: [] }))).domains.filter((d) => d.state === 'active' || d.state === 'pending') : [];
      let stop = false;
      for (const w of todo) {
        const price = q.prices.get(w.name);
        if (price === undefined) {
          const own = there.find((d) => d.domain === w.name);
          items.push({ name: w.name, result: own ? 'already_yours' : 'not_bought', reference: own?.reference ?? null, costUsd: 0, message: own ? 'in your account already' : `not for sale at ${f.name}, or above ${money(MAX_DOMAIN_MICROS)}` });
          continue;
        }
        if (stop) {
          items.push({ name: w.name, result: 'not_tried', reference: null, costUsd: 0, message: 'not tried, because the one before it is unclear' });
          continue;
        }
        try {
          const r = await w.buy(price);
          charged += r.costMicros;
          // A new order with a price was sent now; without one, the item was found in the account.
          const after = (await ordersOf(ctx, f, kind)).get(w.name);
          const bought = after !== undefined && after.costMicros !== null && after.orderedAt !== orders.get(w.name)?.orderedAt;
          if (bought && kind === 'mailbox') monthly += q.renewalMicros / todo.length;
          items.push({ name: w.name, result: bought ? 'bought' : 'already_yours', reference: r.reference, costUsd: micros(r.costMicros), message: null });
        } catch (err) {
          firstError ??= err;
          // The order book says what is known: an order still on it was sent, and nothing settled it.
          const sent = (await ordersOf(ctx, f, kind)).get(w.name)?.state === 'sent';
          stop = sent;
          items.push({ name: w.name, result: sent ? 'unclear' : 'not_bought', reference: null, costUsd: sent ? null : 0, message: sent ? unclearText(f, w.name) : messageOf(err, f) });
        }
      }
    }
    // Nothing happened at all: an error says it better, and an approval is not used up as if it had.
    if (items.every((i) => i.result === 'not_bought')) {
      throw firstError === undefined ? notBought('conflict', items.map((i) => `${i.name} is ${i.message!}`).join('; '), { reason: 'not_available' }) : failure(firstError, f);
    }
    return { providerId: f.id, message: summary(f, kind, items, charged, monthly), chargedUsd: micros(charged), monthlyUsd: micros(monthly), items };
  }

  // ---- actions --------------------------------------------------------------------------------------------

  const status = defineAction({
    id: 'mailbox_providers.status',
    version: 1,
    title: 'Mailbox provider accounts',
    description:
      'For each connected mailbox provider: the balance there, the price of a mailbox, how often it bills, and whether ZTR can buy domains there. Free. ZTR never adds money: the person does that on the page named in payAt.',
    input: z.object({ providerId: ProviderIdInput }).strict(),
    output: z.object({
      providers: z.array(
        z.object({
          providerId: z.string(),
          name: z.string(),
          isDefault: z.boolean(),
          ready: z.boolean(),
          message: z.string(),
          balanceUsd: Usd.nullable(),
          billingCycle: z.string().nullable(),
          mailboxPrices: z.array(z.object({ platform: z.string(), usd: Usd })),
          buysDomains: z.boolean(),
          payAt: z.string(),
        }),
      ),
    }),
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx, input) {
      const connected = (await repo.providers(ctx.tx)).filter((p) => input.providerId === undefined || p.providerId === input.providerId);
      const providers = [];
      for (const p of connected) {
        const f = factsOf(p.providerId);
        if (!f) continue;
        const base = { providerId: f.id, name: f.name, isDefault: p.isDefault, buysDomains: f.buysDomains, payAt: f.payAt };
        try {
          const a = await (await ctx.capability('mailbox.provision@1', { providerId: f.id })).account(CTX);
          const problem = accountProblem(f, a, 0);
          providers.push({
            ...base,
            ready: problem === null,
            message: problem
              ? sentence(problem.message)
              : f.slots
                ? `Mailboxes use the slots you bought at ${f.name}; ZTR cannot see how many are free. Domains are bought at ${f.site}.`
                : `Domains and mailboxes are paid from your balance there, ${money(a.balanceMicros ?? 0)} now.`,
            balanceUsd: a.balanceMicros === null ? null : micros(a.balanceMicros),
            billingCycle: f.slots ? null : a.billingCycle,
            mailboxPrices: a.mailboxPrices.map((x) => ({ platform: x.platform, usd: micros(x.priceMicros) })),
          });
        } catch (err) {
          if (codeOf(err) === null) throw err;
          providers.push({ ...base, ready: false, message: messageOf(err, f), balanceUsd: null, billingCycle: null, mailboxPrices: [] });
        }
      }
      return { providers };
    },
  });

  const search = defineAction({
    id: 'mailbox_providers.domains.search',
    version: 1,
    title: 'Search domains',
    description: 'Finds domains that are for sale, with the price of the first year: { query }, a word or a whole domain name. Free; nothing is reserved.',
    input: z.object({ providerId: ProviderIdInput, query: z.string().trim().min(2).max(100), limit: z.number().int().min(1).max(20).default(10) }).strict(),
    output: z.object({
      providerId: z.string(),
      domains: z.array(z.object({ domain: z.string(), available: z.boolean(), priceUsd: Usd.nullable(), renewalUsd: Usd.nullable(), canBuy: z.boolean(), note: z.string().nullable() })),
    }),
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx, input) {
      const { f, cap } = await provider(ctx, input.providerId);
      const { domains } = await cap.searchDomains(CTX, { query: input.query, limit: input.limit });
      return {
        providerId: f.id,
        domains: domains.map((d) => {
          const dear = d.premium === true || (d.priceMicros ?? 0) > MAX_DOMAIN_MICROS;
          const note = !d.available
            ? 'not for sale'
            : !f.buysDomains
              ? `buy it at ${f.site}`
              : dear
                ? `a premium domain; ZTR buys none above ${money(MAX_DOMAIN_MICROS)}`
                : d.priceMicros === null
                  ? `${f.name} names no price`
                  : null;
          return {
            domain: d.domain,
            available: d.available,
            priceUsd: d.priceMicros === null ? null : micros(d.priceMicros),
            renewalUsd: d.renewalMicros === undefined ? null : micros(d.renewalMicros),
            canBuy: note === null,
            note,
          };
        }),
      };
    },
  });

  const buyDomains = defineAction({
    id: 'mailbox_providers.domains.buy',
    version: 1,
    title: 'Buy domains',
    description:
      'Buys up to 5 domains for one year, paid from the balance at the provider: { domains, registrant, maxUsd }. A person approves every purchase. A domain is not refunded. The registrant (a real name, address, email and phone) goes to the provider. Above maxUsd nothing is bought. An unclear order is never sent again. Follow it with mailbox_providers.orders.list.',
    input: DomainsBuyInput,
    output: PurchaseOutput,
    effects: ['write', 'spend', 'discloses_pii'],
    permissions: ['modules:manage'],
    idempotent: true,
    estimateCost: (ctx, input): Promise<CostEstimate> =>
      estimateOr(async () => {
        const { f, cap } = await provider(ctx, input.providerId);
        if (!f.buysDomains) return buysNothing(`ZTR does not buy domains at ${f.name}. Buy them at ${f.site}`);
        const orders = await ordersOf(ctx, f, 'domain');
        const names = input.domains.filter((n) => standing(orders.get(n)) === 'buy');
        const q = await quoteDomains(cap, names);
        const problem = priceProblem(f, q.totalMicros, input.maxUsd) ?? accountProblem(f, q.account, q.totalMicros);
        if (problem) return buysNothing(problem.message);
        const left = input.domains.length - q.prices.size;
        const extra = left > 0 ? ` ${left} of ${input.domains.length} not bought: not for sale, above ${money(MAX_DOMAIN_MICROS)}, or ordered before.` : '';
        return estimate(
          q.totalMicros,
          `${money(q.totalMicros)} now for ${count(q.prices.size, 'domain')} for one year, from your ${f.name} balance. Not refunded. Nothing monthly; keeping ${q.prices.size === 1 ? 'it' : 'them'} costs about ${money(q.renewalMicros)} a year, charged by ${f.name} outside ZTR's limits.${extra}`,
        );
      }),
    async handler(ctx, input) {
      const { f, cap } = await provider(ctx, input.providerId);
      if (!f.buysDomains) throw notBought('conflict', `ZTR does not buy domains at ${f.name}. Buy them at ${f.site}, then create mailboxes on them here`, { reason: 'buy_on_site' });
      return purchase(ctx, {
        f,
        cap,
        kind: 'domain',
        maxUsd: input.maxUsd,
        quote: (names) => quoteDomains(cap, names),
        wishes: input.domains.map((domain) => ({
          name: domain,
          buy: (maxMicros) => cap.buyDomain(CTX, { domain, maxMicros, registrant: input.registrant }, { idempotencyKey: `${f.id}:domain:${domain}` }),
        })),
      });
    },
  });

  const buyMailboxes = defineAction({
    id: 'mailbox_providers.mailboxes.buy',
    version: 1,
    title: 'Buy mailboxes',
    description:
      'Buys up to 5 mailboxes on domains that are ready in the provider account: { mailboxes: [{ address, firstName, lastName }], maxUsd, platform? }. A person approves every purchase. The provider charges a mailbox again every month until it is cancelled, outside the spend limits of ZTR. Above maxUsd nothing is bought. An unclear order is never sent again. When mailbox_providers.orders.list says ready, mailboxes.connect_bought connects it.',
    input: MailboxesBuyInput,
    output: PurchaseOutput,
    effects: ['write', 'spend'],
    permissions: ['modules:manage'],
    idempotent: true,
    estimateCost: (ctx, input): Promise<CostEstimate> =>
      estimateOr(async () => {
        const { f, cap } = await provider(ctx, input.providerId);
        const orders = await ordersOf(ctx, f, 'mailbox');
        const names = input.mailboxes.map((m) => m.address).filter((n) => standing(orders.get(n)) === 'buy');
        const q = await quoteMailboxes(f, cap, platformOf(f, input.platform), names);
        const problem = priceProblem(f, q.totalMicros, input.maxUsd) ?? accountProblem(f, q.account, q.totalMicros);
        if (problem) return buysNothing(problem.message);
        // A slot costs nothing now, so a maximum of $0 would not stop one that the ticket did not name.
        if (f.slots && names.length === 0) return buysNothing('everything here was ordered before');
        const skipped = input.mailboxes.length - names.length;
        const extra = skipped > 0 ? ` ${skipped} of ${input.mailboxes.length} ordered before and not bought again.` : '';
        if (f.slots) {
          return estimate(0, `Nothing now: ${count(names.length, 'mailbox')} from the slots you pay for at ${f.name}, which bills them (about ${money(q.renewalMicros)} a month) until you give them up there, outside ZTR's limits.${extra}`);
        }
        return estimate(
          q.totalMicros,
          `${money(q.totalMicros)} now for ${count(names.length, 'mailbox')}, from your ${f.name} balance. ${f.name} charges ${money(q.renewalMicros)} again every month until you cancel, outside ZTR's limits. Paid months are not refunded.${extra}`,
        );
      }),
    async handler(ctx, input) {
      const { f, cap } = await provider(ctx, input.providerId);
      const platform = platformOf(f, input.platform);
      return purchase(ctx, {
        f,
        cap,
        kind: 'mailbox',
        maxUsd: input.maxUsd,
        quote: (names) => quoteMailboxes(f, cap, platform, names),
        wishes: input.mailboxes.map((m) => ({
          name: m.address,
          buy: (maxMicros) =>
            cap.buyMailbox(
              CTX,
              { domain: domainOf(m.address), localPart: m.address.slice(0, m.address.lastIndexOf('@')), firstName: m.firstName, lastName: m.lastName, platform, maxMicros },
              { idempotencyKey: `${f.id}:mailbox:${m.address}` },
            ),
        })),
      });
    },
  });

  const cancel = defineAction({
    id: 'mailbox_providers.mailboxes.cancel',
    version: 1,
    title: 'Cancel a mailbox',
    description:
      'Cancels one mailbox at its provider: { reference, confirm: true }, the reference from mailbox_providers.orders.list. InboxKit: it works until the end of the paid month and is not charged again. Mailforge: it is deleted at once, and its slot stays paid until the person gives it up there. Ask the person first.',
    input: z.object({ providerId: ProviderIdInput, reference: z.string().trim().min(1).max(200), confirm: z.boolean().optional() }).strict(),
    output: z.object({ providerId: z.string(), reference: z.string(), endsAt: z.string().nullable(), message: z.string() }),
    effects: ['write'],
    permissions: ['modules:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const { f, cap } = await provider(ctx, input.providerId);
      if (input.confirm !== true) {
        throw new ZtrError(
          'invalid_input',
          f.slots ? `${f.name} deletes the mailbox at once, with its mail, and the slot stays paid. Send confirm: true to do it` : 'the mailbox stops working at the end of the paid month, with its mail. Send confirm: true to do it',
          { reason: 'confirm_needed' },
        );
      }
      const known = [...(await ordersOf(ctx, f, 'mailbox')).values()].find((x) => x.reference === input.reference);
      const endsAt = known?.state === 'ended' ? null : (await cap.cancelMailbox(CTX, { reference: input.reference })).endsAt;
      const message = f.slots
        ? `The mailbox is deleted. Its slot stays, and stays paid, until you give it up at ${f.site}.`
        : endsAt
          ? `The mailbox works until ${endsAt.slice(0, 10)} and is not charged again.`
          : 'The mailbox is cancelled and is not charged again.';
      return { providerId: f.id, reference: input.reference, endsAt, message };
    },
  });

  const list = defineAction({
    id: 'mailbox_providers.orders.list',
    version: 1,
    title: 'Domain and mailbox orders',
    description:
      'The domains and mailboxes ordered through ZTR, newest first, each with its state in words. A mailbox with canConnect: true is connected with mailboxes.connect_bought { providerId, reference }. "unclear" means the provider gave no clear answer: a person looks at the account there, and ZTR does not buy it again.',
    input: z.object({ providerId: ProviderIdInput, kind: z.enum(['domain', 'mailbox']).optional() }).strict(),
    output: z.object({ orders: z.array(OrderView) }),
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    storedDataOnly: true,
    async handler(ctx, input) {
      const connected = await repo.connected(ctx.tx);
      const rows = (await repo.orders(ctx.tx)).filter((x) => (input.providerId === undefined || x.providerId === input.providerId) && (input.kind === undefined || x.kind === input.kind));
      return { orders: rows.map((x) => orderView(x, ctx.now(), connected.has(x.name))) };
    },
  });

  // ---- the follow-up ----------------------------------------------------------------------------------------

  const jobs: Record<string, ToolJob> = {
    [FOLLOW_QUEUE]: {
      queue: FOLLOW_QUEUE,
      everyMinutes: 5,
      singleton: true,
      async handler(ctx: JobCtx) {
        const now = ctx.now().getTime();
        const open = (await repo.orders(ctx.tx)).filter((x) => {
          const age = now - Date.parse(x.orderedAt);
          return age < FOLLOW_MS && (x.state === 'pending' || (x.state === 'sent' && age > RUNNING_MS));
        });
        const found: { seen: Order; next: Order }[] = [];
        for (const { providerId } of await repo.providers(ctx.tx)) {
          const mine = open.filter((x) => x.providerId === providerId);
          if (mine.length === 0) continue;
          try {
            const cap = await ctx.capability('mailbox.provision@1', { providerId });
            for (const kind of ['domain', 'mailbox'] as const) found.push(...(await lookUp(cap, kind, mine.filter((x) => x.kind === kind))));
          } catch (err) {
            if (codeOf(err) === null) throw err; // a provider that cannot be asked now is asked again next time
          }
        }
        if (found.length === 0) return;
        const save = async (c: ActionCtx) => {
          for (const { seen, next } of found) await repo.update(c.tx, seen, next);
        };
        // In a short transaction of its own: a purchase never waits for the provider's answer to this job.
        await (ctx.transaction ? ctx.transaction(save) : save(ctx));
      },
    },
  };

  const def = defineTool({
    actions: [status, search, list, buyDomains, buyMailboxes, cancel],
    providers: { [INBOXKIT_ID]: createInboxkit(), [MAILFORGE_ID]: createMailforge() },
  });
  return Object.assign(def, { jobs });
}

// ---- words ----------------------------------------------------------------------------------------------------

const sum = (xs: Iterable<number>): number => [...xs].reduce((a, b) => a + b, 0);
const count = (n: number, one: string): string => `${n} ${n === 1 ? one : one === 'mailbox' ? 'mailboxes' : `${one}s`}`;
const estimate = (maxMicros: number, basis: string): CostEstimate => ({ maxMicros, currency: 'USD', basis: basis.slice(0, 300) });
/** The ticket of a purchase that cannot happen now: core never lets a yes to it buy. */
const buysNothing = (why: string): CostEstimate => ({ ...estimate(0, `This would buy nothing: ${plain(why)}.`), buysNothing: true });
const plain = (message: string): string => message.replace(/^nothing was bought: /, '').replace(/\.$/, '');
const sentence = (message: string): string => `${plain(message).replace(/^./, (c) => c.toUpperCase())}.`;
/** Our own errors and core's: neither carries a provider's text, a key or a password. */
const messageOf = (err: unknown, f: ProviderFacts): string =>
  codeOf(err) === null ? `${f.name} could not be asked` : plain(String((err as { message?: unknown }).message ?? '')).slice(0, 300);

/** What came back from a provider or from core, as a "nothing was bought" error. */
const failure = (err: unknown, f: ProviderFacts): ZtrError => notBought((codeOf(err) as ZtrError['code'] | null) ?? 'unavailable', messageOf(err, f), detailsOf(err));

/** The estimate; a purchase that cannot happen says so on its ticket instead of having no price. */
async function estimateOr(f: () => Promise<CostEstimate>): Promise<CostEstimate> {
  try {
    return await f();
  } catch (err) {
    if (detailsOf(err).charged !== false) throw err;
    return buysNothing(String((err as Error).message));
  }
}

function summary(f: ProviderFacts, kind: OrderKind, items: Item[], charged: number, monthly: number): string {
  const n = (r: Item['result']) => items.filter((i) => i.result === r).length;
  const parts: string[] = [];
  const bought = n('bought');
  if (bought > 0) {
    parts.push(`Bought ${count(bought, kind)} at ${f.name} for ${money(charged)}.`);
    if (monthly > 0) parts.push(f.slots ? `${f.name} bills the slots, outside ZTR's limits.` : `${f.name} charges ${money(monthly)} again every month until you cancel, outside ZTR's limits.`);
    parts.push('Setting up takes from a few minutes to a few hours; the orders show when it is ready.');
  }
  if (n('already_yours') > 0) parts.push(`${count(n('already_yours'), kind)} already in your account, not bought again.`);
  if (n('not_bought') > 0) parts.push(`${count(n('not_bought'), kind)} not bought.`);
  if (n('unclear') > 0) parts.push(`${count(n('unclear'), kind)} unclear: look at your account at ${f.site}. ZTR does not buy it again.`);
  if (n('not_tried') > 0) parts.push(`${count(n('not_tried'), kind)} not tried.`);
  return parts.join(' ');
}

export function orderView(o: Order, now: Date, connected: boolean): z.infer<typeof OrderView> {
  const f = factsOf(o.providerId)!;
  const age = now.getTime() - Date.parse(o.orderedAt);
  // A cancelled mailbox is over when its paid time is.
  const over = o.state === 'ending' && o.renewsAt !== null && Date.parse(o.renewsAt) <= now.getTime();
  const state = o.state === 'sent' ? (age <= RUNNING_MS ? 'buying' : 'unclear') : over ? 'ended' : o.state;
  const isBox = o.kind === 'mailbox';
  const text = {
    buying: 'Being bought now',
    unclear: `Unclear, look at your provider: ${unclearText(f, o.name)}`,
    pending: age > FOLLOW_MS ? `Still not ready after ${FOLLOW_DAYS} days: ask ${f.name}` : `Paid, being set up at ${f.name}`,
    active: !isBox ? 'Ready for mailboxes' : connected ? 'Ready and connected' : o.platform === 'microsoft' ? 'Ready: connect it with the Microsoft sign-in' : 'Ready to connect',
    ending: o.renewsAt ? `Cancelled, works until ${o.renewsAt.slice(0, 10)}` : 'Cancelled',
    ended: 'Ended',
    failed: `${f.name} reports a problem: ask ${f.name}`,
  }[state];
  return {
    providerId: o.providerId,
    provider: f.name,
    kind: o.kind,
    name: o.name,
    platform: o.platform,
    reference: o.reference,
    state,
    stateText: text,
    costUsd: o.costMicros === null ? null : micros(o.costMicros),
    orderedAt: o.orderedAt,
    renewsAt: o.renewsAt,
    connected: isBox && connected,
    canConnect: isBox && state === 'active' && !connected && o.reference !== null && o.platform !== 'microsoft',
  };
}

const tool = createTool();
export const jobs = tool.jobs;
export default tool;
