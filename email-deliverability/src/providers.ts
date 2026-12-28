// Warm-up providers (capability mailbox.warmup@1): `mailreach` (recommended) and `warmup-inbox`.
// Both warm a mailbox the owner already connected inside the vendor's own dashboard; the tool
// never hands over mailbox credentials. The tool passes the mailbox ADDRESS as `mailboxId`; each
// vendor names a mailbox by an id of its own, so every call looks the address up in its list first.
// Every request goes through `jsonApi` (ctx.fetch, egress-checked).
//
// Paths and fields were read on 2026-12-25 from the vendors' own references
// (docs.mailreach.co/api/openapi.json and api.warmupinbox.com/api-doc).
import { ZtrError, jsonApi, type JsonApi, type JsonApiAuth, type MailboxWarmup, type MailboxWarmupStatus, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';

export const MAILREACH_ID = 'mailreach';
export const WARMUP_INBOX_ID = 'warmup-inbox';

/** The status plus what the tool also shows: the blocklist state when the vendor reports one. */
export type WarmupStatus = MailboxWarmupStatus & { blocklists?: 'clear' | 'listed' | 'unknown' };

interface Vendor {
  id: string;
  label: string;
  base: string;
  auth: JsonApiAuth;
  /** Free authenticated call used by `check`. */
  checkPath: string;
  /** The vendor's own entry for a mailbox address; null when the vendor does not have the mailbox. */
  find(api: JsonApi, address: string): Promise<Row | null>;
  start(api: JsonApi, box: Row, address: string): Promise<void>;
  stop(api: JsonApi, box: Row, address: string): Promise<void>;
  status(api: JsonApi, box: Row): Promise<WarmupStatus>;
}

type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
const unexpected = (label: string) => new ZtrError('unavailable', `${label} returned an unexpected response`);
const sameAddress = (row: Row, address: string): boolean => typeof row.email === 'string' && row.email.trim().toLowerCase() === address.trim().toLowerCase();
const score = (row: Row): { score?: number } => (typeof row.score === 'number' && Number.isFinite(row.score) ? { score: row.score } : {});

/** `clear` only when the vendor really looked at lists: no list at all is no all-clear. */
function blocklists(list: unknown, listed: (row: Row) => unknown): 'clear' | 'listed' | 'unknown' {
  const rows = Array.isArray(list) ? list.filter(isRow) : [];
  if (rows.length === 0) return 'unknown';
  return rows.some((r) => listed(r) === true) ? 'listed' : 'clear';
}

/** The id a vendor names the mailbox by, safe in a path. */
function idOf(label: string, v: unknown): string {
  if (typeof v === 'number' && Number.isSafeInteger(v)) return String(v);
  if (typeof v === 'string' && v !== '') return encodeURIComponent(v);
  throw unexpected(label);
}

const statusOf = (err: unknown): number | null => {
  const status = err instanceof ZtrError ? (err.details as { status?: unknown } | undefined)?.status : undefined;
  return typeof status === 'number' ? status : null;
};

// ---- MailReach -----------------------------------------------------------------------------------

const MAILREACH_PAGE = 50;
const MAX_PAGES = 20;

export const MAILREACH: Vendor = {
  id: MAILREACH_ID,
  label: 'MailReach',
  base: 'https://api.mailreach.co/api/v1',
  auth: { type: 'header', name: 'x-api-key', prefix: 'Bearer ' },
  checkPath: '/accounts',

  async find(api, address) {
    // `search` also matches names and parts of an address, so the exact one is picked here.
    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = await api.get<unknown>('/accounts', { query: { search: address, spamchecker: true, page } });
      if (!Array.isArray(rows)) throw unexpected('MailReach');
      const box = rows.filter(isRow).find((r) => sameAddress(r, address));
      if (box) return box;
      if (rows.length < MAILREACH_PAGE) return null;
    }
    return null;
  },
  async start(api, box, address) {
    // Pausing and resuming is all the API offers: an account that never warmed up is switched on at MailReach.
    if (box.warming_enabled === false) {
      throw new ZtrError('conflict', `warm-up is switched off for ${address} at MailReach: switch it on in the settings of this account there, then start it here`);
    }
    await api.post(`/accounts/${idOf('MailReach', box.id)}/suspend`, { suspended: false });
  },
  async stop(api, box) {
    await api.post(`/accounts/${idOf('MailReach', box.id)}/suspend`, { suspended: true });
  },
  async status(api, box) {
    const lists = await api.get<unknown>(`/domain_blacklists/${idOf('MailReach', box.id)}`).catch(() => null);
    const state = box.warming_enabled === false ? 'off' : box.suspended === true ? 'paused' : box.alive === false ? 'signed out' : 'warming';
    return { state, ...score(box), blocklists: blocklists(lists, (r) => r.listed) };
  },
};

