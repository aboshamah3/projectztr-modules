// CRM sync tool (`crm-sync`, connector, provides `crm.sync@1`). Providers: `hubspot`
// (recommended), `attio`, `pipedrive` and `twenty` (the user's own instance). Keeps contacts in
// step both ways through a field mapping:
// - pull reads CRM changes after the sync cursor and applies them to people here;
// - push sends the mapped fields of linked people that changed here since both sides agreed; a person
//   chosen by id who is not linked yet is linked to the CRM's contact with their address, or added.
// Rules (engine.ts): a two-way edit conflict resolves by field assertion time (later wins, a tie
// keeps the local value); a suppression here is never overwritten by the CRM; a contact deleted in
// the CRM only marks its link, nothing is deleted here. With no key for the active provider the
// core marks the tool `needs_key` and its actions return that error naming the provider and its
// signup URL; nothing falls back to another provider.
import { z } from 'zod';
import { ZtrError, defineAction, defineTool, type ActionCtx, type CrmChange, type CrmSync, type ToolDef, type ProviderImpl } from '@ztr/sdk';
import {
  ATTIO_ID,
  DEFAULT_MAPPINGS,
  DIRECTIONS,
  HUBSPOT_ID,
  LOCAL_FIELDS,
  PAGE_LIMIT,
  PIPEDRIVE_ID,
  PROVIDER_IDS,
  TWENTY_ID,
  isProviderId,
  str,
  type CrmContacts,
  type FieldMapping,
  type LocalField,
  type ProviderId,
} from './common.js';
import { decidePull, decidePush, type LocalSnapshot } from './engine.js';
import { createHubspotProvider } from './providers/hubspot.js';
import { createAttioProvider } from './providers/attio.js';
import { createPipedriveProvider } from './providers/pipedrive.js';
import { createTwentyProvider } from './providers/twenty.js';
import { sqlRepo, type CrmSyncRepo, type LinkRow, type LinkStateRow } from './repo.js';

export const TOOL_ID = 'crm-sync';
export const RECOMMENDED_PROVIDER = HUBSPOT_ID;
export { HUBSPOT_ID, ATTIO_ID, PIPEDRIVE_ID, TWENTY_ID, PROVIDER_IDS, DEFAULT_MAPPINGS, LOCAL_FIELDS };
export { decidePull, decidePush } from './engine.js';
export type { CrmSyncRepo } from './repo.js';

export function createProviders(): Record<ProviderId, ProviderImpl> {
  return {
    [HUBSPOT_ID]: createHubspotProvider(),
    [ATTIO_ID]: createAttioProvider(),
    [PIPEDRIVE_ID]: createPipedriveProvider(),
    [TWENTY_ID]: createTwentyProvider(),
  };
}

const MAX_PAGES = 5;
/** Person values a mapping writes with people.update (the rest are contact points or suppression). */
const VALUE_FIELDS: ReadonlySet<LocalField> = new Set(['firstName', 'lastName', 'title', 'company']);

