// Mailforge (help.salesforge.ai article 10333644 and mailforge.ai/blog/mailforge-api, read 2026-12-25):
// SMTP mailboxes out of slots the person bought on its site. Its full reference needs a sign-in, so the
// answers' field names are read leniently here. That goes for the names of the price and availability fields, how
// `GET /mailboxes` is paged, and "no free slot" as 402 (the article calls 402 "payment required" and says the
// request fails).
// A domain is not bought here: Mailforge charges it to the card on file, and no public page says what field
// names the price or the amount charged, so ZTR could not promise a maximum. "Buy it on their site."
import {
  ZtrError,
  jsonApi,
  type DomainOffer,
  type JsonApi,
  type MailServer,
  type MailboxProvision,
  type ProviderCtx,
  type ProviderImpl,
  type ProvisionState,
} from '@ztr/sdk';
import { PROVIDERS, notBought, toMicros } from '../common.js';
import { BUY_TIMEOUT_MS, buyOnce, noteCancelled, watched, type Listed } from '../purchase.js';
import { DOMAIN, MAX_PAGES, READ_TIMEOUT_MS, idOf, isRow, isoDate, num, rowsOf, str, unexpected, type Row } from './read.js';

const F = PROVIDERS.mailforge;
export const MAILFORGE_BASE = 'https://api.mailforge.ai/public';
/** The public price of one slot a month (mailforge.ai/pricing, 2026-12-25). The API names none. */
export const SLOT_MICROS = 3_000_000;
const ENDINGS = ['com', 'net', 'org', 'co', 'io'];

const client = (ctx: ProviderCtx): JsonApi =>
  jsonApi(ctx, { base: MAILFORGE_BASE, auth: { type: 'header', name: 'authorization' }, label: F.name, timeoutMs: READ_TIMEOUT_MS });

const first = (r: Row, keys: string[]): unknown => keys.map((k) => r[k]).find((v) => v !== undefined && v !== null);

/** The list in an answer: the answer itself, or under one of `keys`; null when there is none. */
function listIn(body: unknown, keys: string[]): Row[] | null {
  if (Array.isArray(body)) return rowsOf(body);
  if (!isRow(body)) return null;
  for (const k of [...keys, 'data', 'items', 'results']) {
    if (Array.isArray(body[k])) return rowsOf(body[k]);
    if (isRow(body[k])) {
      const inner = listIn(body[k], keys);
      if (inner) return inner;
    }
  }
  return null;
}
const totalIn = (body: unknown): number | null =>
  isRow(body) ? (num(first(body, ['total', 'totalCount', 'total_count', 'count'])) ?? [body.pagination, body.meta, body.data].map(totalIn).find((n) => n !== null) ?? null) : null;

/**
 * A whole list. How it is paged is not public, so pages are asked for until one brings nothing new.
 * `complete` is false when the answer names a higher total than what came.
 */
async function all(ctx: ProviderCtx, path: string, key: string, query: Record<string, string>): Promise<{ rows: Row[]; complete: boolean }> {
  const seen = new Map<string, Row>();
  let total: number | null = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = await client(ctx).get<unknown>(path, { query: { ...query, ...(page > 1 ? { page } : {}) } });
    const rows = body === undefined ? [] : listIn(body, [key]);
    if (!rows) throw unexpected(F.name);
    total = totalIn(body) ?? total;
    const before = seen.size;
    for (const r of rows) {
      const id = str(r.id);
      if (id && !seen.has(id)) seen.set(id, r);
    }
    if (seen.size === before || (total !== null && seen.size >= total)) break;
  }
  return { rows: [...seen.values()], complete: total === null || seen.size >= total };
}

const STATES: Record<string, { state: ProvisionState; gone?: true }> = {
  active: { state: 'active' },
  scheduled_for_deletion: { state: 'ending' },
  failed: { state: 'failed' },
  expired: { state: 'ended', gone: true },
  not_paid: { state: 'pending', gone: true },
};
function listed(r: Row, name: string | undefined): Listed[] {
  const reference = idOf(r.id);
  if (!reference || !name) return [];
  const status = String(r.status ?? '').toLowerCase().replace(/[\s-]+/g, '_');
  const s = Object.hasOwn(STATES, status) ? STATES[status]! : { state: 'pending' as const };
  return [{ reference, name, platform: 'smtp', state: s.state, gone: 'gone' in s, renewsAt: isoDate(first(r, ['renewsAt', 'renewalDate', 'expiresAt'])) }];
}
const mailboxRow = (r: Row): Listed[] => listed(r, str(first(r, ['email', 'address']))?.toLowerCase());
const domainRow = (r: Row): Listed[] => listed(r, str(first(r, ['domain', 'name']))?.toLowerCase());

