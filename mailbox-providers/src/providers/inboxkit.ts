// InboxKit (docs.inboxkit.com, read 2026-12-25): Google and Microsoft mailboxes, and domains.
// Every purchase is paid from the account's balance (`use_wallet_balance: true`), so no payment page
// opens and no subscription slot is used. The tool never adds money, and never changes automatic top-up,
// a plan or a payment method. Webhooks are not used: InboxKit's mailbox events carry passwords.
// Its account page says "Prices are in USD"; the domain check itself names no currency.
// The login answer of a Google mailbox names no servers, so Google's public ones are used.
import {
  ZtrError,
  jsonApi,
  type DomainOffer,
  type JsonApi,
  type MailboxPlatform,
  type MailboxProvision,
  type MailboxProvisionAccount,
  type OptionsPage,
  type ProviderCtx,
  type ProviderImpl,
  type ProvisionState,
} from '@ztr/sdk';
import { MAX_DOMAIN_MICROS, PROVIDERS, money, notBought, toMicros } from '../common.js';
import { BUY_TIMEOUT_MS, buyOnce, noteCancelled, watched, type Listed } from '../purchase.js';
import { DOMAIN, MAX_PAGES, READ_TIMEOUT_MS, idOf, isRow, isoDate, num, rowsOf, str, unexpected, type Row } from './read.js';

const F = PROVIDERS.inboxkit;
export const INBOXKIT_BASE = 'https://api.inboxkit.com/v1/api';
const PAGE = 100;

const client = (ctx: ProviderCtx): JsonApi => jsonApi(ctx, { base: INBOXKIT_BASE, auth: { type: 'bearer' }, label: F.name, timeoutMs: READ_TIMEOUT_MS });

/** An answer with `error: true` under HTTP 200 is a failure too. */
function ok(body: unknown): Row {
  if (!isRow(body) || body.error === true) throw unexpected(F.name);
  return body;
}

// ---- workspace ----------------------------------------------------------------------------------------

async function workspaces(ctx: ProviderCtx): Promise<{ id: string; name: string }[]> {
  const body = ok(await client(ctx).get('/workspaces/list'));
  if (!Array.isArray(body.workspaces)) throw unexpected(F.name);
  return rowsOf(body.workspaces).flatMap((w) => {
    const id = idOf(w.uid);
    return id ? [{ id, name: str(w.name) ?? id }] : [];
  });
}

/** Everything but the account belongs to one workspace: the one in the settings, else the only one there is. */
async function workspace(ctx: ProviderCtx): Promise<{ headers: Record<string, string> }> {
  const chosen = str((ctx.settings as { inboxkitWorkspaceId?: unknown } | null)?.inboxkitWorkspaceId);
  if (chosen) return { headers: { 'x-workspace-id': chosen } };
  const all = await workspaces(ctx);
  if (all.length === 0) throw new ZtrError('conflict', 'your InboxKit account has no workspace yet; create one at InboxKit first');
  if (all.length > 1) throw new ZtrError('conflict', 'your InboxKit account has several workspaces; choose one in the settings of InboxKit (Settings, Tools & integrations)', { reason: 'choose_workspace' });
  return { headers: { 'x-workspace-id': all[0]!.id } };
}

/** Every entry of a paged list. Throws when it does not end: "not in the list" must be certain. */
async function pages(ctx: ProviderCtx, ws: { headers: Record<string, string> }, path: string, key: string, filter: Row): Promise<Row[]> {
  const out: Row[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = ok(await client(ctx).post(path, { ...filter, page, limit: PAGE }, ws));
    if (!Array.isArray(body[key])) throw unexpected(F.name);
    const rows = rowsOf(body[key]);
    out.push(...rows);
    const total = num(body.total);
    const last = num(body.pages);
    if (rows.length === 0 || (total !== null ? out.length >= total : last !== null ? page >= last : rows.length < PAGE)) return out;
  }
  throw new ZtrError('unavailable', 'your InboxKit list is too long to be read to its end');
}

// ---- account and prices ---------------------------------------------------------------------------------

async function account(ctx: ProviderCtx): Promise<MailboxProvisionAccount> {
  const b = ok(await client(ctx).get('/account'));
  const balance = num(b.credits_remaining);
  const cycle = b.mailbox_renewal_cycle;
  if (balance === null || (cycle !== 'monthly' && cycle !== 'quarterly' && cycle !== 'yearly')) throw unexpected(F.name);
  // The two prices are per month; a purchase is charged for one whole cycle.
  const months = { monthly: 1, quarterly: 3, yearly: 12 }[cycle];
  const price = (platform: MailboxPlatform, v: unknown) => {
    const usd = num(v);
    return usd !== null && usd > 0 ? [{ platform, priceMicros: toMicros(usd * months) }] : [];
  };
  return {
    balanceMicros: toMicros(balance),
    billingCycle: cycle,
    mailboxPrices: [...price('google', b.credits_per_google_mailbox), ...price('microsoft', b.credits_per_ms_outlook_mailbox)],
  };
}

