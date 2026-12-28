// Twenty (alternative): the user's own Twenty instance (base URL in the `twentyUrl` setting, so the
// provider declares the `public:*` egress token and `baseUrlSetting`), people through its REST API
// with an API key (bearer). Pull lists people updated after the cursor, oldest first; a person with
// `deletedAt` set is reported as a delete. Push updates linked people one by one.
// Twenty's own cloud answers its API at api.twenty.com, whatever address the workspace has.
// Checked against Twenty's documentation and source on 2026-12-25.
import { ZtrError, type CrmChange, type CrmSync, type JsonApi, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { PAGE_LIMIT, crmApi, isoAt, newId, rec, requireKey, str, type CrmContacts } from '../common.js';
import { changedSince, checkWith, creating, provider, pushEach } from './shared.js';

/** The Twenty base URL from the tool settings: http(s) origin plus path, no query. */
export function twentyBase(settings: unknown): string {
  const raw = rec(settings).twentyUrl;
  if (typeof raw !== 'string' || raw.trim() === '') throw new ZtrError('invalid_input', 'set the Twenty address (the `twentyUrl` setting) first');
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new ZtrError('invalid_input', 'the Twenty address is not a valid URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ZtrError('invalid_input', 'the Twenty address must start with https://');
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

/** Where the REST API of that address answers: Twenty's cloud has one address for every workspace. */
export function twentyApi(settings: unknown): string {
  const base = twentyBase(settings);
  const host = new URL(base).hostname;
  return `${host === 'twenty.com' || host.endsWith('.twenty.com') ? 'https://api.twenty.com' : base}/rest`;
}

const client = (ctx: ProviderCtx): JsonApi => crmApi(ctx, { base: twentyApi(ctx.settings), auth: { type: 'bearer' }, label: 'Twenty' });

/** Twenty keeps the country code beside the number: `+49` and `30123456` are `+4930123456`. */
function phone(v: unknown): string | null {
  const p = rec(v);
  const number = str(p.primaryPhoneNumber);
  const code = str(p.primaryPhoneCallingCode);
  if (!number) return null;
  return code && !number.startsWith('+') ? `${code.startsWith('+') ? code : `+${code}`}${number}` : number;
}

export function mapPerson(raw: unknown): CrmChange | null {
  const r = rec(raw);
  const id = str(r.id);
  const deleted = isoAt(r.deletedAt);
  const at = deleted ?? isoAt(r.updatedAt);
  if (!id || !at) return null;
  if (deleted) return { entity: 'person', op: 'delete', externalId: id, fields: {}, at };
  const name = rec(r.name);
  return {
    entity: 'person',
    op: 'upsert',
    externalId: id,
    fields: {
      firstName: str(name.firstName) ?? null,
      lastName: str(name.lastName) ?? null,
      primaryEmail: str(rec(r.emails).primaryEmail) ?? null,
      primaryPhoneNumber: phone(r.phones),
      jobTitle: str(r.jobTitle) ?? null,
    },
    at,
  };
}

export function toPerson(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const name: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (k === 'firstName' || k === 'lastName') name[k] = v ?? '';
    else if (k === 'primaryEmail') out.emails = { primaryEmail: v ?? '' };
    else if (k === 'primaryPhoneNumber') out.phones = { primaryPhoneNumber: v ?? '' };
    else out[k] = v;
  }
  if (Object.keys(name).length > 0) out.name = name;
  return out;
}

/** The `people` list of an answer. */
function peopleOf(body: { data?: unknown } | undefined): unknown[] {
  const people = rec(body?.data).people;
  if (!Array.isArray(people)) throw new ZtrError('unavailable', 'Twenty returned an unexpected response');
  return people;
}

export const twentySync: CrmSync & CrmContacts = {
  async pull(ctx, cursor) {
    await requireKey(ctx, 'Twenty');
    const iso = (ms: number) => new Date(ms).toISOString();
    const { rows, cursor: next } = await changedSince(cursor, async (q) => {
      // The database keeps finer times than the answers show, so one moment is asked for as a millisecond.
      const [when, order] =
        'fromMs' in q
          ? [`updatedAt[gte]:"${iso(q.fromMs)}"`, 'updatedAt']
          : [`updatedAt[gte]:"${iso(q.atMs)}",updatedAt[lt]:"${iso(q.atMs + 1)}"${q.afterId ? `,id[gt]:"${q.afterId}"` : ''}`, 'id'];
      const body = await client(ctx).get<{ data?: unknown; pageInfo?: unknown }>('/people', {
        query: {
          limit: PAGE_LIMIT,
          depth: 0,
          order_by: `${order}[AscNullsFirst]`,
          // Twenty leaves deleted people out unless the filter names deletedAt.
          filter: `and(${when},or(deletedAt[is]:NULL,deletedAt[is]:NOT_NULL))`,
        },
      });
      const people = peopleOf(body);
      await ctx.usage({ costMicros: 0, units: 1, unit: 'request' });
      const found = people.flatMap((raw) => {
        const change = mapPerson(raw);
        // The time Twenty filters and sorts by: a deleted person is dated by the deletion.
        const at = change && (isoAt(rec(raw).updatedAt) ?? change.at);
        return change && at ? [{ id: change.externalId, atMs: Date.parse(at), change }] : [];
      });
      // Twenty may give fewer people than asked for and says so.
      return { rows: found, full: rec(body?.pageInfo).hasNextPage === true || people.length >= PAGE_LIMIT };
    });
    return { changes: rows.map((r) => r.change), cursor: next };
  },

  async push(ctx, changes) {
    await requireKey(ctx, 'Twenty');
    return pushEach(ctx, 'Twenty', changes, async (c) => {
      await client(ctx).patch(`/people/${encodeURIComponent(c.externalId)}`, toPerson(c.fields));
    });
  },

  async find(ctx, email) {
    await requireKey(ctx, 'Twenty');
    const people = peopleOf(await client(ctx).get('/people', { query: { limit: 1, depth: 0, filter: `emails.primaryEmail[eq]:"${email.replace(/"/g, '')}"` } }));
    return people.length > 0 ? mapPerson(people[0]) : null;
  },

  async create(ctx, fields) {
    await requireKey(ctx, 'Twenty');
    const body = await creating('Twenty', () => client(ctx).post<{ data?: unknown }>('/people', toPerson(fields)));
    return newId(ctx, rec(rec(body?.data).createPerson).id, 'Twenty');
  },
};

export function createTwentyProvider(): ProviderImpl {
  return provider((ctx) => checkWith(ctx, 'Twenty', () => client(ctx).get('/people', { query: { limit: 1 } })), twentySync);
}
