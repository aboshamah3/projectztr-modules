// HubSpot (recommended): contacts through the CRM objects API, version 2026-09, with a service key
// (or the access token of an older private app), sent as a bearer token. Pull searches contacts
// modified after the cursor (oldest first) and lists archived (deleted) contacts; push updates
// linked contacts one by one. `hs_email_optout` can only be read there, so an opt-out goes through
// the communication preferences API. Checked against HubSpot's documentation on 2026-12-25.
import { ZtrError, type CrmChange, type CrmSync, type JsonApi, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { PAGE_LIMIT, crmApi, isoAt, newId, rec, requireKey, statusOf, str, truthy, type CrmContacts } from '../common.js';
import { changedSince, checkWith, creating, provider, pushEach } from './shared.js';

export const HUBSPOT_BASE = 'https://api.hubapi.com';
/** HubSpot names its API versions by month; each is supported for 18 months or longer. */
const VERSION = '2026-09';
const CONTACTS = `/crm/objects/${VERSION}/contacts`;
/** Deleted contacts are read up to this many pages in one pull: HubSpot lists them in no order of time. */
const ARCHIVED_PAGES = 10;
/** HubSpot sets this property itself: it is read here and never written. */
const OPT_OUT = 'hs_email_optout';
export const HUBSPOT_PROPERTIES = ['email', 'firstname', 'lastname', 'jobtitle', 'company', 'phone', 'hs_email_optout', 'lastmodifieddate'];

const client = (ctx: ProviderCtx): JsonApi => crmApi(ctx, { base: HUBSPOT_BASE, auth: { type: 'bearer' }, label: 'HubSpot' });

/** Extra contact properties to read, from the `hubspotProperties` setting (comma separated). */
function properties(settings: unknown): string[] {
  const extra = str(rec(settings).hubspotProperties);
  const more = extra ? extra.split(',').map((s) => s.trim()).filter((s) => /^[a-z0-9_]{1,100}$/.test(s)) : [];
  return [...new Set([...HUBSPOT_PROPERTIES, ...more])];
}

export function mapContact(raw: unknown): CrmChange | null {
  const r = rec(raw);
  const id = str(r.id);
  const props = rec(r.properties);
  const at = isoAt(r.updatedAt) ?? isoAt(props.lastmodifieddate);
  if (!id || !at) return null;
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) if (k !== 'lastmodifieddate' && k !== 'hs_object_id') fields[k] = v === null ? null : v;
  return { entity: 'person', op: 'upsert', externalId: id, fields, at };
}

/** Unsubscribes the address of a contact from all marketing email in HubSpot. */
async function optOut(ctx: ProviderCtx, externalId: string): Promise<void> {
  const contact = await client(ctx).get(`${CONTACTS}/${encodeURIComponent(externalId)}`, { query: { properties: 'email' } });
  const email = str(rec(rec(contact).properties).email);
  if (!email) throw new ZtrError('invalid_input', 'HubSpot has no address for this contact, so there is nothing to opt out');
  try {
    await client(ctx).post(`/communication-preferences/${VERSION}/statuses/${encodeURIComponent(email)}/unsubscribe-all`, undefined, { query: { channel: 'EMAIL' } });
  } catch (err) {
    if (statusOf(err) !== 403) throw err;
    // The key may change contacts but not subscriptions: this contact is refused, the others go on.
    throw new ZtrError('invalid_input', 'HubSpot did not take the opt-out (HTTP 403): allow the key to change communication subscriptions in HubSpot');
  }
}

const texts = (fields: Record<string, unknown>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) if (k !== OPT_OUT) out[k] = v === null || v === undefined ? '' : String(v);
  return out;
};