export const PullInput = z.object({ pages: z.number().int().min(1).max(MAX_PAGES).default(1) }).strict();
export const PullOutput = z.object({
  provider: z.string(),
  received: z.number().int(),
  created: z.number().int(),
  updated: z.number().int(),
  conflicts: z.number().int(),
  keptSuppressions: z.number().int(),
  remoteDeleted: z.number().int(),
  skipped: z.number().int(),
});
export const PushInput = z.object({ personIds: z.array(z.uuid()).min(1).max(PAGE_LIMIT).optional() }).strict();
/** What a push came to, in words. A fixed list: nothing from the CRM is ever part of it. */
export const PUSH_MESSAGES = {
  sent: 'The changes are in the CRM.',
  partly: 'Some contacts are in the CRM now, others were not sent: the list says why for each one.',
  refused: 'Nothing was sent: the list says why for each contact.',
  upToDate: 'Nothing was sent: the CRM already has what is here about these contacts.',
  nothingLinked: 'Nothing was sent: no contact here is linked with the CRM yet. Pull first, or choose the contacts to push: those are added to the CRM.',
} as const;
export const PushOutput = z.object({
  provider: z.string(),
  /** Contacts looked at: the linked ones, or the chosen ones. */
  considered: z.number().int(),
  sent: z.number().int(),
  applied: z.number().int(),
  /** Of the applied ones: contacts the CRM did not have. */
  created: z.number().int(),
  /** Chosen contacts the CRM had already, linked by this push. */
  linked: z.number().int(),
  message: z.enum(PUSH_MESSAGES),
  /** `externalId` is empty for a contact that is not in the CRM. */
  rejected: z.array(z.object({ externalId: z.string(), personId: z.uuid().nullable(), reason: z.string() })),
});
/** Errors about one new contact (it is refused, the next one goes on), and errors that end a run of them. */
const REFUSES: ReadonlySet<unknown> = new Set(['invalid_input', 'not_found', 'conflict']);
const STOPS: ReadonlySet<unknown> = new Set(['throttled', 'quota_exhausted', 'unavailable', 'invalid_credentials', 'needs_key']);
export const LINKS_MAX = 500;
export const LinksInput = z.object({ personIds: z.array(z.uuid()).min(1).max(LINKS_MAX) }).strict();
export const LinkState = z.enum(['linked', 'not_linked', 'error']);
const LINK_LABELS = { linked: 'Linked', not_linked: 'Not linked', error: 'Push failed' } as const;
export const LinksOutput = z.object({
  links: z.array(
    z.object({
      personId: z.string(),
      state: LinkState,
      /** The state in words, as the Contacts column shows it: Linked, Not linked, Push failed. */
      label: z.string(),
      /** The record in the CRM when its address is known (Twenty), else null. */
      url: z.string().nullable(),
      /** When the record was last pushed, else when it was linked; null when not linked. */
      syncedAt: z.date().nullable(),
    }),
  ),
});
export const StatusInput = z.object({}).strict();
export const StatusOutput = z.object({
  state: z.enum(['never_synced', 'ok']),
  message: z.string(),
  provider: z.string(),
  linked: z.number().int(),
  remoteDeleted: z.number().int(),
  pulled: z.number().int(),
  pushed: z.number().int(),
  rejected: z.number().int(),
  conflicts: z.number().int(),
  lastPullAt: z.date().nullable(),
  lastPushAt: z.date().nullable(),
});
const MappingView = z.object({ localField: z.enum(LOCAL_FIELDS), remoteField: z.string(), direction: z.enum(DIRECTIONS) });
export const MappingsListInput = z.object({}).strict();
export const MappingsListOutput = z.object({ provider: z.string(), custom: z.boolean(), mappings: z.array(MappingView) });
const RemoteName = z.string().trim().max(100).regex(/^[A-Za-z0-9_.-]*$/, 'a CRM property name');
export const MappingsUpdateInput = z
  .object({
    ...Object.fromEntries(LOCAL_FIELDS.map((f) => [f, RemoteName.optional()])),
    direction: z.enum(DIRECTIONS).default('both'),
  })
  .strict() as unknown as z.ZodType<Partial<Record<LocalField, string>> & { direction: (typeof DIRECTIONS)[number] }>;
export const SettingsInput = z
  .object({
    providerId: z.enum(PROVIDER_IDS),
    twentyUrl: z.string().trim().max(500).optional(),
    hubspotProperties: z.string().trim().max(1000).optional(),
  })
  .strict();
export const SettingsOutput = z.object({ providerId: z.string(), state: z.string() });

export interface CrmSyncOptions {
  repo?: CrmSyncRepo;
}