// ---- Warmup Inbox ----------------------------------------------------------------------------------

const WARMUP_INBOX_STATES: Readonly<Record<string, string>> = { running: 'warming', paused: 'paused', error: 'needs attention', banned: 'stopped', suspended: 'stopped' };

export const WARMUP_INBOX: Vendor = {
  id: WARMUP_INBOX_ID,
  label: 'Warmup Inbox',
  base: 'https://api.warmupinbox.com/v1',
  auth: { type: 'header', name: 'x-api-key' },
  checkPath: '/account/credits',

  async find(api, address) {
    // Without `limit` the list holds every inbox; there is no filter by address.
    const body = await api.get<unknown>('/inboxes');
    if (!isRow(body) || !Array.isArray(body.items)) throw unexpected('Warmup Inbox');
    return body.items.filter(isRow).find((r) => sameAddress(r, address)) ?? null;
  },
  async start(api, box, address) {
    await api.post(`/inboxes/${idOf('Warmup Inbox', box.inbox_id)}/start`).catch((err: unknown) => {
      const status = statusOf(err);
      if (status === 409) return; // it runs already
      // The same key has just read the list, so 403 is about the plan and not about the key.
      if (status === 403) {
        throw new ZtrError('quota_exhausted', `your Warmup Inbox plan has no free place for ${address}, or their support paused it: look at this mailbox at https://app.warmupinbox.com`, { status });
      }
      if (status === 422) {
        throw new ZtrError('conflict', `Warmup Inbox cannot sign in to ${address}: check its password and mail servers at https://app.warmupinbox.com, then start it again`, { status });
      }
      if (status === 503) throw new ZtrError('unavailable', `Warmup Inbox is planning the emails of ${address} anew: try again in a few minutes`, { status });
      throw err;
    });
  },
  async stop(api, box) {
    await api.post(`/inboxes/${idOf('Warmup Inbox', box.inbox_id)}/pause`).catch((err: unknown) => {
      // 409: paused already. 422: in trouble, so it does not warm up either.
      if (![409, 422].includes(statusOf(err) ?? 0)) throw err;
    });
  },
  async status(api, box) {
    const details = await api.get<unknown>(`/inboxes/${idOf('Warmup Inbox', box.inbox_id)}`).catch(() => null);
    const health = isRow(details) && isRow(details.health_check) ? details.health_check.domain_blacklists : null;
    return {
      state: (typeof box.status === 'string' ? WARMUP_INBOX_STATES[box.status] : undefined) ?? 'unknown',
      ...score(box),
      blocklists: blocklists(isRow(health) ? health.blacklists : null, (r) => r.detected),
    };
  },
};

// ---- the capability --------------------------------------------------------------------------------

function client(v: Vendor, ctx: ProviderCtx): JsonApi {
  return jsonApi(ctx, { base: v.base, auth: v.auth, label: v.label });
}

function warmup(v: Vendor): MailboxWarmup {
  const known = async (api: JsonApi, address: string): Promise<Row> => {
    const box = await v.find(api, address);
    if (!box) throw new ZtrError('not_found', `${v.label} does not have ${address}: connect it there first, then start warm-up here`);
    return box;
  };
  return {
    async start(ctx, i) {
      const api = client(v, ctx);
      await v.start(api, await known(api, i.mailboxId), i.mailboxId);
      await ctx.usage({ costMicros: 0, units: 1, unit: 'warmup_start' });
    },
    async stop(ctx, i) {
      const api = client(v, ctx);
      await v.stop(api, await known(api, i.mailboxId), i.mailboxId);
    },
    async status(ctx, i): Promise<WarmupStatus> {
      const api = client(v, ctx);
      const box = await v.find(api, i.mailboxId);
      return box ? v.status(api, box) : { state: 'not connected', blocklists: 'unknown' };
    },
  };
}

export function createProvider(v: Vendor): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: `the ${v.label} API key is not set` };
      try {
        await client(v, ctx).get(v.checkPath);
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'mailbox.warmup@1': warmup(v) },
  };
}
