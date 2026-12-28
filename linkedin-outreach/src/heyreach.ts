// The `heyreach` provider (mode `api`, risk high): adds the person as a lead to a HeyReach
// campaign whose connection invite carries the approved note (custom field `ztr_note`). Every call
// goes through `ctx.fetch` to api.heyreach.io with the `X-API-KEY` header. The core uses it only
// after a person acknowledged the account risk (`tools.acknowledge_risk`), and sends only through
// the outbound gate with a human approval per message.
import { OPTIONS_PAGE_MAX, ZtrError, jsonApi, type Choice, type OptionsPage, type OptionsQuery, type ProviderCtx, type ProviderImpl, type ProviderOptions } from '@ztr/sdk';
import { inviteTransport, linkedinName, sendOnce, settingsOf, statusOf, unclear, type InviteSender } from './common.js';

export const HEYREACH_ID = 'heyreach';
export const HEYREACH_BASE = 'https://api.heyreach.io/api/public';

const api = (ctx: ProviderCtx) => jsonApi(ctx, { base: HEYREACH_BASE, auth: { type: 'header', name: 'X-API-KEY' }, label: 'HeyReach' });

/** The full LinkedIn profile URL for a name, a member id or the address core stores. */
export function profileUrl(to: string): string {
  return `https://www.linkedin.com/in/${encodeURIComponent(linkedinName(to))}`;
}

/**
 * Refuses a saved campaign that is not run by the saved LinkedIn sender account (a campaign carries its
 * accounts as `campaignAccountIds`), or that is not running: HeyReach would take the lead and send nothing.
 * - GetById fails (network error, timeout, 401, 404, 5xx) or answers with no object: the invite is
 *   refused, nothing is sent.
 * - An answer WITHOUT the array or the status skips that check: failing closed on a missing
 *   field would break every invite.
 */
async function assertCampaignSends(ctx: ProviderCtx, campaignId: number, accountId: number): Promise<void> {
  const c = await api(ctx).get<unknown>('/campaign/GetById', { query: { campaignId } });
  if (!isRecord(c)) throw new ZtrError('unavailable', 'HeyReach returned an unexpected response');
  const why = typeof c.status === 'string' && Object.hasOwn(NOT_RUNNING, c.status) ? NOT_RUNNING[c.status] : undefined;
  if (why) throw new ZtrError('conflict', `the campaign in the settings is ${why.toLowerCase()}, so HeyReach would send nothing: start it there, or choose another one`);
  const ids = c.campaignAccountIds;
  if (!Array.isArray(ids)) return;
  if (!ids.some((id) => Number(id) === accountId)) {
    throw new ZtrError('invalid_input', 'the saved HeyReach campaign is not run by the saved LinkedIn sender account; choose them again in the tool settings');
  }
}

export const heyreachSender: InviteSender = {
  async invite(ctx, s, i) {
    if (!s.heyreachCampaignId || !s.heyreachAccountId) {
      throw new ZtrError('invalid_input', 'set the HeyReach campaign id and LinkedIn sender account id in the tool settings');
    }
    await assertCampaignSends(ctx, s.heyreachCampaignId, s.heyreachAccountId);
    const r = await sendOnce('HeyReach', () =>
      api(ctx).post<{ addedLeadsCount?: unknown; updatedLeadsCount?: unknown; failedLeadsCount?: unknown } | null>('/campaign/AddLeadsToCampaignV2', {
        campaignId: s.heyreachCampaignId,
        accountLeadPairs: [
          {
            linkedInAccountId: s.heyreachAccountId,
            lead: { profileUrl: profileUrl(i.to), customUserFields: [{ name: 'ztr_note', value: i.note }] },
          },
        ],
        // A campaign is finished once every lead had its turn. Without this a new lead would wait for ever.
        resumeFinishedCampaign: true,
        // Somebody paused it on purpose (refused above; this covers a pause in between).
        resumePausedCampaign: false,
      }),
    );
    const added = r?.addedLeadsCount;
    if (typeof added !== 'number') throw unclear('HeyReach');
    if (added < 1) {
      if (Number(r?.failedLeadsCount) > 0) throw new ZtrError('invalid_input', 'HeyReach did not accept this LinkedIn profile: check that its address opens on LinkedIn');
      throw new ZtrError('conflict', 'this person is already in this HeyReach campaign, so no new invite was sent');
    }
    return `${s.heyreachCampaignId}:${profileUrl(i.to)}`;
  },
};

/**
 * Campaign statuses that send nothing, with the reason the picker shows them disabled. FINISHED is not
 * one: an invite starts it again. IN_PROGRESS, STARTING, SCHEDULED, null and any unknown status stay selectable.
 */