export function createTool(o: CrmSyncOptions = {}): ToolDef {
  const repo = o.repo ?? sqlRepo;
  // Raises `needs_key` (naming the provider and its signup URL) while the active provider has no key.
  // The CRM is named: with two CRMs connected, the other one must never answer for this one.
  const crm = (ctx: ActionCtx, provider: ProviderId) => ctx.capability('crm.sync@1', { providerId: `${TOOL_ID}/${provider}` }) as unknown as Promise<CrmSync & CrmContacts>;
  // The router builds each provider's context itself; the argument is ignored.
  const NO_CTX = undefined as never;

  async function active(ctx: ActionCtx): Promise<{ provider: ProviderId; mappings: FieldMapping[]; custom: boolean }> {
    const inst = await repo.install(ctx.tx);
    const provider = isProviderId(inst.providerId) ? inst.providerId : RECOMMENDED_PROVIDER;
    const saved = await repo.mappings(ctx.tx, provider);
    return { provider, mappings: saved.length > 0 ? saved : DEFAULT_MAPPINGS[provider], custom: saved.length > 0 };
  }

  const isSuppressed = async (ctx: ActionCtx, address: string): Promise<boolean> =>
    (await ctx.run<unknown, { suppressed: boolean }>('suppression.check', { channel: 'email', address })).suppressed;

  /**
   * The local side of one person, through core actions (people.get, suppression.check).
   * `suppressed` is true when any of the person's email addresses is suppressed (suppression is per
   * address; the CRM record may be linked by any of them). `emails` lists every address.
   */
  async function snapshot(ctx: ActionCtx, personId: string): Promise<(LocalSnapshot & { emails: string[]; name: string | undefined }) | null> {
    let p: {
      updatedAt: Date | string;
      values: Record<string, unknown>;
      provenance: Record<string, { observedAt: Date | string }>;
      contactPoints: { kind: string; value: string }[];
      organizations: { name: string; isPrimary: boolean }[];
      erasedAt: Date | string | null;
    };
    try {
      p = await ctx.run('people.get', { personId });
    } catch (err) {
      if ((err as { code?: unknown })?.code === 'not_found') return null;
      throw err;
    }
    if (p.erasedAt) return null;
    const email = p.contactPoints.find((c) => c.kind === 'email')?.value;
    const phone = p.contactPoints.find((c) => c.kind === 'phone')?.value;
    const org = p.organizations.find((x) => x.isPrimary) ?? p.organizations[0];
    const values: LocalSnapshot['values'] = {
      email,
      phone,
      firstName: p.values.firstName,
      lastName: p.values.lastName,
      title: p.values.title,
      company: p.values.company ?? org?.name,
    };
    const at: LocalSnapshot['at'] = {};
    const fallback = new Date(p.updatedAt);
    for (const f of LOCAL_FIELDS) {
      const prov = p.provenance?.[f];
      at[f] = prov ? new Date(prov.observedAt) : fallback;
    }
    const emails = [...new Set(p.contactPoints.filter((c) => c.kind === 'email').map((c) => c.value))];
    let suppressed = false;
    for (const e of emails) {
      if (await isSuppressed(ctx, e)) {
        suppressed = true;
        break;
      }
    }
    return { values, at, suppressed, emails, name: str(p.values.name) };
  }

  const remoteEmail = (mappings: FieldMapping[], fields: Record<string, unknown>): string | undefined => {
    const m = mappings.find((x) => x.localField === 'email' && x.direction !== 'push');
    const v = m ? fields[m.remoteField] : undefined;
    return typeof v === 'string' && v.includes('@') ? v.trim() : undefined;
  };

  type PullCounts = Omit<z.infer<typeof PullOutput>, 'provider'>;

  /** Applies one CRM change. Never deletes anything local. */
  async function applyChange(ctx: ActionCtx, provider: string, mappings: FieldMapping[], c: CrmChange, n: PullCounts): Promise<void> {
    if (c.entity !== 'person') {
      n.skipped++;
      return;
    }
    let link: LinkRow | null = await repo.linkByExternal(ctx.tx, provider, c.externalId);
    if (c.op === 'delete') {
      // A contact deleted in the CRM keeps the person here: only the link is marked.
      if (link && !link.remoteDeletedAt) {
        await repo.markRemoteDeleted(ctx.tx, link.id, new Date(c.at));
        n.remoteDeleted++;
      } else n.skipped++;
      return;
    }
    if (!link) {
      const email = remoteEmail(mappings, c.fields);
      if (!email) {
        n.skipped++;
        return;
      }
      // Matches an existing person by email, or creates one with only the address.
      const made = await ctx.run<unknown, { personId: string; created: boolean }>('people.create', { emails: [email] });
      link = await repo.createLink(ctx.tx, provider, c.externalId, made.personId);
      if (made.created) n.created++;
    }
    const local = await snapshot(ctx, link.personId);
    if (!local) {
      n.skipped++;
      return;
    }
    const assertions = await repo.assertions(ctx.tx, link.id);
    const remoteAt = new Date(c.at);
    const decisions = decidePull(mappings, c.fields, remoteAt, local, assertions);
    const fields: Record<string, unknown> = {};
    let changed = false;
    // Email addresses this change added to the person (suppressed below when it must be).
    const addedEmails: string[] = [];
    // The CRM holds an opt-out for this record (newly, or already mirrored here).
    let crmOptedOut = false;
    for (const d of decisions) {
      if (d.conflict) n.conflicts++;
      switch (d.kind) {
        case 'apply':
          if (VALUE_FIELDS.has(d.field)) fields[d.field] = d.value;
          else if ((d.field === 'email' || d.field === 'phone') && typeof d.value === 'string') {
            const added = await ctx.run('people.contact_points.add', { personId: link.personId, kind: d.field, value: d.value }).then(
              () => true,
              (err: unknown) => {
                if ((err as { code?: unknown })?.code !== 'conflict' && (err as { code?: unknown })?.code !== 'invalid_input') throw err;
                return false;
              },
            );
            // A refused address belongs to somebody else here: this person's opt-out is not theirs.
            if (added && d.field === 'email') addedEmails.push(d.value.trim());
          }
          changed = true;
          await repo.saveAssertion(ctx.tx, link.id, { field: d.field, syncedValue: d.value, remoteAt });
          break;
        case 'same':
          if (d.field === 'suppressed' && d.value === true) crmOptedOut = true;
          await repo.saveAssertion(ctx.tx, link.id, { field: d.field, syncedValue: d.value, remoteAt });
          break;
        case 'suppress':
          // Applied after the loop, once every address this change touches is known.
          crmOptedOut = true;
          break;
        case 'keep_suppression':
          // The CRM says "not opted out"; the suppression here stays. Push re-sends the opt-out, also one
          // the CRM had before: what both sides last agreed on no longer holds there.
          n.keptSuppressions++;
          await repo.saveAssertion(ctx.tx, link.id, { field: 'suppressed', syncedValue: false, remoteAt });
          break;
        case 'keep_local':
          await repo.saveAssertion(ctx.tx, link.id, { field: d.field, remoteAt });
          break;
        case 'stale':
          break;
      }
    }
    // Suppression is per address. A CRM opt-out covers the address the CRM holds and every address
    // of the person here; a person already suppressed here keeps any address this pull adds
    // suppressed too. Nothing here ever lifts a suppression.
    const optOutTargets = new Set<string>();
    if (crmOptedOut) {
      const crmAddress = remoteEmail(mappings, c.fields);
      for (const e of [...local.emails, ...(crmAddress ? [crmAddress] : []), ...addedEmails]) optOutTargets.add(e);
    } else if (local.suppressed) {
      for (const e of addedEmails) optOutTargets.add(e);
    }
    let newlySuppressed = 0;
    for (const address of optOutTargets) {
      if (await isSuppressed(ctx, address)) continue;
      await ctx.run('suppression.add', { channel: 'email', address, reason: crmOptedOut ? 'unsubscribe' : 'manual' });
      newlySuppressed++;
    }
    if (crmOptedOut && optOutTargets.size > 0) {
      await repo.saveAssertion(ctx.tx, link.id, { field: 'suppressed', syncedValue: true, remoteAt });
    }
    if (newlySuppressed > 0) changed = true;
    // The contact list shows the field `name`: it follows the CRM's first and last name, unless
    // somebody gave this person another name here.
    const joined = (v: Partial<Record<LocalField, unknown>>) => [str(v.firstName), str(v.lastName)].filter(Boolean).join(' ');
    const name = joined({ ...local.values, ...fields });
    if (('firstName' in fields || 'lastName' in fields) && name && (!local.name || local.name === joined(local.values))) (fields as Record<string, unknown>).name = name;
    if (Object.keys(fields).length > 0) await ctx.run('people.update', { personId: link.personId, fields });
    if (changed) n.updated++;
  }

  type Rejected = z.infer<typeof PushOutput>['rejected'];
  type Local = NonNullable<Awaited<ReturnType<typeof snapshot>>>;
  type NewContact = { personId: string; local: Local };
  /** At most this many addresses of one person are looked up in the CRM. */
  const MAX_ADDRESSES = 3;

  /**
   * Links the chosen people who have no link yet to the CRM's contact with one of their addresses,
   * and takes over what that contact holds by the rules of a pull. The rest is returned in `add`;
   * who cannot be added is refused with the reason. An error ends the push: nothing was sent yet.
   */
  async function linkChosen(
    ctx: ActionCtx,
    cap: CrmContacts,
    provider: ProviderId,
    mappings: FieldMapping[],
    personIds: string[],
    rejected: Rejected,
  ): Promise<{ linked: number; add: NewContact[] }> {
    const known = new Set((await repo.liveLinks(ctx.tx, provider, { personIds, limit: PAGE_LIMIT })).map((l) => l.personId));
    const pushesEmail = mappings.some((m) => m.localField === 'email' && m.direction !== 'pull');
    const add: NewContact[] = [];
    let linked = 0;
    for (const personId of personIds) {
      if (known.has(personId)) continue;
      const refuse = (reason: string, externalId = '') => void rejected.push({ externalId, personId, reason });
      const local = await snapshot(ctx, personId);
      if (!local) {
        refuse('there is no such contact here');
        continue;
      }
      if (local.emails.length === 0) {
        refuse('this contact has no email address, and contacts are matched by it');
        continue;
      }
      let contact: CrmChange | null = null;
      for (const email of local.emails.slice(0, MAX_ADDRESSES)) if ((contact = await cap.find(NO_CTX, email))) break;
      if (contact) {
        const other = await repo.linkByExternal(ctx.tx, provider, contact.externalId);
        if (other && other.personId !== personId) {
          refuse('the CRM has this address on a contact that is linked with somebody else here', contact.externalId);
          continue;
        }
        await repo.createLink(ctx.tx, provider, contact.externalId, personId);
        await applyChange(ctx, provider, mappings, contact, { received: 0, created: 0, updated: 0, conflicts: 0, keptSuppressions: 0, remoteDeleted: 0, skipped: 0 });
        linked++;
      } else if (local.suppressed) refuse('this contact asked for no more messages, so they are not added to the CRM');
      else if (!pushesEmail) refuse('the field mapping only reads from the CRM');
      else add.push({ personId, local });
    }
    return { linked, add };
  }

  /**
   * Adds people to the CRM and links them. Once something is in the CRM an error no longer ends the
   * push (that would forget the links made): who is left is refused with the reason.
   */
  async function addNew(
    ctx: ActionCtx,
    cap: CrmContacts,
    provider: ProviderId,
    mappings: FieldMapping[],
    people: NewContact[],
    now: Date,
    rejected: Rejected,
    done: boolean,
  ): Promise<number> {
    let created = 0;
    for (const [i, { personId, local }] of people.entries()) {
      const values = { ...local.values };
      if (!str(values.firstName) && !str(values.lastName) && local.name) {
        const [first, ...rest] = local.name.split(/\s+/);
        Object.assign(values, { firstName: first, lastName: rest.join(' ') });
      }
      const plan = decidePush(mappings, { ...local, values }, new Map(), now);
      let externalId: string;
      try {
        externalId = (await cap.create(NO_CTX, plan.fields)).externalId;
      } catch (err) {
        const { code, message } = err as { code?: unknown; message: string };
        const stops = STOPS.has(code);
        if (stops ? !done && created === 0 : !REFUSES.has(code)) throw err;
        const left = stops ? people.slice(i) : [people[i]!];
        for (const p of left) rejected.push({ externalId: '', personId: p.personId, reason: message });
        if (stops) break;
        continue;
      }
      const link = await repo.createLink(ctx.tx, provider, externalId, personId);
      for (const a of plan.agreed) await repo.saveAssertion(ctx.tx, link.id, { field: a.field, syncedValue: a.value, localAt: a.localAt });
      await repo.recordPush(ctx.tx, [{ linkId: link.id, error: null }], now);
      created++;
    }
    return created;
  }

  const pull = defineAction({
    id: 'crm_sync.pull',
    version: 1,
    title: 'Pull changes from the CRM',
    description:
      'Reads contacts changed in the CRM since the last pull and applies the mapped fields here. When both sides changed a field, the later edit wins. A suppression here is never lifted by the CRM, and a contact deleted in the CRM is not deleted here. Without a key for the active provider it answers needs_key.',
    input: PullInput,
    output: PullOutput,
    effects: ['write'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      const { provider, mappings } = await active(ctx);
      const cap = await crm(ctx, provider);
      const n: PullCounts = { received: 0, created: 0, updated: 0, conflicts: 0, keptSuppressions: 0, remoteDeleted: 0, skipped: 0 };
      let cursor = (await repo.cursor(ctx.tx, provider))?.cursor ?? null;
      for (let page = 0; page < input.pages; page++) {
        const res = await cap.pull(NO_CTX, cursor);
        for (const c of res.changes) {
          n.received++;
          await applyChange(ctx, provider, mappings, c, n);
        }
        const moved = res.cursor !== cursor;
        cursor = res.cursor;
        if (res.changes.length === 0 || !moved) break;
      }
      await repo.updateCursor(ctx.tx, provider, {
        ...(cursor !== null ? { cursor } : {}),
        lastPullAt: ctx.now(),
        pulled: n.received,
        conflicts: n.conflicts,
        lastError: null,
      });
      await ctx.emit('crm_sync.pulled', { provider, ...n });
      return { provider, ...n };
    },
  });

  const push = defineAction({
    id: 'crm_sync.push',
    version: 1,
    title: 'Push changes to the CRM',
    description:
      'Sends the mapped fields of linked people that changed here since the last sync to the CRM (all linked people, or the given personIds). A person given in personIds who is not linked yet is linked to the CRM contact with their email address, or added to the CRM when it has none; people who asked for no more messages are not added. `message` says what came of it, `rejected` why a person was not sent. A field the CRM changed later is left for pull. Never clears an opt-out in the CRM and never deletes CRM records. Without a key for the active provider it answers needs_key.',
    input: PushInput,
    output: PushOutput,
    effects: ['write', 'discloses_pii'],
    permissions: ['people:write'],
    idempotent: true,
    async handler(ctx, input) {
      const { provider, mappings } = await active(ctx);
      const cap = await crm(ctx, provider);
      const now = ctx.now();
      const rejected: z.infer<typeof PushOutput>['rejected'] = [];
      // Chosen people who are not linked yet: linked to the CRM's contact, or kept in `add`.
      const chosen = input.personIds ? [...new Set(input.personIds.map((i) => i.toLowerCase()))] : null;
      const found = chosen ? await linkChosen(ctx, cap, provider, mappings, chosen, rejected) : { linked: 0, add: [] };

      const links = await repo.liveLinks(ctx.tx, provider, { personIds: chosen ?? undefined, limit: PAGE_LIMIT });
      const changes: CrmChange[] = [];
      const plans = new Map<string, { link: LinkRow; agreed: ReturnType<typeof decidePush>['agreed'] }>();
      for (const link of links) {
        const local = await snapshot(ctx, link.personId);
        if (!local) continue;
        const plan = decidePush(mappings, local, await repo.assertions(ctx.tx, link.id), now);
        if (Object.keys(plan.fields).length === 0) continue;
        changes.push({ entity: 'person', op: 'upsert', externalId: link.externalId, localId: link.personId, fields: plan.fields, at: now.toISOString() });
        plans.set(link.externalId, { link, agreed: plan.agreed });
      }
      let result: Awaited<ReturnType<CrmSync['push']>> = { applied: 0, rejected: [] };
      if (changes.length > 0) result = await cap.push(NO_CTX, changes);
      // Each link sent records its outcome: accepted, or the reason the CRM refused it (crm_sync.links).
      const reasons = new Map(result.rejected.map((r) => [r.externalId, r.reason || 'refused by the CRM']));
      await repo.recordPush(ctx.tx, [...plans.values()].map((p) => ({ linkId: p.link.id, error: reasons.get(p.link.externalId) ?? null })), now);
      for (const [externalId, reason] of reasons) rejected.push({ externalId, personId: plans.get(externalId)?.link.personId ?? null, reason });
      for (const [externalId, p] of plans) {
        if (reasons.has(externalId)) continue;
        for (const a of p.agreed) await repo.saveAssertion(ctx.tx, p.link.id, { field: a.field, syncedValue: a.value, localAt: a.localAt });
      }
      // Without personIds the page rotates: the links just considered go to the back of the order.
      if (!chosen) await repo.markConsidered(ctx.tx, links.map((l) => l.id));

      const created = await addNew(ctx, cap, provider, mappings, found.add, now, rejected, result.applied > 0);
      const applied = result.applied + created;
      const considered = chosen ? chosen.length : links.length;
      const sent = changes.length + created;
      const say = applied > 0 ? (rejected.length > 0 ? 'partly' : 'sent') : rejected.length > 0 ? 'refused' : considered > 0 ? 'upToDate' : 'nothingLinked';
      await repo.updateCursor(ctx.tx, provider, { lastPushAt: now, pushed: applied, rejected: rejected.length, lastError: null });
      await ctx.emit('crm_sync.pushed', { provider, sent, applied, created, rejected: rejected.length });
      return { provider, considered, sent, applied, created, linked: found.linked, message: PUSH_MESSAGES[say], rejected };
    },
  });

  const status = defineAction({
    id: 'crm_sync.status',
    version: 1,
    title: 'CRM sync status',
    description: 'The active CRM, how many contacts are linked, how many the CRM deleted (kept here), and the totals and times of the last pull and push.',
    input: StatusInput,
    output: StatusOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx) {
      const { provider } = await active(ctx);
      const c = await repo.cursor(ctx.tx, provider);
      const counts = await repo.linkCounts(ctx.tx, provider);
      const synced = Boolean(c?.lastPullAt || c?.lastPushAt);
      const message = synced
        ? `${counts.linked} contacts linked with ${provider}; ${counts.remoteDeleted} deleted in the CRM are kept here; ${c!.conflicts} conflicts resolved by the later edit.`
        : `Not synced with ${provider} yet. Pull first: it links CRM contacts to people here by email. Or choose contacts and push them: that adds them to the CRM.`;
      return {
        state: synced ? ('ok' as const) : ('never_synced' as const),
        message,
        provider,
        linked: counts.linked,
        remoteDeleted: counts.remoteDeleted,
        pulled: c?.pulled ?? 0,
        pushed: c?.pushed ?? 0,
        rejected: c?.rejected ?? 0,
        conflicts: c?.conflicts ?? 0,
        lastPullAt: c?.lastPullAt ?? null,
        lastPushAt: c?.lastPushAt ?? null,
      };
    },
  });

  const links = defineAction({
    id: 'crm_sync.links',
    version: 1,
    title: 'CRM link per contact',
    description:
      'For up to 500 people: linked (a record in the active CRM), not_linked (none, or the CRM deleted it), or error (the CRM refused the last push of their record), with the record URL when known and when it was last synced.',
    input: LinksInput,
    output: LinksOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx, input) {
      const ids = [...new Set(input.personIds.map((i) => i.toLowerCase()))];
      const inst = await repo.install(ctx.tx);
      const provider = isProviderId(inst.providerId) ? inst.providerId : RECOMMENDED_PROVIDER;
      const byPerson = new Map<string, LinkStateRow>();
      for (const l of await repo.linkStates(ctx.tx, provider, ids)) {
        if (l.remoteDeletedAt) continue;
        // A person linked twice: a refused push wins (it needs attention), else the first link.
        const seen = byPerson.get(l.personId);
        if (!seen || (!seen.lastPushError && l.lastPushError)) byPerson.set(l.personId, l);
      }
      const base = provider === TWENTY_ID && typeof inst.settings.twentyUrl === 'string' ? inst.settings.twentyUrl.replace(/\/+$/, '') : null;
      return {
        links: ids.map((personId) => {
          const l = byPerson.get(personId);
          if (!l) return { personId, state: 'not_linked' as const, label: LINK_LABELS.not_linked, url: null, syncedAt: null };
          const state = l.lastPushError ? ('error' as const) : ('linked' as const);
          return {
            personId,
            state,
            label: LINK_LABELS[state],
            url: base && /^https?:\/\//.test(base) ? `${base}/object/person/${encodeURIComponent(l.externalId)}` : null,
            syncedAt: l.lastPushAt ?? l.createdAt,
          };
        }),
      };
    },
  });

  const mappingsList = defineAction({
    id: 'crm_sync.mappings.list',
    version: 1,
    title: 'CRM field mapping',
    description: 'The field mapping of the active CRM: each local field, the CRM property it syncs with, and the direction. The provider default when none was saved.',
    input: MappingsListInput,
    output: MappingsListOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx) {
      const a = await active(ctx);
      return { provider: a.provider, custom: a.custom, mappings: a.mappings };
    },
  });

  const mappingsUpdate = defineAction({
    id: 'crm_sync.mappings.update',
    version: 1,
    title: 'Save CRM field mapping',
    description:
      'Saves the field mapping of the active CRM: for each local field the CRM property name (empty leaves it unsynced), and one direction for all of them (fields the provider only reads stay pull-only). Saving with no field restores the provider default.',
    input: MappingsUpdateInput,
    output: MappingsListOutput,
    effects: ['admin'],
    permissions: ['modules:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const { provider } = await active(ctx);
      const defaults = DEFAULT_MAPPINGS[provider];
      const mappings: FieldMapping[] = [];
      for (const f of LOCAL_FIELDS) {
        const remote = input[f]?.trim();
        if (!remote) continue;
        const pullOnly = defaults.find((d) => d.localField === f && d.remoteField === remote)?.direction === 'pull';
        mappings.push({ localField: f, remoteField: remote, direction: pullOnly ? 'pull' : input.direction });
      }
      if (mappings.some((m) => m.localField === 'email') === false && mappings.length > 0) {
        throw new ZtrError('invalid_input', 'map the email field: contacts are linked by email');
      }
      await repo.saveMappings(ctx.tx, provider, mappings);
      const saved = mappings.length > 0;
      return { provider, custom: saved, mappings: saved ? mappings : defaults };
    },
  });

  const settingsUpdate = defineAction({
    id: 'crm_sync.settings.update',
    version: 1,
    title: 'CRM sync settings',
    description: 'Chooses the CRM (HubSpot, Attio, Pipedrive or your own Twenty) and saves its settings through tools.configure.',
    input: SettingsInput,
    output: SettingsOutput,
    effects: ['admin'],
    permissions: ['modules:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const { providerId, ...rest } = input;
      if (providerId === TWENTY_ID && !rest.twentyUrl) throw new ZtrError('invalid_input', 'Twenty needs the address of your instance (twentyUrl)');
      const settings = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined && v !== ''));
      const v = await ctx.run<unknown, { state: string }>('tools.configure', { id: TOOL_ID, providerId, settings });
      return { providerId, state: v.state };
    },
  });

  return defineTool({
    actions: [pull, push, status, links, mappingsList, mappingsUpdate, settingsUpdate],
    providers: createProviders(),
    async exportPerson(ctx, personId) {
      return { crmLinks: (await repo.linksForPerson(ctx.tx, personId)).map((l) => ({ provider: l.provider, externalId: l.externalId, remoteDeletedAt: l.remoteDeletedAt })) };
    },
    async purgePerson(ctx, personId) {
      await repo.purgePerson(ctx.tx, personId);
    },
  });
}

export default createTool();