export const hubspotSync: CrmSync & CrmContacts = {
  async pull(ctx, cursor) {
    await requireKey(ctx, 'HubSpot');
    const list = async (answer: Promise<{ results?: unknown; paging?: unknown }>) => {
      const body = await answer;
      if (!Array.isArray(body?.results)) throw new ZtrError('unavailable', 'HubSpot returned an unexpected response');
      await ctx.usage({ costMicros: 0, units: 1, unit: 'request' });
      return { results: body.results as unknown[], after: str(rec(rec(body.paging).next).after) };
    };
    const { rows, cursor: next } = await changedSince(cursor, async (q) => {
      const [filters, sort] =
        'fromMs' in q
          ? [[{ propertyName: 'lastmodifieddate', operator: 'GTE', value: String(q.fromMs) }], 'lastmodifieddate']
          : [
              [
                { propertyName: 'lastmodifieddate', operator: 'GTE', value: String(q.atMs) },
                { propertyName: 'lastmodifieddate', operator: 'LTE', value: String(q.atMs) },
                ...(q.afterId ? [{ propertyName: 'hs_object_id', operator: 'GT', value: q.afterId }] : []),
              ],
              'hs_object_id',
            ];
      const page = await list(
        client(ctx).post(`${CONTACTS}/search`, {
          filterGroups: [{ filters }],
          sorts: [{ propertyName: sort, direction: 'ASCENDING' }],
          properties: properties(ctx.settings),
          limit: PAGE_LIMIT,
        }),
      );
      const found = page.results.flatMap((raw) => {
        const change = mapContact(raw);
        // The time HubSpot filters and sorts by.
        const at = change && (isoAt(rec(rec(raw).properties).lastmodifieddate) ?? change.at);
        return change && at ? [{ id: change.externalId, atMs: Date.parse(at), change }] : [];
      });
      return { rows: found, full: page.after !== undefined || page.results.length >= PAGE_LIMIT };
    });
    const changes: CrmChange[] = rows.map((r) => r.change);

    // Deleted (archived) contacts since the cursor: these only mark the link; nothing local is deleted.
    const since = Date.parse(isoAt(cursor?.split('#')[0]) ?? new Date(0).toISOString());
    let after: string | undefined;
    for (let n = 0; n < ARCHIVED_PAGES; n++) {
      const page = await list(client(ctx).get(CONTACTS, { query: { archived: true, limit: PAGE_LIMIT, ...(after ? { after } : {}) } }));
      for (const raw of page.results) {
        const r = rec(raw);
        const id = str(r.id);
        const at = isoAt(r.archivedAt);
        if (!id || !at || Date.parse(at) <= since) continue;
        changes.push({ entity: 'person', op: 'delete', externalId: id, fields: {}, at });
      }
      after = page.after;
      if (!after) break;
    }
    return { changes, cursor: next };
  },

  async push(ctx, changes) {
    await requireKey(ctx, 'HubSpot');
    return pushEach(ctx, 'HubSpot', changes, async (c) => {
      const props = texts(c.fields);
      if (Object.keys(props).length > 0) await client(ctx).patch(`${CONTACTS}/${encodeURIComponent(c.externalId)}`, { properties: props });
      if (truthy(c.fields[OPT_OUT])) await optOut(ctx, c.externalId);
    });
  },

  async find(ctx, email) {
    await requireKey(ctx, 'HubSpot');
    try {
      return mapContact(await client(ctx).get(`${CONTACTS}/${encodeURIComponent(email)}`, { query: { idProperty: 'email', properties: properties(ctx.settings).join(',') } }));
    } catch (err) {
      if (statusOf(err) === 404) return null;
      throw err;
    }
  },

  async create(ctx, fields) {
    await requireKey(ctx, 'HubSpot');
    return newId(ctx, rec(await creating('HubSpot', () => client(ctx).post(CONTACTS, { properties: texts(fields) }))).id, 'HubSpot');
  },
};

export function createHubspotProvider(): ProviderImpl {
  return provider((ctx) => checkWith(ctx, 'HubSpot', () => client(ctx).get(CONTACTS, { query: { limit: 1 } })), hubspotSync);
}
