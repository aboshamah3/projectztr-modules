// The `unipile` provider (mode `api`, risk high): sends LinkedIn connection invites through the
// connected LinkedIn account on Unipile. Every call goes through `ctx.fetch` to `*.unipile.com`,
// authenticated with the `X-API-KEY` header.
// The core uses it only after a person acknowledged the account risk (`tools.acknowledge_risk`),
// and sends only through the outbound gate with a human approval per message.
//
// Unipile runs two versions side by side (developer.unipile.com, read 2026-12-25). Which one an
// account is on shows in the settings:
// - v2, where new accounts start: one host for everybody, account ids that begin with `acc_`, no DSN.
// - v1: a host of the account's own (the DSN setting).
// Both want LinkedIn's own id of the person (`ACo…`), so a public name is looked up first.
import { ZtrError, jsonApi, type JsonApi, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { MEMBER_ID, inviteTransport, sendOnce, settingsOf, statusOf, unclear, type InviteSender, type Settings } from './common.js';

export const UNIPILE_ID = 'unipile';
export const UNIPILE_V2_HOST = 'api.unipile.com';

type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
const rowOf = (v: unknown): Row => (isRow(v) ? v : {});
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

const signedOut = () => new ZtrError('auth_expired', 'your LinkedIn account is signed out at Unipile: sign in to LinkedIn again in the Unipile dashboard');
const invited = () => new ZtrError('conflict', 'you already invited this person on LinkedIn, so no new invite was sent');
const connected = () => new ZtrError('conflict', 'you are already connected with this person on LinkedIn, so no invite was sent');
const atLimit = () => new ZtrError('quota_exhausted', 'LinkedIn says your account reached its limit for invites: wait some days, and send fewer a day', { reason: 'linkedin_limit' });
const plan = () => new ZtrError('forbidden', 'your Unipile plan is not active or does not cover this: look at your plan in the Unipile dashboard');
const unreachable = () => new ZtrError('invalid_input', 'this person cannot be invited on LinkedIn: check that their address opens there');

/** What a refusal means, by the last part of Unipile's error type (`errors/already_connected`). */
const REFUSALS: Readonly<Record<string, () => ZtrError>> = {
  disconnected_account: signedOut,
  disconnected_feature: signedOut,
  checkpoint_error: signedOut,
  account_restricted: () => new ZtrError('forbidden', 'LinkedIn has restricted your account: open LinkedIn yourself, follow what it asks, and pause Unipile here until it is solved'),
  subscription_required: plan,
  feature_not_subscribed: plan,
  inactive_subscription: plan,
  cannot_resend_yet: atLimit,
  limit_exceeded: atLimit,
  usage_limit_reached: atLimit,
  already_invited_recently: invited,
  already_connected: connected,
  connection_limit_reached: () => new ZtrError('conflict', 'LinkedIn allows no more connections for this person or for you'),
  invalid_recipient: unreachable,
  cannot_invite_attendee: unreachable,
  blocked_recipient: unreachable,
  user_unreachable: unreachable,
};

/** The two versions behind one shape: how a person is looked up, invited, and how the account is checked. */
interface Version {
  person(name: string): Promise<{ id: string; connected: boolean; invited: boolean }>;
  invite(personId: string, note: string): Promise<string>;
  /** Null when the account can send, else why not. */
  problem(): Promise<string | null>;
}

const ACCEPTED = 'Unipile accepted the key, but';
const NOT_THERE = `${ACCEPTED} the saved account id is not one of the connected accounts. Copy the id again from the Unipile dashboard, then save it in the settings.`;
const NOT_LINKEDIN = `${ACCEPTED} the saved account is not a LinkedIn account. Copy the id of your LinkedIn account from the Unipile dashboard, then save it in the settings.`;
const SIGNED_OUT = `${ACCEPTED} your LinkedIn account is signed out there. Sign in to LinkedIn again in the Unipile dashboard, then click Check.`;
const TROUBLE = `${ACCEPTED} its connection to your LinkedIn account does not work right now. Look at the account in the Unipile dashboard, then click Check.`;
const SET_ACCOUNT = 'set the Unipile account id in the settings';
const SET_HOST = 'set the Unipile API host (DSN) in the settings; only an account id that starts with acc_ works without it';

/** The JSON helper, with every refusal turned into words by Unipile's error type (its own text is never repeated). */
function api(ctx: ProviderCtx, host: string, path: string): JsonApi {
  let type = '';
  const seen: ProviderCtx = {
    ...ctx,
    secret: () => ctx.secret(),
    fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const res = await ctx.fetch(input, init);
      if (res.status < 400) return res;
      const body = await res.text().catch(() => '');
      try {
        type = text(rowOf(JSON.parse(body)).type);
      } catch {
        type = '';
      }
      return new Response(null, { status: res.status, headers: res.headers });
    }) as typeof fetch,
  };
  const raw = jsonApi(seen, { base: `https://${host}${path}`, auth: { type: 'header', name: 'X-API-KEY' }, label: 'Unipile' });
  const worded = async <T>(call: Promise<T>): Promise<T> => {
    try {
      return await call;
    } catch (err) {
      const status = statusOf(err);
      if (status === null || status === 429 || status >= 500) throw err;
      // On v2 a refused sign-in of the LinkedIn account is `provider/…`, a refused key `api/…`.
      if (status === 401 && type.startsWith('provider/')) throw signedOut();
      const key = type.split('/').pop() ?? '';
      throw Object.hasOwn(REFUSALS, key) ? REFUSALS[key]!() : err;
    }
  };
  return {
    get: (p, r) => worded(raw.get(p, r)),
    delete: (p, r) => worded(raw.delete(p, r)),
    post: (p, b, r) => worded(raw.post(p, b, r)),
    put: (p, b, r) => worded(raw.put(p, b, r)),
    patch: (p, b, r) => worded(raw.patch(p, b, r)),
  };
}

