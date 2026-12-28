// Verification tool (hybrid, provides `email.verify@1`). Providers: `builtin` (code, no key),
// `millionverifier` (api) and `hunter` (api, through @ztr/piece-host). Its actions record each
// check in `tool_verification.result` and set `contact_point.verification_state`; the core gate
// blocks `invalid` addresses with reason `invalid_address`.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Target, ZtrError, defineAction, defineTool, practiceProviders, servedProvider, targetListInput, type ActionCtx, type ToolDef } from '@ztr/sdk';
import { builtinProvider, checkBuiltin, isRoleAddress, type MxResolver } from './builtin.js';
import { millionVerifierProvider } from './millionverifier.js';
import { hunterProvider } from './hunter.js';
import { sqlRepo, type VerificationRepo } from './repo.js';
import { PROVIDER_CREDIT, type VerifyResult } from './common.js';
import { checkMaxMicros, checksEstimate } from './prices.js';

export { checkBuiltin, syntaxOk, isRoleAddress, isDisposable, builtinProvider } from './builtin.js';
export { verifyMillionVerifier, millionVerifierProvider, MV_BASE } from './millionverifier.js';
export { verifyHunter, hunterProvider, mapHunter, HUNTER_BASE } from './hunter.js';
export type { VerificationRepo } from './repo.js';

const Status = z.enum(['valid', 'invalid', 'risky', 'unknown']);

const TOOL_ID = 'verification';
const ProviderId = z.enum(['builtin', 'millionverifier', 'hunter']);

export const VerifyInput = z.object({ contactPointId: z.uuid(), providerId: ProviderId.optional() });
export const VerifyOutput = z.object({
  contactPointId: z.string(),
  resultId: z.string(),
  status: Status,
  reason: z.string().nullable(),
  provider: z.string(),
  checkedAt: z.date(),
  /** What the check cost, in micro-USD (credits at the price of the vendor's plan). */
  costMicros: z.number().int(),
});
/** Version 1 input: one list, snapshotted. */
export const VerifyListByListInput = z.object({
  listId: z.uuid(),
  onlyUnverified: z.boolean().default(true),
  limit: z.number().int().min(1).max(1000).default(500),
});
/** Version 2 input: the shared bulk target (exactly one of personIds, listId, sourceRun, filter). */
export const VerifyListByTargetInput = z
  .object({
    target: Target,
    onlyUnverified: z.boolean().default(true),
    limit: z.number().int().min(1).max(1000).default(500),
  })
  .strict();
export const VerifyContactListInput = z.union([VerifyListByTargetInput, VerifyListByListInput]);
export const VerifyContactListOutput = z.object({
  /** The list checked (null for a target that is not a list). */
  listId: z.string().nullable(),
  snapshotVersion: z.number().int().nullable(),
  total: z.number().int(),
  verified: z.number().int(),
  counts: z.object({ valid: z.number().int(), invalid: z.number().int(), risky: z.number().int(), unknown: z.number().int() }),
  /** `budget`: a spend limit here; `provider_credit`: the vendor's account is empty. */
  stopped: z.enum(['budget', 'provider_credit', 'throttled', 'unavailable', 'auth_expired', 'outcome_unknown']).nullable(),
  /** Why the provider stopped it and what to do, in plain words. */
  message: z.string().nullable(),
  costMicros: z.number().int(),
});
export const ResultsListInput = z.object({
  personId: z.uuid().optional(),
  contactPointId: z.uuid().optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export const ResultsListOutput = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      contactPointId: z.string(),
      email: z.string(),
      provider: z.string(),
      status: Status,
      reason: z.string().nullable(),
      checkedAt: z.date(),
    }),
  ),
});
export const SettingsInput = z.object({ verifyOnImport: z.boolean().optional(), skipRoleAddresses: z.boolean().optional() });
export const SettingsOutput = z.object({ verifyOnImport: z.boolean(), skipRoleAddresses: z.boolean(), state: z.string() });

type Verify = (ctx: never, i: { email: string }) => Promise<VerifyResult>;