async function mailboxes(ctx: ProviderCtx, query: Record<string, string> = {}): Promise<{ rows: Listed[]; complete: boolean }> {
  const l = await all(ctx, '/mailboxes', 'mailboxes', query);
  return { rows: l.rows.flatMap(mailboxRow), complete: l.complete };
}

/** The mailbox with this reference. A list that did not come whole cannot say "no such mailbox". */
async function oneMailbox(ctx: ProviderCtx, reference: string): Promise<Listed> {
  const l = await mailboxes(ctx);
  const box = l.rows.find((m) => m.reference === reference);
  if (box) return box;
  throw l.complete ? new ZtrError('not_found', 'Mailforge knows no mailbox with this reference') : new ZtrError('unavailable', 'your Mailforge list could not be read to its end');
}

function offer(r: Row): DomainOffer[] {
  const domain = str(first(r, ['domain', 'name', 'domainName']))?.toLowerCase();
  const available = first(r, ['available', 'isAvailable', 'is_available']);
  if (!domain || !DOMAIN.test(domain) || typeof available !== 'boolean') return [];
  const price = num(first(r, ['price', 'purchasePrice', 'registrationPrice']));
  return [{ domain, available, priceMicros: available && price !== null && price > 0 ? toMicros(price) : null }];
}

/** One mail server out of a credentials answer: `{ smtp: { host, port } }` or `{ smtpHost, smtpPort }`. */
function server(r: Row, kind: 'smtp' | 'imap'): { server: MailServer; user: string | null; password: string | null } | null {
  const inner = isRow(r[kind]) ? (r[kind] as Row) : {};
  const pick = (names: string[]) => str(first(inner, names.map((n) => n.toLowerCase())) ?? first(r, names.flatMap((n) => [`${kind}${n}`, `${kind}_${n.toLowerCase()}`])));
  const host = pick(['Host', 'Hostname']);
  const port = Number(pick(['Port']));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return { server: { host, port, secure: port === 465 || port === 993 }, user: pick(['Username', 'User']), password: pick(['Password', 'Pass']) };
}