function v1(ctx: ProviderCtx, host: string, accountId: string | undefined): Version {
  const unipile = api(ctx, host, '/api/v1');
  return {
    async person(name) {
      const p = rowOf(await unipile.get(`/users/${encodeURIComponent(name)}`, { query: { account_id: accountId } }));
      const invitation = rowOf(p.invitation);
      return { id: text(p.provider_id), connected: p.is_relationship === true, invited: invitation.type === 'SENT' && invitation.status === 'PENDING' };
    },
    async invite(personId, note) {
      return text(rowOf(await unipile.post('/users/invite', { provider_id: personId, account_id: accountId, message: note })).invitation_id);
    },
    async problem() {
      const { items } = rowOf(await unipile.get('/accounts', { query: { limit: 250 } }));
      if (!Array.isArray(items)) throw new ZtrError('unavailable', 'Unipile returned an unexpected account list');
      const accounts = items.filter(isRow);
      if (!accountId) {
        const ids = accounts.filter((a) => a.type === 'LINKEDIN').map((a) => text(a.id)).filter((id) => /^[\w-]{1,80}$/.test(id));
        return ids.length > 0 ? `${SET_ACCOUNT}; your LinkedIn accounts at Unipile are: ${ids.slice(0, 5).join(', ')}` : `${SET_ACCOUNT}; connect LinkedIn in the Unipile dashboard first`;
      }
      const account = accounts.find((a) => a.id === accountId);
      if (!account) return NOT_THERE;
      if (account.type !== undefined && account.type !== 'LINKEDIN') return NOT_LINKEDIN;
      const sources = Array.isArray(account.sources) ? account.sources.filter(isRow) : [];
      if (sources.some((s) => s.status === 'CREDENTIALS' || s.status === 'STOPPED')) return SIGNED_OUT;
      return sources.some((s) => s.status === 'ERROR') ? TROUBLE : null;
    },
  };
}

function v2(ctx: ProviderCtx, accountId: string): Version {
  const unipile = api(ctx, UNIPILE_V2_HOST, '/v2');
  const account = encodeURIComponent(accountId);
  return {
    async person(name) {
      const p = rowOf(await unipile.get(`/${account}/users/${encodeURIComponent(name)}`));
      return { id: text(p.id), connected: rowOf(p.specifics).network_distance === 'FIRST_DEGREE', invited: false };
    },
    async invite(personId, note) {
      const r = await unipile.post(`/${account}/users/me/relation-requests`, { user_id: personId, message: note }).catch((err: unknown) => {
        const status = statusOf(err);
        if (status === 409) throw invited();
        if (status === 422) throw new ZtrError('conflict', 'this person answered an invite of yours in the last three weeks: LinkedIn lets you invite them again later');
        throw err;
      });
      return text(rowOf(r).id);
    },
    async problem() {
      const a = await unipile.get(`/accounts/${account}`).catch((err: unknown) => {
        if (statusOf(err) === 404) return null;
        throw err;
      });
      if (a === null) return NOT_THERE;
      const { provider, status } = rowOf(a);
      if (provider !== undefined && provider !== 'linkedin') return NOT_LINKEDIN;
      if (status === 'disconnected') return SIGNED_OUT;
      return status === 'errored' ? TROUBLE : null;
    },
  };
}

function versionOf(ctx: ProviderCtx, s: Settings): Version {
  const dsn = s.unipileDsn?.toLowerCase().replace(/:443$/, '');
  if (dsn && dsn !== UNIPILE_V2_HOST) return v1(ctx, dsn, s.unipileAccountId);
  if (!s.unipileAccountId) throw new ZtrError('invalid_input', SET_ACCOUNT);
  if (!s.unipileAccountId.startsWith('acc_')) throw new ZtrError('invalid_input', SET_HOST);
  return v2(ctx, s.unipileAccountId);
}

export const unipileSender: InviteSender = {
  async invite(ctx, s, i) {
    if (!s.unipileAccountId) throw new ZtrError('invalid_input', SET_ACCOUNT);
    const unipile = versionOf(ctx, s);
    let personId = i.to;
    if (!MEMBER_ID.test(i.to)) {
      const person = await unipile.person(i.to);
      if (person.connected) throw connected();
      if (person.invited) throw invited();
      if (!MEMBER_ID.test(person.id)) throw unreachable();
      personId = person.id;
    }
    const id = await sendOnce('Unipile', () => unipile.invite(personId, i.note));
    if (id === '') throw unclear('Unipile');
    return id;
  },
};

export function createUnipileProvider(now?: () => Date): ProviderImpl {
  return {
    async check(ctx) {
      const why = await versionOf(ctx, settingsOf(ctx)).problem();
      if (why) return { ok: false, message: why };
      await ctx.usage({ costMicros: 0, units: 1, unit: 'requests' });
      return { ok: true };
    },
    capabilities: { 'message.send@1': inviteTransport(unipileSender, now) },
  };
}
