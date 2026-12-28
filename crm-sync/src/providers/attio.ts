// Attio (alternative): people records through the v2 API with an access token (bearer). Attio's
// query cannot filter by modification time, so pull pages through every person record (the cursor
// is the next offset; it starts over after the last page) and dates each record by the newest
// `active_from` of its values. Attio does not list deleted records, so no delete is reported.
// Checked against Attio's OpenAPI file on 2026-12-25.
import { ZtrError, type CrmChange, type CrmSync, type JsonApi, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { PAGE_LIMIT, crmApi, isoAt, newId, rec, requireKey, str, type CrmContacts } from '../common.js';
import { checkWith, creating, provider, pushEach } from './shared.js';

export const ATTIO_BASE = 'https://api.attio.com';
const RECORDS = '/v2/objects/people/records';

const client = (ctx: ProviderCtx): JsonApi => crmApi(ctx, { base: ATTIO_BASE, auth: { type: 'bearer' }, label: 'Attio' });

const first = (v: unknown): Record<string, unknown> => (Array.isArray(v) ? rec(v[0]) : {});

/** One Attio person record as flat fields (`first_name`, `last_name`, `email_addresses`, ...). */
export function mapRecord(raw: unknown): CrmChange | null {
  const r = rec(raw);
  const id = str(rec(r.id).record_id);
  const values = rec(r.values);
  if (!id) return null;
  let at = isoAt(r.created_at);
  const fields: Record<string, unknown> = {};
  for (const [attr, list] of Object.entries(values)) {
    if (!Array.isArray(list)) continue;
    for (const v of list) {
      const t = isoAt(rec(v).active_from);
      if (t && (!at || t > at)) at = t;
    }
    const v = first(list);
    if (attr === 'name') {
      fields.first_name = str(v.first_name) ?? null;
      fields.last_name = str(v.last_name) ?? null;
    } else if (attr === 'email_addresses') fields.email_addresses = str(v.email_address) ?? null;
    else if (attr === 'phone_numbers') fields.phone_numbers = str(v.original_phone_number) ?? str(v.phone_number) ?? null;
    else if (Object.hasOwn(v, 'value')) fields[attr] = v.value ?? null;
  }
  if (!at) return null;
  return { entity: 'person', op: 'upsert', externalId: id, fields, at };
}

/** Flat fields back to Attio values. */
export function toValues(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (k === 'first_name' || k === 'last_name') continue;
    if (k === 'email_addresses' || k === 'phone_numbers') out[k] = v === null ? [] : [String(v)];
    else out[k] = v;
  }
  if ('first_name' in fields || 'last_name' in fields) {
    const fn = str(fields.first_name) ?? '';
    const ln = str(fields.last_name) ?? '';
    out.name = [{ first_name: fn, last_name: ln, full_name: `${fn} ${ln}`.trim() }];
  }
  return out;
}

/** Attio writes a name whole: a change of one part is sent with the other part the record has. */
async function wholeName(ctx: ProviderCtx, c: CrmChange): Promise<Record<string, unknown>> {
  if ('first_name' in c.fields === 'last_name' in c.fields) return c.fields;
  const record = await client(ctx).get<{ data?: unknown }>(`${RECORDS}/${encodeURIComponent(c.externalId)}`);
  const name = first(rec(rec(record?.data).values).name);
  return { first_name: name.first_name, last_name: name.last_name, ...c.fields };
}

export const attioSync: CrmSync & CrmContacts = {
  async pull(ctx, cursor) {
    await requireKey(ctx, 'Attio');
    const offset = cursor && /^\d+$/.test(cursor) ? Number(cursor) : 0;
    const body = await client(ctx).post<{ data?: unknown }>(`${RECORDS}/query`, { limit: PAGE_LIMIT, offset });
    if (!Array.isArray(body?.data)) throw new ZtrError('unavailable', 'Attio returned an unexpected response');
    await ctx.usage({ costMicros: 0, units: 1, unit: 'request' });
    const changes = body.data.map(mapRecord).filter((c): c is CrmChange => c !== null);
    const next = body.data.length < PAGE_LIMIT ? 0 : offset + body.data.length;
    return { changes, cursor: String(next) };
  },

  async push(ctx, changes) {
    await requireKey(ctx, 'Attio');
    // PATCH puts an address or a phone number in front of the ones the record has; it removes none.
    return pushEach(ctx, 'Attio', changes, async (c) => {
      await client(ctx).patch(`${RECORDS}/${encodeURIComponent(c.externalId)}`, { data: { values: toValues(await wholeName(ctx, c)) } });
    });
  },

  async find(ctx, email) {
    await requireKey(ctx, 'Attio');
    const body = await client(ctx).post<{ data?: unknown }>(`${RECORDS}/query`, { filter: { email_addresses: email }, limit: 1 });
    if (!Array.isArray(body?.data)) throw new ZtrError('unavailable', 'Attio returned an unexpected response');
    return body.data.length > 0 ? mapRecord(body.data[0]) : null;
  },

  async create(ctx, fields) {
    await requireKey(ctx, 'Attio');
    const body = await creating('Attio', () => client(ctx).post<{ data?: unknown }>(RECORDS, { data: { values: toValues(fields) } }));
    return newId(ctx, rec(rec(body?.data).id).record_id, 'Attio');
  },
};

export function createAttioProvider(): ProviderImpl {
  return provider((ctx) => checkWith(ctx, 'Attio', () => client(ctx).get('/v2/self')), attioSync);
}
