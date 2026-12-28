// Pipedrive (alternative): persons with a personal API token (`x-api-token` header). Pull reads
// `recents` of API v1 (v2 has no list of changes) for persons changed after the cursor (a UTC
// timestamp); a person Pipedrive deleted comes back inactive and is reported as a delete. Push
// updates linked persons one by one through API v2 (v1 no longer takes changes of persons).
// Checked against Pipedrive's OpenAPI files on 2026-12-25.
import { ZtrError, type CrmChange, type CrmSync, type JsonApi, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { PAGE_LIMIT, crmApi, isoAt, newId, rec, requireKey, str, type CrmContacts } from '../common.js';
import { checkWith, creating, provider, pushEach } from './shared.js';

export const PIPEDRIVE_BASE = 'https://api.pipedrive.com';
const PERSONS = '/api/v2/persons';
const EPOCH = '1970-01-01 00:00:00';

const client = (ctx: ProviderCtx): JsonApi => crmApi(ctx, { base: PIPEDRIVE_BASE, auth: { type: 'header', name: 'x-api-token' }, label: 'Pipedrive' });

/** Pipedrive times are UTC `YYYY-MM-DD HH:MM:SS`. */
const utc = (v: unknown): string | undefined => {
  const s = str(v);
  return s && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(s) ? isoAt(`${s.replace(' ', 'T')}Z`) : isoAt(s);
};

const primary = (v: unknown): string | null => {
  if (!Array.isArray(v)) return str(v) ?? null;
  const p = v.map(rec).find((x) => x.primary === true) ?? rec(v[0]);
  return str(p.value) ?? null;
};

export function mapRecent(raw: unknown): CrmChange | null {
  const r = rec(raw);
  if (r.item !== 'person') return null;
  const id = str(r.id);
  const d = r.data === null || r.data === undefined ? null : rec(r.data);
  if (!id) return null;
  const at = utc(d?.update_time) ?? utc(d?.delete_time);
  if (!d || d.active_flag === false) {
    return at ? { entity: 'person', op: 'delete', externalId: id, fields: {}, at } : null;
  }
  if (!at) return null;
  return {
    entity: 'person',
    op: 'upsert',
    externalId: id,
    fields: {
      first_name: str(d.first_name) ?? null,
      last_name: str(d.last_name) ?? null,
      email: primary(d.email),
      phone: primary(d.phone),
      org_name: str(d.org_name) ?? null,
    },
    at,
  };
}

/** A person of API v2 (lists `emails` and `phones`; the company comes only as an id, so it is left out). */
function mapV2(raw: unknown): CrmChange | null {
  const d = rec(raw);
  const id = str(d.id);
  const at = utc(d.update_time) ?? utc(d.add_time);
  if (!id || !at || d.is_deleted === true) return null;
  const fields = { first_name: str(d.first_name) ?? null, last_name: str(d.last_name) ?? null, email: primary(d.emails), phone: primary(d.phones) };
  return { entity: 'person', op: 'upsert', externalId: id, fields, at };
}

const isSame = (a: unknown, b: string) => str(a)?.toLowerCase() === b.toLowerCase();

/** The list with `value` as the first entry; the other entries stay (Pipedrive replaces the whole list). */
function withPrimary(value: unknown, list: unknown): Record<string, unknown>[] {
  const v = str(value);
  const others = (Array.isArray(list) ? list.map(rec) : []).filter((x) => str(x.value) && !(v && isSame(x.value, v)));
  return [...(v ? [{ value: v, primary: true, label: 'work' }] : []), ...others.map((x) => ({ value: x.value, primary: false, label: str(x.label) ?? 'other' }))];
}

/** Mapped fields as an API v2 body; `current` is the person as Pipedrive has it. */
function toPerson(fields: Record<string, unknown>, current: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (k === 'org_name') continue;
    if (k === 'email') out.emails = withPrimary(v, current.emails);
    else if (k === 'phone') out.phones = withPrimary(v, current.phones);
    else out[k] = v;
  }
  return out;
}

export const pipedriveSync: CrmSync & CrmContacts = {
  async pull(ctx, cursor) {
    await requireKey(ctx, 'Pipedrive');
    const since = cursor && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(cursor) ? cursor : EPOCH;
    const body = await client(ctx).get<{ data?: unknown; additional_data?: unknown }>('/v1/recents', {
      query: { since_timestamp: since, items: 'person', limit: PAGE_LIMIT },
    });
    if (body?.data !== null && !Array.isArray(body?.data)) throw new ZtrError('unavailable', 'Pipedrive returned an unexpected response');
    await ctx.usage({ costMicros: 0, units: 1, unit: 'request' });
    const changes = (body.data ?? []).map(mapRecent).filter((c): c is CrmChange => c !== null);
    const last = str(rec(body.additional_data).last_timestamp_on_page);
    return { changes, cursor: last && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(last) ? last : since };
  },

  async push(ctx, changes) {
    await requireKey(ctx, 'Pipedrive');
    return pushEach(ctx, 'Pipedrive', changes, async (c) => {
      const path = `${PERSONS}/${encodeURIComponent(c.externalId)}`;
      const lists = 'email' in c.fields || 'phone' in c.fields;
      const current = lists ? rec(rec(await client(ctx).get(path)).data) : {};
      await client(ctx).patch(path, toPerson(c.fields, current));
    });
  },

  async find(ctx, email) {
    await requireKey(ctx, 'Pipedrive');
    const found = rec(await client(ctx).get(`${PERSONS}/search`, { query: { term: email, fields: 'email', exact_match: true, limit: 1 } }));
    const items = rec(found.data).items;
    if (!Array.isArray(items)) throw new ZtrError('unavailable', 'Pipedrive returned an unexpected response');
    const id = str(rec(rec(items[0]).item).id);
    return id ? mapV2(rec(await client(ctx).get(`${PERSONS}/${encodeURIComponent(id)}`)).data) : null;
  },

  async create(ctx, fields) {
    await requireKey(ctx, 'Pipedrive');
    // Pipedrive wants a name: both parts (one may be empty), or the address when none is known.
    const { first_name: firstName, last_name: lastName, ...rest } = fields;
    const name = str(firstName) || str(lastName) ? { first_name: str(firstName) ?? '', last_name: str(lastName) ?? '' } : { name: str(fields.email) ?? '' };
    const body = rec(await creating('Pipedrive', () => client(ctx).post(PERSONS, { ...name, ...toPerson(rest) })));
    return newId(ctx, rec(body.data).id, 'Pipedrive');
  },
};

export function createPipedriveProvider(): ProviderImpl {
  return provider((ctx) => checkWith(ctx, 'Pipedrive', () => client(ctx).get('/v1/users/me')), pipedriveSync);
}