export const mailforgeProvision: MailboxProvision = {
  async account(ctx) {
    await client(ctx).get('/workspaces');
    // Neither a balance nor the free slots are in the public API.
    return { balanceMicros: null, billingCycle: 'monthly', mailboxPrices: [{ platform: 'smtp', priceMicros: SLOT_MICROS }] };
  },

  async searchDomains(ctx, i) {
    const query = i.query.trim().toLowerCase();
    const word = query.replace(/[^a-z0-9-]+/g, '');
    if (word === '') throw new ZtrError('invalid_input', 'search with a word or a whole domain name, for example acme or acme.com');
    const names = DOMAIN.test(query) ? [query] : ENDINGS.map((e) => `${word}.${e}`);
    const rows = listIn(await client(ctx).post('/check-domain-availability-bulk', { domains: names }), ['domains']);
    if (!rows) throw unexpected(F.name);
    return { domains: rows.flatMap(offer).slice(0, i.limit) };
  },

  async buyDomain() {
    throw notBought('conflict', `ZTR does not buy domains at Mailforge. Buy it at ${F.site}, then create mailboxes on it here`, { reason: 'buy_on_site' });
  },

  async listDomains(ctx, i) {
    const l = await all(ctx, '/domains', 'domains', {});
    const rows = l.rows.flatMap(domainRow).filter((d) => (i.references ? i.references.includes(d.reference) : !(d.gone && d.state === 'pending')));
    return { domains: rows.map((d) => ({ reference: d.reference, domain: d.name, state: d.state, renewsAt: d.renewsAt })) };
  },

  async buyMailbox(ctx, i) {
    const address = `${i.localPart}@${i.domain}`;
    if (i.platform !== 'smtp') throw notBought('invalid_input', 'Mailforge has its own mailboxes (smtp), no Google or Microsoft ones');
    const w = watched(ctx);
    return buyOnce(ctx, {
      facts: F,
      kind: 'mailbox',
      name: address,
      platform: 'smtp',
      maxMicros: i.maxMicros,
      unsent: w.unsent,
      // A list cut short does not stop the order: it is on the book, and an address takes one slot at most.
      look: async () => (await mailboxes(ctx, { search: address })).rows.filter((m) => m.name === address),
      price: async () => {
        const d = (await all(ctx, '/domains', 'domains', { search: i.domain })).rows.flatMap(domainRow).filter((x) => x.name === i.domain && !x.gone);
        if (d.length === 0) throw notBought('not_found', `${i.domain} is not in your Mailforge account`, { reason: 'no_domain' });
        if (!d.some((x) => x.state === 'active')) throw notBought('conflict', `${i.domain} is not ready at Mailforge yet`, { reason: 'domain_not_ready' });
        // The slot is paid for already, and a mailbox without a free slot is refused.
        return 0;
      },
      placeOrder: async () => {
        const body = await client(w.ctx)
          .post<unknown>('/mailboxes', { mailboxes: [{ email: address, firstName: i.firstName, lastName: i.lastName }] }, { timeoutMs: BUY_TIMEOUT_MS })
          .catch((err: unknown) => {
            const status = err instanceof ZtrError ? (err.details as { status?: unknown } | undefined)?.status : undefined;
            if (typeof status === 'number' && [400, 402, 409, 422].includes(status)) {
              throw notBought('conflict', `Mailforge refused ${address}. Most often no mailbox slot is free: buy slots at ${F.payAt}, then try again`, { reason: 'no_free_slot' });
            }
            throw err;
          });
        const row = (listIn(body, ['mailboxes']) ?? []).flatMap(mailboxRow).find((m) => m.name === address);
        return { reference: row?.reference ?? null, costMicros: 0 };
      },
    });
  },

  async listMailboxes(ctx, i) {
    const l = await mailboxes(ctx);
    const rows = l.rows.filter((m) => !i.references || i.references.includes(m.reference));
    return { mailboxes: rows.map((m) => ({ reference: m.reference, address: m.name, platform: 'smtp', state: m.state, renewsAt: m.renewsAt })) };
  },

  /** Mailforge deletes the mailbox; the slot stays, and stays paid, until the person gives it up there. */
  async cancelMailbox(ctx, i) {
    const box = await oneMailbox(ctx, i.reference);
    if (box.state !== 'ending') await client(ctx).delete(`/mailboxes/${encodeURIComponent(i.reference)}`);
    await noteCancelled(ctx, F, box.name, 'ended', null);
    return { endsAt: null };
  },

  async credentials(ctx, i) {
    const box = await oneMailbox(ctx, i.reference);
    if (box.gone) throw new ZtrError('not_found', 'Mailforge knows no mailbox with this reference');
    if (box.state !== 'active') throw new ZtrError('conflict', 'this mailbox is not ready yet');
    // Searched by address, so that the answer holds as few other passwords as Mailforge allows.
    const rows = (await all(ctx, '/mailboxes', 'mailboxes', { search: box.name, with_credentials: 'true' })).rows;
    const row = rows.find((r) => str(r.id) === i.reference);
    const login = row ? { ...row, ...(isRow(row.credentials) ? row.credentials : {}) } : {};
    const smtp = server(login, 'smtp');
    const imap = server(login, 'imap');
    const password = smtp?.password ?? str(login.password);
    if (!smtp || !imap || !password) throw unexpected(F.name);
    // One login is all core keeps: a mailbox whose two servers want different passwords cannot be connected.
    if (imap.password !== null && imap.password !== password) throw unexpected(F.name);
    const username = smtp.user ?? str(login.username);
    return { signIn: 'password', address: box.name, password, ...(username && username.toLowerCase() !== box.name ? { username } : {}), smtp: smtp.server, imap: imap.server };
  },
};

export function createMailforge(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the Mailforge API key is not set' };
      try {
        await client(ctx).get('/workspaces');
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'mailbox.provision@1': mailforgeProvision },
  };
}