const NOT_RUNNING: Record<string, string> = {
  DRAFT: 'Draft at HeyReach',
  PAUSED: 'Paused at HeyReach',
  CANCELED: 'Cancelled at HeyReach',
  FAILED: 'Failed at HeyReach',
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** A positive integer id (HeyReach ids are numbers; a dependency may arrive as a numeric string). */
function positiveId(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function offsetOf(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  if (!/^\d{1,9}$/.test(cursor)) throw new ZtrError('invalid_input', 'the options cursor is not valid');
  return Number(cursor);
}

/** The `items` and `totalCount` of a HeyReach GetAll page; anything else is unavailable. */
function pageOf(r: unknown): { items: Record<string, unknown>[]; totalCount: number | null } {
  if (!isRecord(r) || !Array.isArray(r.items)) throw new ZtrError('unavailable', 'HeyReach returned an unexpected response');
  return { items: r.items.filter(isRecord), totalCount: typeof r.totalCount === 'number' ? r.totalCount : null };
}

const nextCursor = (offset: number, got: number, totalCount: number | null): string | null => {
  const next = offset + OPTIONS_PAGE_MAX;
  const more = totalCount !== null ? next < totalCount : got >= OPTIONS_PAGE_MAX;
  return more ? String(next) : null;
};

const matches = (label: string, search: string | undefined): boolean => !search || label.toLowerCase().includes(search.trim().toLowerCase());

/**
 * HeyReach's own lists for the settings pickers: `accounts` (LinkedIn sender accounts) and
 * `campaigns` (of the chosen account). Both are free reads; nothing reports usage.
 *
 * Read 2026-12-25 from HeyReach's public API reference (the Postman collection "HeyReach API",
 * documenter.getpostman.com/view/23808049/2sA2xb5F75).
 * - POST /li_account/GetAll, body `{ offset, limit, keyword? }` (up to 100 per request). Response
 *   `{ totalCount, items: [{ id, emailAddress, firstName, lastName, isActive, authIsValid, ... }] }`;
 *   accounts carry no status field.
 * - POST /campaign/GetAll, body `{ offset, limit, keyword?, statuses?, accountIds? }` (up to 100 per
 *   request). Response `{ totalCount, items: [{ id, name, status, campaignAccountIds: [<int>], ... }] }`;
 *   status is one of DRAFT, IN_PROGRESS, PAUSED, FINISHED, CANCELED, FAILED, STARTING, SCHEDULED
 *   (the example also shows null).
 * - A campaign carries the ids of its LinkedIn accounts (`campaignAccountIds`, also on
 *   GET /campaign/GetById), so the list is narrowed to the chosen account here as well, and the
 *   invite checks that the saved campaign belongs to the saved account. Where a row or the GetById
 *   answer has no such array, both trust HeyReach's own filter (see `assertCampaignSends`).
 * The keyword is sent to HeyReach and the names are also matched here, case-insensitive.
 */
async function listOptions(ctx: ProviderCtx, query: OptionsQuery): Promise<OptionsPage> {
  const { resource, search } = query;
  if (resource !== 'accounts' && resource !== 'campaigns') {
    throw new ZtrError('invalid_input', `HeyReach has no list named "${resource}"`);
  }
  const accountId = resource === 'campaigns' ? positiveId(query.dependencies?.accountId) : null;
  if (resource === 'campaigns' && accountId === null) {
    throw new ZtrError('invalid_input', 'choose the LinkedIn sender account first');
  }
  const offset = offsetOf(query.cursor);
  const keyword = search?.trim() ? { keyword: search.trim() } : {};

  if (resource === 'accounts') {
    const page = pageOf(await api(ctx).post<unknown>('/li_account/GetAll', { offset, limit: OPTIONS_PAGE_MAX, ...keyword }));
    const items: Choice[] = [];
    for (const a of page.items) {
      const id = positiveId(a.id);
      const label = [text(a.firstName), text(a.lastName)].filter(Boolean).join(' ') || text(a.emailAddress) || `Account ${String(id)}`;
      if (id === null || !matches(label, search)) continue;
      const email = text(a.emailAddress);
      items.push({ value: id, label, ...(email ? { description: email } : {}) });
    }
    return { items: items.slice(0, OPTIONS_PAGE_MAX), nextCursor: nextCursor(offset, page.items.length, page.totalCount) };
  }

  const page = pageOf(await api(ctx).post<unknown>('/campaign/GetAll', { offset, limit: OPTIONS_PAGE_MAX, ...keyword, accountIds: [accountId] }));
  const items: Choice[] = [];
  for (const c of page.items) {
    const id = positiveId(c.id);
    const label = text(c.name) || `Campaign ${String(id)}`;
    // A row without the array is kept: the request already asks for this account only.
    const owners = Array.isArray(c.campaignAccountIds) ? c.campaignAccountIds.map(Number) : null;
    if (id === null || (owners !== null && !owners.includes(accountId as number)) || !matches(label, search)) continue;
    const reason = typeof c.status === 'string' ? NOT_RUNNING[c.status] : undefined;
    items.push({ value: id, label, ...(reason ? { disabledReason: reason } : {}) });
  }
  return { items: items.slice(0, OPTIONS_PAGE_MAX), nextCursor: nextCursor(offset, page.items.length, page.totalCount) };
}

const heyreachOptions: ProviderOptions = { resources: ['accounts', 'campaigns'], list: listOptions };

export function createHeyreachProvider(now?: () => Date): ProviderImpl {
  return {
    async check(ctx) {
      const { heyreachAccountId: accountId } = settingsOf(ctx);
      await api(ctx).get<unknown>('/auth/CheckApiKey');
      if (accountId) {
        // HeyReach takes leads for an account that is signed out, and sends nothing until it signs in again.
        const a = await api(ctx)
          .get<unknown>('/li_account/GetById', { query: { accountId } })
          .catch((err: unknown) => {
            if (statusOf(err) === 404) return null;
            throw err;
          });
        if (a === null) return { ok: false, message: 'HeyReach accepted the key, but the saved LinkedIn account is not there any more. Choose the LinkedIn sender account again in the settings.' };
        if (isRecord(a) && a.authIsValid === false) {
          return { ok: false, message: 'HeyReach accepted the key, but your LinkedIn account is signed out there. Sign in to LinkedIn again at https://app.heyreach.io, then click Check.' };
        }
      }
      await ctx.usage({ costMicros: 0, units: 1, unit: 'requests' });
      return { ok: true };
    },
    options: heyreachOptions,
    capabilities: { 'message.send@1': inviteTransport(heyreachSender, now) },
  };
}