/** How the Contacts grid names a primary email's status (core `people.list` `emailStatus`). */
export const EMAIL_STATUSES = ['valid', 'risky', 'invalid', 'unknown', 'none'] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];
export const EMAIL_STATUS_LABELS: Record<EmailStatus, string> = { valid: 'Valid', risky: 'Risky', invalid: 'Invalid', unknown: 'Not checked', none: 'No email' };
const PEOPLE_PAGE = 200;
export const EmailStatusesInput = z.object({ personIds: z.array(z.uuid()).min(1).max(500) }).strict();
export const EmailStatusesOutput = z.object({
  items: z.array(z.object({ personId: z.string(), status: z.enum(EMAIL_STATUSES), label: z.string() })),
});
type StatusRow = { id: string; emailStatus?: string; primaryEmail: string | null; verification?: string | null };
/** A row's status; a core without `emailStatus` falls back to the verification state. */
function emailStatusOf(p: StatusRow): EmailStatus {
  if (p.emailStatus && (EMAIL_STATUSES as readonly string[]).includes(p.emailStatus)) return p.emailStatus as EmailStatus;
  if (p.primaryEmail === null) return 'none';
  const v = p.verification;
  return v === 'valid' || v === 'risky' || v === 'invalid' ? v : 'unknown';
}

export interface VerificationOptions {
  repo?: VerificationRepo;
  resolveMx?: MxResolver;
}

/** Codes after which a batch stops (and keeps what it verified so far) instead of failing. */
const STOP_CODES = new Map<string, z.infer<typeof VerifyContactListOutput>['stopped']>([
  ['quota_exhausted', 'budget'],
  ['budget_exceeded', 'budget'], // core's code when the run's maximum, the day or the month is used up
  ['throttled', 'throttled'],
  ['unavailable', 'unavailable'],
  ['auth_expired', 'auth_expired'],
  ['outcome_unknown', 'outcome_unknown'],
]);

/** Why a batch stops at this error, or undefined when it is about one address (or no answer of a provider). */
function stopOf(err: unknown): z.infer<typeof VerifyContactListOutput>['stopped'] | undefined {
  const e = err as { code?: unknown; details?: { reason?: unknown } | null } | null;
  return e?.code === 'quota_exhausted' && e.details?.reason === PROVIDER_CREDIT ? 'provider_credit' : STOP_CODES.get(String(e?.code));
}

/** Most people a non-list target of `verify_list` may cover. */
const TARGET_PEOPLE_MAX = 10_000;

/** At most this many addresses are checked per import (the tool's perRun limit). */
const IMPORT_VERIFY_LIMIT = 1000;