/** The account may pay `price` now: it bills by the month and its balance is enough. */
function assertCanPay(a: MailboxProvisionAccount, price: number): void {
  if (a.billingCycle !== 'monthly') {
    throw notBought('conflict', `your InboxKit account bills ${a.billingCycle}, and ZTR buys only with monthly billing. Change it at InboxKit first`, { reason: 'billing_cycle' });
  }
  const missing = price - (a.balanceMicros ?? 0);
  if (missing > 0) {
    throw notBought('conflict', `your InboxKit balance is ${money(missing)} too low. Add it at ${F.payAt}; ZTR never adds money`, { reason: 'balance_too_low', missingMicros: missing });
  }
}

async function oneDomain(ctx: ProviderCtx, domain: string): Promise<DomainOffer> {
  const b = ok(await client(ctx).get('/domains/available', { query: { domain } }));
  if (typeof b.available !== 'boolean') throw unexpected(F.name);
  const price = num(b.registration_price);
  const renewal = num(b.renewal_price);
  const available = b.available && b.banned !== true;
  return {
    domain,
    available,
    priceMicros: available && price !== null && price > 0 ? toMicros(price) : null,
    ...(renewal !== null && renewal > 0 ? { renewalMicros: toMicros(renewal) } : {}),
  };
}

// ---- lists --------------------------------------------------------------------------------------------------

const DOMAIN_STATES: Record<string, { state: ProvisionState; gone?: true }> = {
  active: { state: 'active' },
  scheduled_for_deletion: { state: 'ending' },
  not_connected: { state: 'failed' },
  expired_propagation: { state: 'failed' },
  inactive: { state: 'failed' },
  cancelled: { state: 'ended', gone: true },
  deleted: { state: 'ended', gone: true },
  // Paid back, or the payment did not go through.
  refunded: { state: 'failed', gone: true },
  refunded_due_to_banned_keywords: { state: 'failed', gone: true },
  payment_failed: { state: 'failed', gone: true },
  no_longer_available: { state: 'failed', gone: true },
  // Not paid (yet).
  pending_payment: { state: 'pending', gone: true },
  cart: { state: 'pending', gone: true },
};
const MAILBOX_STATES: Record<string, { state: ProvisionState; gone?: true }> = {
  active: { state: 'active' },
  scheduled_for_cancellation: { state: 'ending' },
  cancelled: { state: 'ended', gone: true },
  deleted: { state: 'ended', gone: true },
  archived: { state: 'ended', gone: true },
  failed: { state: 'failed' },
  suspended: { state: 'failed' },
  inactive: { state: 'failed' },
  renewal_failed: { state: 'failed' },
};
/** A status this version does not know counts as "on its way": the item exists, and is not bought again. */
const stateOf = (table: typeof DOMAIN_STATES, status: unknown) => {
  const known = typeof status === 'string' && Object.hasOwn(table, status) ? table[status]! : { state: 'pending' as const };
  return { state: known.state, gone: 'gone' in known };
};

function domainRow(r: Row): Listed[] {
  const reference = idOf(r.uid);
  const name = str(r.name)?.toLowerCase();
  if (!reference || !name || !DOMAIN.test(name)) return [];
  return [{ reference, name, platform: null, ...stateOf(DOMAIN_STATES, r.status), renewsAt: isoDate(r.renewal_date) }];
}
function mailboxRow(r: Row): Listed[] {
  const reference = idOf(r.uid);
  const user = str(r.username);
  const domain = str(r.domain_name);
  if (!reference || !user || !domain) return [];
  const platform = r.platform === 'GOOGLE' ? 'google' : r.platform === 'MICROSOFT' || r.platform === 'AZURE' ? 'microsoft' : null;
  return [{ reference, name: `${user}@${domain}`.toLowerCase(), platform, ...stateOf(MAILBOX_STATES, r.status), renewsAt: isoDate(r.renewal_date) }];
}

type Ws = Awaited<ReturnType<typeof workspace>>;
const domains = async (ctx: ProviderCtx, ws: Ws, filter: Row): Promise<Listed[]> => (await pages(ctx, ws, '/domains/list', 'domains', filter)).flatMap(domainRow);
const mailboxes = async (ctx: ProviderCtx, ws: Ws, filter: Row): Promise<Listed[]> => (await pages(ctx, ws, '/mailboxes/list', 'mailboxes', filter)).flatMap(mailboxRow);
const byReference = (references: string[] | undefined): Row => (references ? { uids: references } : {});
/** The entries asked for. Without references an unpaid entry is left out: it would look like a purchase. */
const wanted = (rows: Listed[], references: string[] | undefined) => rows.filter((r) => (references ? references.includes(r.reference) : !(r.gone && r.state === 'pending')));

// ---- the capability -------------------------------------------------------------------------------------------

export const inboxkitProvision: MailboxProvision = {
  account,

  async searchDomains(ctx, i) {
    const query = i.query.trim().toLowerCase();
    if (DOMAIN.test(query)) return { domains: [await oneDomain(ctx, query)] };
    const keyword = query.replace(/[^a-z0-9-]+/g, '');
    if (keyword === '') throw new ZtrError('invalid_input', 'search with a word or a whole domain name, for example acme or acme.com');
    const b = ok(await client(ctx).post('/domains/search', { page: 1, num: i.limit, keyword, registration_years: 1, show_unavailable: false, check_banned: true }));
    if (!Array.isArray(b.domains)) throw unexpected(F.name);
    return {
      domains: rowsOf(b.domains).slice(0, i.limit).flatMap((r) => {
        const domain = str(r.name)?.toLowerCase();
        if (!domain || !DOMAIN.test(domain)) return [];
        const available = r.available === true && r.banned !== true;
        const price = num(r.price);
        return [{ domain, available, priceMicros: available && price !== null && price > 0 ? toMicros(price) : null, ...(r.is_premium === true ? { premium: true } : {}) }];
      }),
    };
  },

  async buyDomain(ctx, i) {
    const w = watched(ctx);
    let ws: Ws | undefined;
    return buyOnce(ctx, {
      facts: F,
      kind: 'domain',
      name: i.domain,
      platform: null,
      maxMicros: Math.min(i.maxMicros, MAX_DOMAIN_MICROS),
      unsent: w.unsent,
      look: async () => (await domains(ctx, (ws ??= await workspace(ctx)), { keywords: i.domain })).filter((d) => d.name === i.domain),
      price: async () => {
        const offer = await oneDomain(ctx, i.domain);
        if (!offer.available || offer.priceMicros === null) throw notBought('conflict', `${i.domain} is not for sale at InboxKit`, { reason: 'not_available' });
        return offer.priceMicros;
      },
      canPay: async (price) => assertCanPay(await account(ctx), price),
      placeOrder: async () => {
        const r = i.registrant;
        const body = await client(w.ctx).post<unknown>(
          '/domains/register',
          {
            domains: [{ name: i.domain, registration_years: 1 }],
            use_wallet_balance: true,
            contact_details: {
              first_name: r.firstName,
              last_name: r.lastName,
              ...(r.organization ? { organization: r.organization } : {}),
              email: r.email,
              phone: r.phone,
              address_line1: r.address,
              city: r.city,
              state: r.region ?? r.city,
              postal_code: r.postalCode,
              country: r.country,
            },
          },
          { ...ws!, timeoutMs: BUY_TIMEOUT_MS },
        );
        const b = ok(body);
        // A payment page instead of the balance: nobody pays there, so nothing is charged.
        if (b.url !== undefined || b.session_id !== undefined) {
          throw notBought('conflict', 'InboxKit asked for a card payment instead of using the balance. ZTR opens no payment page', { reason: 'payment_page' });
        }
        const cost = num(b.total_cost);
        return { reference: Array.isArray(b.domain_uids) ? idOf(b.domain_uids[0]) : null, ...(cost !== null && cost >= 0 ? { costMicros: toMicros(cost) } : {}) };
      },
    });
  },

  async listDomains(ctx, i) {
    const rows = await domains(ctx, await workspace(ctx), byReference(i.references));
    return { domains: wanted(rows, i.references).map((d) => ({ reference: d.reference, domain: d.name, state: d.state, renewsAt: d.renewsAt })) };
  },

  async buyMailbox(ctx, i) {
    const address = `${i.localPart}@${i.domain}`;
    if (i.platform !== 'google' && i.platform !== 'microsoft') throw notBought('invalid_input', 'InboxKit sells Google and Microsoft mailboxes');
    const w = watched(ctx);
    let ws: Ws | undefined;
    return buyOnce(ctx, {
      facts: F,
      kind: 'mailbox',
      name: address,
      platform: i.platform,
      maxMicros: i.maxMicros,
      unsent: w.unsent,
      look: async () => (await mailboxes(ctx, (ws ??= await workspace(ctx)), { domain: i.domain })).filter((m) => m.name === address),
      price: async () => {
        const d = (await domains(ctx, ws!, { keywords: i.domain })).filter((x) => x.name === i.domain && !x.gone);
        if (d.length === 0) throw notBought('not_found', `${i.domain} is not in your InboxKit account`, { reason: 'no_domain' });
        if (!d.some((x) => x.state === 'active')) throw notBought('conflict', `${i.domain} is not ready at InboxKit yet. Try again when its order says it is ready`, { reason: 'domain_not_ready' });
        const a = await account(ctx);
        const price = a.mailboxPrices.find((p) => p.platform === i.platform)?.priceMicros;
        if (price === undefined) throw notBought('conflict', 'InboxKit names no price for this kind of mailbox', { reason: 'no_price' });
        return price;
      },
      canPay: async (price) => assertCanPay(await account(ctx), price),
      placeOrder: async () => {
        const body = await client(w.ctx)
          .post<unknown>(
            '/mailboxes/buy',
            {
              use_wallet_balance: true,
              warmup_addon_enabled: false,
              mailboxes: [{ first_name: i.firstName, last_name: i.lastName, username: i.localPart, platform: i.platform === 'google' ? 'GOOGLE' : 'MICROSOFT', domain_name: i.domain }],
            },
            { ...ws!, timeoutMs: BUY_TIMEOUT_MS },
          )
          .catch((err: unknown) => {
            const status = err instanceof ZtrError ? (err.details as { status?: unknown } | undefined)?.status : undefined;
            if (status === 402) throw notBought('conflict', `your InboxKit balance is too low for ${address}. Add money at ${F.payAt}; ZTR never adds money`, { reason: 'balance_too_low' });
            if (status === 400) {
              throw notBought('invalid_input', `InboxKit refused ${address}. A domain holds at most 5 mailboxes, all Google or all Microsoft, and its first mailbox must not be cancelled`, { reason: 'refused' });
            }
            throw err;
          });
        const row = rowsOf(ok(body).mailboxes).flatMap(mailboxRow).find((m) => m.name === address);
        return { reference: row?.reference ?? null };
      },
    });
  },

  async listMailboxes(ctx, i) {
    const rows = await mailboxes(ctx, await workspace(ctx), byReference(i.references));
    return { mailboxes: wanted(rows, i.references).map((m) => ({ reference: m.reference, address: m.name, platform: m.platform ?? 'google', state: m.state, renewsAt: m.renewsAt })) };
  },

  async cancelMailbox(ctx, i) {
    const ws = await workspace(ctx);
    const box = (await mailboxes(ctx, ws, { uids: [i.reference] })).find((m) => m.reference === i.reference);
    if (!box) throw new ZtrError('not_found', 'InboxKit knows no mailbox with this reference');
    if (box.state === 'ended') return { endsAt: null };
    const data = ok(await client(ctx).post('/mailboxes/cancel', { uids: [i.reference] }, ws)).data;
    if (!isRow(data)) throw unexpected(F.name);
    const inList = (key: string) => rowsOf(data[key]).find((r) => str(r.uid) === i.reference);
    const done = inList('scheduled') ?? inList('already_scheduled');
    if (!done && !inList('already_cancelled')) throw new ZtrError('outcome_unknown', `InboxKit did not confirm the cancellation of ${box.name}. Look at ${F.site}`);
    const endsAt = done ? (isoDate(done.scheduled_date) ?? box.renewsAt) : null;
    await noteCancelled(ctx, F, box.name, done ? 'ending' : 'ended', endsAt);
    return { endsAt };
  },

  async credentials(ctx, i) {
    const ws = await workspace(ctx);
    const box = (await mailboxes(ctx, ws, { uids: [i.reference] })).find((m) => m.reference === i.reference);
    if (!box || box.gone) throw new ZtrError('not_found', 'InboxKit knows no mailbox with this reference');
    if (box.platform === 'microsoft') return { signIn: 'microsoft', address: box.name };
    if (box.state !== 'active' && box.state !== 'ending') throw new ZtrError('conflict', 'this mailbox is not ready yet');
    const b = ok(await client(ctx).get('/mailboxes/show-credentials', { ...ws, query: { uid: i.reference } }));
    // Google takes only an app password over SMTP and IMAP. The account password and the 2-step secret stay unread.
    const password = str(b.app_password)?.replace(/\s+/g, '');
    if (!password) throw new ZtrError('conflict', 'this mailbox has no app password yet');
    return {
      signIn: 'password',
      address: box.name,
      password,
      smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
      imap: { host: 'imap.gmail.com', port: 993, secure: true },
    };
  },
};

export function createInboxkit(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the InboxKit API key is not set' };
      try {
        await account(ctx);
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    options: {
      resources: ['workspaces'],
      async list(ctx, query): Promise<OptionsPage> {
        const search = query.search?.trim().toLowerCase() ?? '';
        const items = (await workspaces(ctx)).filter((w) => w.name.toLowerCase().includes(search));
        return { items: items.slice(0, 50).map((w) => ({ value: w.id, label: w.name })), nextCursor: null };
      },
    },
    capabilities: { 'mailbox.provision@1': inboxkitProvision },
  };
}