export function createVerificationTool(o: VerificationOptions = {}): ToolDef {
  const repo = o.repo ?? sqlRepo;

  async function verifyOne(ctx: ActionCtx, contactPointId: string, getVerify: () => Promise<Verify>, providerId?: string) {
    const cp = await repo.contactPoint(ctx.tx, contactPointId);
    if (!cp) throw new ZtrError('not_found', `contact point "${contactPointId}" not found`);
    if (cp.kind !== 'email') throw new ZtrError('invalid_input', 'only email contact points can be verified');
    const inst = await repo.install(ctx.tx);
    let r: VerifyResult;
    let provider: string;
    if (inst.settings.skipRoleAddresses && isRoleAddress(cp.value)) {
      // No paid call for a role address; built-in checks still catch bad syntax and missing MX.
      const b = await checkBuiltin(cp.value, o.resolveMx);
      r = b.status === 'invalid' ? b : { status: 'risky', reason: 'role_address', costMicros: 0 };
      provider = 'builtin';
    } else {
      const check = await getVerify();
      r = await check(undefined as never, { email: cp.value });
      // Core asks another connection when the chosen one is down: the result carries the name of the one that answered.
      provider = servedProvider(check)?.providerId ?? providerId ?? inst.providerId ?? 'builtin';
    }
    const checkedAt = ctx.now();
    const reason = r.reason ?? null;
    const resultId = await repo.saveResult(ctx.tx, { contactPointId, provider, status: r.status, reason, checkedAt });
    await ctx.emit('verification.checked', { contactPointId, personId: cp.personId, provider, status: r.status, result: r.status, reason });
    return { contactPointId, resultId, status: r.status, reason, provider, checkedAt, costMicros: r.costMicros ?? 0 };
  }

  const capability = (ctx: ActionCtx, providerId?: string) => () =>
    ctx.capability('email.verify@1', providerId ? { providerId: `${TOOL_ID}/${providerId}` } : undefined) as Promise<Verify>;

  /** The people of a non-list target, paged through `people.list` (ids are never sent in bulk). */
  async function targetPersonIds(ctx: ActionCtx, target: Target, max: number): Promise<string[]> {
    const bases: Record<string, unknown>[] = [];
    if ('personIds' in target) {
      const ids = [...new Set(target.personIds)];
      for (let i = 0; i < ids.length; i += 200) bases.push({ personIds: ids.slice(i, i + 200) });
    } else {
      bases.push(targetListInput(target));
    }
    const out: string[] = [];
    for (const base of bases) {
      let cursor: string | null = null;
      do {
        const page: { people: { id: string }[]; nextCursor: string | null } = await ctx.run('people.list', {
          ...base,
          limit: 200,
          ...(cursor ? { cursor } : {}),
        });
        out.push(...page.people.map((p) => p.id));
        cursor = page.nextCursor;
        // Stops paging at `max` people (a very large filter is checked up to there).
      } while (cursor && out.length < max);
      if (out.length >= max) break;
    }
    return out;
  }

  const verify = defineAction({
    id: 'verification.verify',
    version: 1,
    title: 'Verify email address',
    description:
      'Verifies one email contact point with the configured provider, records the result and sets its verification_state (invalid addresses are then blocked by the gate). costMicros says what the check cost. providerId asks that connected provider only.',
    input: VerifyInput,
    output: VerifyOutput,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: false,
    /** For the approval ticket: one check, by whichever connection answers. */
    async estimateCost(ctx, input) {
      return checksEstimate(1, input.providerId ? [input.providerId] : (await repo.install(ctx.tx)).connected, false);
    },
    async handler(ctx, input) {
      return verifyOne(ctx, input.contactPointId, capability(ctx, input.providerId), input.providerId);
    },
  });

  const verifyContactList = defineAction({
    id: 'verification.verify_list',
    version: 2,
    title: 'Verify a list',
    description:
      "Verifies email contact points one by one: of a list (snapshotted), or of a target (exactly one of personIds, listId, sourceRun or a people.list filter, paged server-side). Each check is budget-checked; the batch stops at the budget, at the approved maximum, at an empty provider account or a provider outage, and reports what it verified, what it cost and why it stopped.",
    input: VerifyContactListInput,
    output: VerifyContactListOutput,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: false,
    /** For the approval ticket: up to `limit` checks, each at the price of the dearest connected provider. */
    async estimateCost(ctx, input) {
      return checksEstimate(input.limit, (await repo.install(ctx.tx)).connected, true);
    },
    async handler(ctx, input) {
      // A list (version 1 input, or a `{ listId }` target) is snapshotted; any other target is
      // paged through people.list.
      const listId = 'listId' in input ? input.listId : 'listId' in input.target ? input.target.listId : null;
      let snapshotVersion: number | null = null;
      let ids: string[];
      if (listId !== null) {
        const snap = await ctx.run<{ listId: string }, { version: number }>('lists.snapshot', { listId });
        snapshotVersion = snap.version;
        ids = await repo.listContactPoints(ctx.tx, listId, snap.version, input.onlyUnverified, input.limit);
      } else {
        const people = await targetPersonIds(ctx, (input as z.infer<typeof VerifyListByTargetInput>).target, TARGET_PEOPLE_MAX);
        ids = await repo.personContactPoints(ctx.tx, people, input.onlyUnverified, input.limit);
      }
      const counts = { valid: 0, invalid: 0, risky: 0, unknown: 0 };
      let stopped: z.infer<typeof VerifyContactListOutput>['stopped'] = null;
      let message: string | null = null;
      let verified = 0;
      let costMicros = 0;
      const most = checkMaxMicros((await repo.install(ctx.tx)).connected);
      let cached: Verify | undefined;
      const getVerify = async () => (cached ??= await capability(ctx)());
      for (const id of ids) {
        // Run from an approval: stop before a check that could pass the approved maximum.
        if (ctx.approvedMaxMicros !== undefined && costMicros + most > ctx.approvedMaxMicros) {
          stopped = 'budget';
          break;
        }
        try {
          const r = await verifyOne(ctx, id, getVerify);
          counts[r.status] += 1;
          verified += 1;
          costMicros += r.costMicros;
        } catch (err) {
          const stop = stopOf(err);
          if (!stop) throw err;
          stopped = stop;
          if (stop !== 'budget') message = String((err as { message?: unknown }).message ?? '').slice(0, 300) || null;
          break;
        }
      }
      await ctx.emit('verification.list_checked', { listId, total: ids.length, verified, stopped, counts });
      // The run-level event notifications read (core `runs/events.ts` RUN_FINISHED).
      // Verification is synchronous: the run is this call (its list and snapshot when it checked a list).
      await ctx.emit('run.finished', {
        toolId: 'verification',
        runId: listId !== null ? `list:${listId}:${snapshotVersion ?? 0}` : `target:${randomUUID()}`,
        kind: 'verification',
        found: verified,
        state: stopped === null ? 'succeeded' : stopped === 'budget' ? 'stopped_at_budget' : 'failed',
      });
      return { listId, snapshotVersion, total: ids.length, verified, counts, stopped, message, costMicros };
    },
  });

  const resultsList = defineAction({
    id: 'verification.results.list',
    version: 1,
    title: 'Verification results',
    description: 'Lists verification results, newest first, for a person or a contact point.',
    input: ResultsListInput,
    output: ResultsListOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      return { results: await repo.results(ctx.tx, input) };
    },
  });

  const emailStatuses = defineAction({
    id: 'verification.email_statuses',
    version: 1,
    title: 'Email status per contact',
    description:
      'For up to 500 people: the status of the primary email the Contacts grid shows (valid, risky, invalid, unknown = not checked, none = no email) with its label (Valid, Risky, Invalid, Not checked, No email).',
    input: EmailStatusesInput,
    output: EmailStatusesOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const ids = [...new Set(input.personIds.map((i) => i.toLowerCase()))];
      const found = new Map<string, EmailStatus>();
      for (let i = 0; i < ids.length; i += PEOPLE_PAGE) {
        const page = ids.slice(i, i + PEOPLE_PAGE);
        const out = await ctx.run<unknown, { people: StatusRow[] }>('people.list', { personIds: page, limit: page.length });
        for (const p of out.people) found.set(p.id, emailStatusOf(p));
      }
      return {
        items: ids.flatMap((personId) => {
          const status = found.get(personId);
          return status ? [{ personId, status, label: EMAIL_STATUS_LABELS[status] }] : [];
        }),
      };
    },
  });

  const settingsUpdate = defineAction({
    id: 'verification.settings.update',
    version: 1,
    title: 'Verification settings',
    description: 'Saves the tool settings (verifyOnImport, skipRoleAddresses) through tools.configure on the current provider.',
    input: SettingsInput,
    output: SettingsOutput,
    effects: ['admin'],
    permissions: ['modules:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const inst = await repo.install(ctx.tx);
      if (!inst.providerId) throw new ZtrError('invalid_input', 'choose a provider with tools.configure first');
      const settings = { ...inst.settings, ...input };
      const view = await ctx.run<unknown, { state: string }>('tools.configure', {
        id: 'verification',
        providerId: inst.providerId,
        settings,
      });
      return { ...settings, state: view.state };
    },
  });

  /** The contact points one finished import added are checked when the `verifyOnImport` setting is on. */
  async function onImportCompleted(ctx: ActionCtx, event: { payload: unknown }): Promise<void> {
    const importJobId = (event.payload as { importJobId?: unknown } | null)?.importJobId;
    if (typeof importJobId !== 'string') return;
    const inst = await repo.install(ctx.tx);
    if (!inst.settings.verifyOnImport || !inst.providerId) return;
    const ids = await repo.importContactPoints(ctx.tx, importJobId, IMPORT_VERIFY_LIMIT);
    const counts = { valid: 0, invalid: 0, risky: 0, unknown: 0 };
    let stopped: z.infer<typeof VerifyContactListOutput>['stopped'] = null;
    let verified = 0;
    let failed = 0;
    let cached: Verify | undefined;
    const getVerify = async () => (cached ??= await capability(ctx)());
    for (const id of ids) {
      try {
        const r = await verifyOne(ctx, id, getVerify);
        counts[r.status] += 1;
        verified += 1;
      } catch (err) {
        const stop = stopOf(err);
        // SR-5: one address the provider rejects (e.g. invalid_input) is skipped; throwing here
        // would roll back the results already paid for and re-run them on every outbox retry.
        if (!stop) {
          if (typeof (err as { code?: unknown } | null)?.code !== 'string') throw err; // not a provider answer
          failed += 1;
          continue;
        }
        stopped = stop;
        break;
      }
    }
    await ctx.emit('verification.import_checked', { importJobId, total: ids.length, verified, failed, stopped, counts });
  }

  return defineTool({
    actions: [verify, verifyContactList, resultsList, emailStatuses, settingsUpdate],
    subscribers: { 'import.completed': onImportCompleted },
    providers: practiceProviders(TOOL_ID, {
      builtin: builtinProvider(o.resolveMx),
      millionverifier: millionVerifierProvider(),
      hunter: hunterProvider(),
    }),
    async exportPerson(ctx, personId) {
      return { results: await repo.resultsForPerson(ctx.tx, personId) };
    },
    // Returns the deleted row count; the loader records it in the erasure receipt.
    async purgePerson(ctx, personId) {
      return (await repo.purgePerson(ctx.tx, personId)) as unknown as void;
    },
  });
}

export default createVerificationTool();
