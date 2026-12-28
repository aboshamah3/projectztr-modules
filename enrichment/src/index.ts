// Enrichment tool (connector, provides `person.enrich@1`). Providers: `icypeas` (recommended),
// `hunter`, `prospeo`, `leadmagic`, `findymail`, `fullenrich`, `people-data-labs`.
//
// `enrichment.enrich` runs the waterfall for one person: cache → built-in site extraction (via
// `page.fetch@1` when the scraping tool is active) → the tool's chosen provider (through the
// core capability router: egress, credential, budget and usage handled by core) → the
// alternatives the user enabled in settings, each with its own credential
// (`enrichment.<providerId>`), a budget check before the call and a usage-ledger row after it.
// It stops at the first verified email; a catch-all is recorded `unknown`, never `valid`. A step is named
// after the provider that answered it, also when core asked another connection than the chosen one.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ZtrError,
  defineAction,
  defineTool,
  practiceProviders,
  servedProvider,
  type ActionCtx,
  type ToolDef,
  type PageFetch,
  type PersonEnrichInput,
  type ProviderCtx,
  Target,
  targetListInput,
} from '@ztr/sdk';
import { PROVIDER_CREDIT, lookupKey, type EmailStatus } from './common.js';
import { CHECK_MAX_MICROS, addCost, atMost, checkPart, lookupMaxMicros, lookupPart, pagePart, sumCost, worstLookups, type Cost, type CostPart } from './prices.js';
import { PROVIDER_IDS, RECOMMENDED_PROVIDER, createProviders, egressOf, specOf } from './providers/index.js';
import { sqlRepo, type BulkOutcome, type DoneBefore, type EnrichmentRepo, type InstallInfo } from './repo.js';
import { SITE_PATHS, extractFromSite } from './site.js';
import { SkipStep, isBudgetStop, isEmptyAccount, runWaterfall, type Hit, type Step, type Verify } from './waterfall.js';

export { runWaterfall, SkipStep } from './waterfall.js';
export { emailsOnPage, pickPersonalEmail, extractFromSite } from './site.js';
export { PROVIDER_IDS, RECOMMENDED_PROVIDER, SPECS, specOf, egressOf } from './providers/index.js';
export { lookupKey } from './common.js';
export type { EnrichmentRepo } from './repo.js';

export const TOOL_ID = 'enrichment';
/**
 * Providers known to bill only when they find an address. A preview is `exact` only when every
 * provider in the waterfall is listed here and nothing needs a (per-check billed) verification.
 * Empty on purpose: a preview with Icypeas or MillionVerifier says "at most".
 */
export const BILLS_ON_SUCCESS_ONLY: ReadonlySet<string> = new Set<string>();
/** The queue of the bulk find-and-verify job. */
export const BULK_QUEUE = 'enrichment.bulk';
/** Most people one bulk run works on (a filter matching more is refused). */
export const BULK_TARGET_MAX = 10_000;
/** `people.list` page size while a bulk run pages its target. */
const PAGE = 200;
/** Outcomes per `enrichment.bulk_status` page. */
const OUTCOMES_PAGE = 500;

/**
 * Spending of one run: `reserve` refuses (with `quota_exhausted`) a call that could take the
 * total past the limit, before the call is made; `charge` adds what a call cost.
 */
export class SpendMeter {
  constructor(
    readonly limitMicros: number,
    public spentMicros = 0,
  ) {}
  fits(micros: number): boolean {
    return this.spentMicros + micros <= this.limitMicros;
  }
  reserve(micros: number): void {
    if (!this.fits(micros)) {
      throw new ZtrError('quota_exhausted', 'the run reached its spending limit', { reason: 'run_limit' });
    }
  }
  charge(micros: number): void {
    if (Number.isFinite(micros) && micros > 0) this.spentMicros += micros;
  }
}

/** The check step's name in `RunState.empty`; the chosen provider's is `CHOSEN`. */
const CHECKS = 'checks';
const CHOSEN = 'chosen';

/** What the people of one run share. */
interface RunState {
  meter: SpendMeter;
  /**
   * The accounts that turned out empty (alternatives without a key too), with the vendor's refusal: they are
   * not asked again in this run.
   */
  empty: Map<string, unknown>;
}
const newRun = (limitMicros = Number.POSITIVE_INFINITY, spentMicros = 0): RunState => ({ meter: new SpendMeter(limitMicros, spentMicros), empty: new Map() });

/** Whether nobody is left to ask in this run: then it ends instead of failing person by person. */
const nobodyLeft = (run: RunState, inst: InstallInfo): boolean =>
  run.empty.has(CHOSEN) && inst.settings.alternatives.every((a) => a === (inst.providerId ?? RECOMMENDED_PROVIDER) || run.empty.has(a));

/** A failed call that the vendor may bill all the same: its outcome is unknown, or its search still runs. */
const mayBeBilled = (err: unknown): boolean => {
  const e = err as { code?: unknown; details?: { pending?: unknown } | null } | null;
  return e?.code === 'outcome_unknown' || (e?.details?.pending === true && !countedBefore(err));
};
/** A search that still runs, whose cost an earlier try counted. */
const countedBefore = (err: unknown): boolean => (err as { details?: { resumed?: unknown } | null } | null)?.details?.resumed === true;
/** A call that added no cost: the vendor refused it (a wrong key, an empty account, too many calls), or it was counted before. */
const addedNothing = (err: unknown): boolean => {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'invalid_credentials' || code === 'throttled' || isEmptyAccount(err) || countedBefore(err);
};

interface EnrichOptions {
  /** Check an address the provider did not verify (default true). */
  verify?: boolean;
  run?: RunState;
  /** Ask only this connection: no cache, no website, no alternatives. */
  providerId?: string;
  /**
   * Inside a bulk job core granted: the grant id. Usage rows are recorded under
   * `<grant id>:<lookup id>`, so core counts them against the run's approved maximum.
   */
  usageRunPrefix?: string;
}
/** Credential name of an enabled alternative (saved through `secrets.request_link`). */
export const alternativeCredential = (providerId: string): string => `enrichment.${providerId}`;

/**
 * A provider's vendor where tool.json declares one that differs from the provider id (none
 * today; a test keeps this in step with tool.json).
 */
export const PROVIDER_VENDOR: Readonly<Record<string, string>> = {};

/**
 * The credentials an alternative's key is read from, first found wins: the alternative's own
 * (`enrichment.<id>`), the tool's own key for that provider (`tool.enrichment.<id>`), then the
 * vendor key every tool shares (`vendor.<vendor>`), so a key saved once for the vendor
 * also serves the waterfall.
 */
export const alternativeCredentials = (providerId: string): string[] => [
  alternativeCredential(providerId),
  `tool.enrichment.${providerId}`,
  `vendor.${PROVIDER_VENDOR[providerId] ?? providerId}`,
];

const Status = z.enum(['valid', 'invalid', 'risky', 'unknown']);
const ProviderId = z.enum(PROVIDER_IDS as [string, ...string[]]);

const StepRecord = z.object({
  source: z.string(),
  outcome: z.enum(['hit', 'unverified', 'miss', 'skipped', 'error', 'budget']),
  status: Status.optional(),
  code: z.string().optional(),
  message: z.string().optional(),
});

export const EnrichInput = z.object({ personId: z.uuid(), force: z.boolean().default(false), providerId: ProviderId.optional() });
export const EnrichOutput = z.object({
  personId: z.string(),
  email: z.string().nullable(),
  emailStatus: Status.nullable(),
  title: z.string().nullable(),
  phone: z.string().nullable(),
  source: z.string().nullable(),
  verified: z.boolean(),
  stopped: z.enum(['budget']).nullable(),
  skipped: z.enum(['has_verified_email', 'no_lookup_input']).nullable(),
  contactPointId: z.string().nullable(),
  /** What the lookups and checks cost, in micro-USD (credits at the price of the vendor's plan). */
  costMicros: z.number().int(),
  steps: z.array(StepRecord),
});
export type EnrichOutput = z.infer<typeof EnrichOutput>;

/** Version 1 input (kept: `b2b_databases.contacts.reveal` runs it in place and reads its counts). */
export const BulkInput = z.object({ personIds: z.array(z.uuid()).min(1).max(200), force: z.boolean().default(false) });
/** Version 2 input: a target, whether to verify, and the most the run may spend. Runs as a job. */
export const BulkRunInput = z.object({ target: Target, verify: z.boolean().default(true), maxMicros: z.number().int().min(0) }).strict();
export const EnrichBulkInput = z.union([BulkRunInput, BulkInput]);
export const BulkRunOutput = z.object({ jobId: z.string() });
export const BulkOutput = z.object({
  total: z.number().int(),
  processed: z.number().int(),
  found: z.number().int(),
  verified: z.number().int(),
  skipped: z.number().int(),
  failed: z.number().int(),
  stopped: z.enum(['budget']).nullable(),
  /** People at the end of the selection who were not looked up: a limit or an empty account ended the run. */
  left: z.number().int(),
  costMicros: z.number().int(),
});
export const PreviewInput = z
  .object({
    target: Target,
    verify: z.boolean().default(true),
    inPlace: z.boolean().default(false).describe('Price version 1 of enrich_bulk, which looks up everybody without a verified address, also the people a job skips.'),
  })
  .strict();
export const PreviewOutput = z.object({
  selected: z.number().int(),
  needAddress: z.number().int(),
  needVerification: z.number().int(),
  alreadyDone: z.number().int(),
  maxMicros: z.number().int(),
  /** The part of maxMicros that is paid with money; the rest is credits of the person's own plans. */
  moneyMicros: z.number().int(),
  /** True only when the price is known exactly (see BILLS_ON_SUCCESS_ONLY); otherwise "at most". */
  exact: z.boolean(),
  basis: z.string(),
});
export type PreviewOutput = z.infer<typeof PreviewOutput>;

const JobState = z.enum(['queued', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled']);
export const BulkStatusInput = z.object({ jobId: z.uuid(), cursor: z.string().max(100).optional() });
export const BulkStatusOutput = z.object({
  state: JobState,
  selected: z.number().int(),
  found: z.number().int(),
  verified: z.number().int(),
  skipped: z.number().int(),
  failed: z.number().int(),
  spentMicros: z.number().int(),
  /** The run's limit (the user's maximum, lowered to the approved maximum when there is one). */
  maxMicros: z.number().int(),
  stoppedAtBudget: z.boolean(),
  outcomes: z.array(
    z.object({
      personId: z.string(),
      address: z.enum(['found', 'had', 'not_found', 'failed']),
      verification: z.enum(['valid', 'risky', 'invalid', 'unknown', 'skipped']),
    }),
  ),
  nextCursor: z.string().nullable(),
});
export type BulkStatusOutput = z.infer<typeof BulkStatusOutput>;

/** The slice of a `people.list` row a bulk run reads. */
const ListRow = z.object({ id: z.string(), primaryEmail: z.string().nullable(), verificationState: z.string().nullable() });
type ListRow = z.infer<typeof ListRow>;
const ListPage = z.object({ people: z.array(ListRow), nextCursor: z.string().nullable() });

/** What is left to do for one person: nothing, find an address (then check it), or only check it. */
export type Plan = 'done' | 'address' | 'verify';
export function planOf(row: ListRow, done: { has(personId: string): boolean }, verify: boolean): Plan {
  if (done.has(row.id)) return 'done';
  const state = row.primaryEmail ? row.verificationState : null;
  if (state === 'valid') return 'done';
  if (!row.primaryEmail || state === 'invalid') return 'address';
  if (verify && (state === null || state === 'unverified')) return 'verify';
  return 'done';
}

/** The people of a target, one `people.list` page at a time (ids are never sent in bulk). */
export async function* targetPages(ctx: Pick<ActionCtx, 'run'>, target: Target): AsyncGenerator<ListRow[]> {
  let seen = 0;
  const count = (n: number) => {
    seen += n;
    if (seen > BULK_TARGET_MAX) {
      throw new ZtrError('invalid_input', `this selection has more than ${BULK_TARGET_MAX} people; narrow it down first`);
    }
  };
  // `people.list` takes at most 200 ids, so picked people are asked for in chunks of 200.
  const bases: Record<string, unknown>[] = [];
  if ('personIds' in target) {
    const ids = [...new Set(target.personIds)];
    for (let i = 0; i < ids.length; i += PAGE) bases.push({ personIds: ids.slice(i, i + PAGE) });
  } else {
    bases.push(targetListInput(target));
  }
  for (const base of bases) {
    let cursor: string | null = null;
    do {
      const page: z.infer<typeof ListPage> = ListPage.parse(await ctx.run('people.list', { ...base, limit: PAGE, ...(cursor ? { cursor } : {}) }));
      count(page.people.length);
      yield page.people;
      cursor = page.nextCursor;
    } while (cursor);
  }
}

/** "$0.05", "$2.75": a micro-USD amount for a basis line. */
export function usd(micros: number): string {
  const v = micros / 1_000_000;
  return v >= 1 || v === 0 ? `$${v.toFixed(2)}` : `$${String(Number(v.toFixed(4)))}`;
}

/** How the cost of a basis line is paid, when that is not simply money. */
export function paidWith(c: Cost): string {
  if (c.maxMicros === 0 || c.moneyMicros === undefined) return '';
  return c.moneyMicros === 0 ? ' (in credits of your own plans)' : ` (up to ${usd(c.moneyMicros)} of it in money, the rest in credits of your own plans)`;
}

export const ProvenanceInput = z.object({ personId: z.uuid(), limit: z.number().int().min(1).max(500).default(100) });
export const ProvenanceOutput = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      field: z.enum(['email', 'title', 'phone']),
      value: z.string(),
      provider: z.string(),
      status: Status,
      confidence: z.number().nullable(),
      at: z.date(),
    }),
  ),
});

export const SettingsInput = z.object({
  siteExtraction: z.boolean().optional(),
  cacheDays: z.number().int().min(0).max(3650).optional(),
  alternatives: z.array(ProviderId).max(PROVIDER_IDS.length).optional(),
});
export const SettingsOutput = z.object({
  siteExtraction: z.boolean(),
  cacheDays: z.number().int(),
  alternatives: z.array(z.string()),
  state: z.string(),
});

/** What the router hands back from `person.enrich@1` (this tool's providers add the status fields). */
const EnrichResultShape = z.object({
  email: z.string().optional(),
  title: z.string().optional(),
  phone: z.string().optional(),
  confidence: z.number(),
  costMicros: z.number(),
  verified: z.boolean().optional(),
  emailStatus: Status.optional(),
  catchAll: z.boolean().optional(),
});

/** The slice of `people.get` the tool reads. */
const PersonShape = z.object({
  id: z.string(),
  displayName: z.string().nullable().optional(),
  values: z.record(z.string(), z.unknown()).default({}),
  contactPoints: z.array(z.object({ id: z.string(), kind: z.string(), value: z.string(), verificationState: z.string() })).default([]),
  organizations: z.array(z.object({ domain: z.string().nullable().optional(), isPrimary: z.boolean().optional() })).default([]),
});

export interface EnrichmentOptions {
  repo?: EnrichmentRepo;
  /**
   * The egress-checked fetch an alternative's `ProviderCtx` gets (exact https hosts from the
   * manifest, no redirects). Tests point it at the stub server.
   */
  fetchFor?: (hosts: readonly string[]) => typeof fetch;
}

/** `fetch` that only reaches the given hosts over https and never follows a redirect. */
export function allowlistFetch(hosts: readonly string[]): typeof fetch {
  const allowed = new Set(hosts.map((h) => h.toLowerCase()));
  return ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== 'https:' || !allowed.has(url.host.toLowerCase())) {
      return Promise.reject(new ZtrError('forbidden', `egress to ${url.host} is not declared for this provider`));
    }
    return fetch(url, { ...init, redirect: 'error' });
  }) as typeof fetch;
}

const val = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

/** Lookup input from a person: name fields (or the display name), primary company domain, LinkedIn URL. */
export function lookupInput(p: z.infer<typeof PersonShape>): PersonEnrichInput {
  const v = p.values;
  let firstName = val(v.firstName) ?? val(v.first_name);
  let lastName = val(v.lastName) ?? val(v.last_name);
  if ((!firstName || !lastName) && p.displayName) {
    const parts = p.displayName.trim().split(/\s+/);
    if (parts.length >= 2) {
      firstName ??= parts[0];
      lastName ??= parts[parts.length - 1];
    }
  }
  const org = p.organizations.find((o) => o.isPrimary && o.domain) ?? p.organizations.find((o) => o.domain);
  const rawDomain = val(org?.domain) ?? val(v.domain) ?? val(v.website) ?? val(v.companyDomain);
  const domain = rawDomain?.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
  const linkedinUrl = val(v.linkedinUrl) ?? val(v.linkedin_url) ?? val(v.linkedin);
  return {
    ...(firstName ? { firstName } : {}),
    ...(lastName ? { lastName } : {}),
    ...(domain ? { domain } : {}),
    ...(linkedinUrl ? { linkedinUrl } : {}),
  };
}

/** Whether a provider can be asked about this person at all. */
const canLookUp = (i: PersonEnrichInput): boolean => !!((i.firstName && i.lastName && i.domain) || i.linkedinUrl);

export type EnrichmentTool = ToolDef & {
  jobs: Record<string, { queue: string; singleton: boolean; handler(ctx: ActionCtx, payload: unknown): Promise<unknown> }>;
};

export function createEnrichmentTool(o: EnrichmentOptions = {}): EnrichmentTool {
  const repo = o.repo ?? sqlRepo;
  const fetchFor = o.fetchFor ?? allowlistFetch;
  const providers = practiceProviders('enrichment', createProviders());

  /** The router's `email.verify@1`, resolved once on first use; null when no verifier is active or its account is empty. */
  function verifier(ctx: ActionCtx, run: RunState, verifiers: readonly string[]): Verify {
    type Check = (c: never, i: { email: string }) => Promise<{ status: EmailStatus; costMicros?: unknown }>;
    const most = verifiers.length > 0 ? checkPart(verifiers).maxMicros : CHECK_MAX_MICROS;
    let resolved: Promise<Check | null> | undefined;
    return async (email) => {
      if (run.empty.has(CHECKS)) return null;
      resolved ??= ctx.capability('email.verify@1').then(
        (f) => f as unknown as Check,
        () => null,
      );
      const f = await resolved;
      if (!f) return null;
      run.meter.reserve(most);
      let r: Awaited<ReturnType<Check>>;
      try {
        r = await f(undefined as never, { email });
      } catch (err) {
        if (isEmptyAccount(err)) run.empty.set(CHECKS, err);
        if (mayBeBilled(err)) run.meter.charge(most);
        throw err;
      }
      // What the check cost, or the most it can when it does not say.
      run.meter.charge(typeof r?.costMicros === 'number' ? r.costMicros : most);
      return Status.safeParse(r?.status).success ? { status: r.status } : null;
    };
  }

  const toHit = (source: string, r: z.infer<typeof EnrichResultShape>): Hit | null => {
    if (!r.email && !r.phone && !r.title) return null;
    const emailStatus: EmailStatus = r.catchAll ? 'unknown' : (r.emailStatus ?? (r.verified ? 'valid' : 'unknown'));
    return {
      source,
      ...(r.email ? { email: r.email } : {}),
      ...(r.title ? { title: r.title } : {}),
      ...(r.phone ? { phone: r.phone } : {}),
      confidence: r.confidence,
      emailStatus,
      ...(r.catchAll ? { catchAll: true } : {}),
    };
  };

  /** One alternative, called by the tool itself (the router only reaches the chosen provider). */
  function alternativeStep(ctx: ActionCtx, providerId: string, input: PersonEnrichInput, runId: string, run: RunState, answered: () => string | undefined): Step {
    const most = lookupMaxMicros(providerId);
    return {
      source: providerId,
      async run() {
        // Core asked it in place of the chosen provider: it is not paid twice for one person.
        if (answered() === providerId) throw new SkipStep('already_tried');
        if (run.empty.has(providerId)) throw new SkipStep(isEmptyAccount(run.empty.get(providerId)) ? PROVIDER_CREDIT : 'needs_key');
        const spec = specOf(providerId);
        const impl = providers[providerId];
        if (!spec || !impl) throw new SkipStep('unknown_provider');
        let key: string | null = null;
        for (const name of alternativeCredentials(providerId)) {
          key = await ctx.secrets.get(name);
          if (key) break;
        }
        if (!key) {
          run.empty.set(providerId, 'needs_key');
          throw new SkipStep('needs_key');
        }
        run.meter.reserve(most);
        const budget = await ctx.run<unknown, { ok: boolean; reason?: string }>('usage.check_budget', {
          kind: 'provider',
          runId,
          costMicros: most,
          toolId: 'enrichment',
          provider: providerId,
        });
        if (!budget.ok) throw new ZtrError('quota_exhausted', 'the provider spend limit is reached', { reason: budget.reason });
        // The router does not reach a key-only alternative, so the tool
        // holds the lookup's maximum through core (usage.reserve, its own committed connection) before
        // the call and settles it once afterwards (usage.settle). A refused hold stops before any call.
        const hold = await ctx.run<unknown, { ok: boolean; reservationId?: string; micros?: number; reason?: string; remainingMicros?: number }>(
          'usage.reserve',
          { kind: 'provider', micros: most, toolId: 'enrichment', provider: providerId, runId },
        );
        if (!hold.ok || !hold.reservationId) {
          throw new ZtrError('quota_exhausted', 'the provider spend limit is reached', {
            reason: hold.reason ?? 'per_day',
            remainingMicros: hold.remainingMicros ?? 0,
          });
        }
        const reservationId = hold.reservationId;
        const held = hold.micros ?? most;
        let costMicros = 0;
        let reported = false;
        const units: Record<string, number> = {};
        const pctx: ProviderCtx = {
          workspaceId: ctx.workspaceId,
          settings: null,
          secret: async () => key,
          fetch: fetchFor(egressOf(spec)),
          usage: async (u) => {
            reported = true;
            if (Number.isFinite(u.costMicros) && u.costMicros > 0) costMicros += u.costMicros;
            if (u.units !== undefined && Number.isFinite(u.units)) units[u.unit ?? 'units'] = (units[u.unit ?? 'units'] ?? 0) + u.units;
          },
          store: repo.store(ctx.tx),
        };
        let ok = false;
        let free = false;
        try {
          const enrich = impl.capabilities['person.enrich@1']!;
          const hit = toHit(providerId, EnrichResultShape.parse(await enrich(pctx, input)));
          ok = true;
          return hit;
        } catch (err) {
          free = addedNothing(err);
          if (isEmptyAccount(err)) run.empty.set(providerId, err);
          throw err;
        } finally {
          // Reported, else (nothing reported, or a failed call with no cost) the held amount: the
          // ledger may over-count a call, never under-count it. A refused call did no work: nothing.
          const settled = costMicros > 0 || (ok && reported) || free ? costMicros : held;
          run.meter.charge(settled);
          await ctx.run('usage.settle', { reservationId, costMicros: settled, units });
        }
      },
    };
  }

  async function enrichPerson(ctx: ActionCtx, personId: string, force: boolean, opts: EnrichOptions = {}): Promise<EnrichOutput> {
    return (await lookUp(ctx, personId, force, opts)).out;
  }

  /** One person; `checked`: a provider or an email checker has judged the address found. */
  async function lookUp(ctx: ActionCtx, personId: string, force: boolean, opts: EnrichOptions): Promise<{ out: EnrichOutput; checked: boolean }> {
    const run = opts.run ?? newRun();
    const spentBefore = run.meter.spentMicros;
    const person = PersonShape.parse(await ctx.run('people.get', { personId }));
    const base = { personId, contactPointId: null, stopped: null, costMicros: 0 } as const;
    const empty = { email: null, emailStatus: null, title: null, phone: null, source: null, verified: false };
    const hasValid = person.contactPoints.some((c) => c.kind === 'email' && c.verificationState === 'valid');
    if (hasValid && !force) return { out: { ...base, ...empty, skipped: 'has_verified_email', steps: [] }, checked: true };
    const input = lookupInput(person);
    if (!canLookUp(input)) {
      return { out: { ...base, ...empty, skipped: 'no_lookup_input', steps: [] }, checked: false };
    }

    const inst = await repo.install(ctx.tx);
    // The chosen provider's searches are kept by core, which does not know how long they last.
    await repo.dropOldSearches(ctx.tx);
    const primary = opts.providerId ?? inst.providerId ?? RECOMMENDED_PROVIDER;
    const key = lookupKey(input);
    const runId = opts.usageRunPrefix ? `${opts.usageRunPrefix}:${randomUUID()}` : randomUUID();
    const now = ctx.now();
    const steps: Step[] = [];

    if (inst.settings.cacheDays > 0 && !opts.providerId) {
      steps.push({
        source: 'cache',
        async run() {
          const row = await repo.cacheGet(ctx.tx, key);
          if (!row || now.getTime() - row.cachedAt.getTime() > inst.settings.cacheDays * 86_400_000) return null;
          if (!row.email && !row.phone && !row.title) return null;
          return {
            source: 'cache',
            ...(row.email ? { email: row.email } : {}),
            ...(row.title ? { title: row.title } : {}),
            ...(row.phone ? { phone: row.phone } : {}),
            confidence: row.confidence,
            emailStatus: row.emailStatus === 'none' ? 'unknown' : row.emailStatus,
            cached: true,
          };
        },
      });
    }

    const most = lookupMaxMicros(primary);
    if (inst.settings.siteExtraction && !opts.providerId) {
      const pageMost = pagePart(inst.scrapers).maxMicros;
      steps.push({
        source: 'site',
        async run() {
          if (!input.domain || !input.firstName || !input.lastName) throw new SkipStep('no_domain_or_name');
          // Only when a page.fetch@1 provider (the scraping tool) is active; otherwise skipped.
          const fetchPage = await ctx.capability('page.fetch@1').catch(() => null);
          if (!fetchPage) throw new SkipStep('scraping_inactive');
          // Pages that are paid for never take what the lookup needs: without room for both, the website is left out.
          if (pageMost > 0 && !run.meter.fits(SITE_PATHS.length * pageMost + most)) throw new SkipStep('run_limit');
          const paid: PageFetch = async (c, i) => {
            try {
              const page = await fetchPage(c, i);
              // A page names no cost: it counts at the most its reader takes.
              const reader = servedProvider(fetchPage)?.providerId;
              run.meter.charge(reader ? pagePart([reader]).maxMicros : pageMost);
              return page;
            } catch (err) {
              if (!addedNothing(err) && !isBudgetStop(err)) run.meter.charge(pageMost);
              throw err;
            }
          };
          const email = await extractFromSite(paid, input.domain, input.firstName, input.lastName);
          return email ? { source: 'site', email, confidence: 0.5, emailStatus: 'unknown' } : null;
        },
      });
    }

    let answered: string | undefined;
    const chosen: Step = {
      source: primary,
      // A missing key for the chosen provider is reported, never swapped for a paid alternative.
      fatal: ['needs_key'],
      maxMicros: most,
      async run() {
        if (run.empty.has(CHOSEN)) throw new SkipStep(PROVIDER_CREDIT);
        const enrich = await ctx.capability('person.enrich@1', opts.providerId ? { providerId: `${TOOL_ID}/${opts.providerId}` } : undefined);
        let r: z.infer<typeof EnrichResultShape>;
        try {
          r = EnrichResultShape.parse(await enrich(undefined as never, input));
        } catch (err) {
          if (isEmptyAccount(err)) run.empty.set(CHOSEN, err);
          // A call that may have been billed counts at its maximum.
          if (mayBeBilled(err)) run.meter.charge(most);
          throw err;
        }
        run.meter.charge(r.costMicros);
        // Core asks another connection when the chosen one is down or empty: the step carries its name.
        answered = servedProvider(enrich)?.providerId ?? primary;
        chosen.source = answered;
        return toHit(answered, r);
      },
    };
    steps.push(chosen);

    for (const alt of opts.providerId ? [] : inst.settings.alternatives) {
      if (alt !== primary) steps.push(alternativeStep(ctx, alt, input, runId, run, () => answered));
    }

    const result = await runWaterfall(steps, opts.verify === false ? null : verifier(ctx, run, inst.verifiers), { reserve: (m) => run.meter.reserve(m) });
    const best = result.best;
    const checked = best !== null && (best.emailStatus !== 'unknown' || best.catchAll === true || best.checked === true);

    // Field provenance for every new hit (cache hits were recorded when first found).
    const rows = result.hits
      .filter((h) => !h.cached)
      .flatMap((h) => [
        ...(h.email ? [{ field: 'email' as const, value: h.email, status: h.emailStatus }] : []),
        ...(h.title ? [{ field: 'title' as const, value: h.title, status: 'unknown' as const }] : []),
        ...(h.phone ? [{ field: 'phone' as const, value: h.phone, status: 'unknown' as const }] : []),
      ].map((f) => ({ personId, ...f, provider: h.source, confidence: h.confidence, at: now })));
    if (rows.length) await repo.addProvenance(ctx.tx, rows);

    if (best && !best.cached && (best.email || best.phone || best.title)) {
      await repo.cachePut(
        ctx.tx,
        key,
        personId,
        {
          email: best.email ?? null,
          title: best.title ?? null,
          phone: best.phone ?? null,
          emailStatus: best.email ? best.emailStatus : 'none',
          provider: best.source,
          confidence: best.confidence,
        },
        now,
      );
    }

    let contactPointId: string | null = null;
    if (best?.email && best.emailStatus !== 'invalid') {
      contactPointId = await addPoint(ctx, personId, 'email', best.email);
      // An address nobody has judged stays "unverified", so that a later check still finds it.
      if (contactPointId && checked) await repo.setEmailState(ctx.tx, contactPointId, best.emailStatus, now);
    }
    if (best?.phone) await addPoint(ctx, personId, 'phone', best.phone);

    const out: EnrichOutput = {
      personId,
      email: best?.email ?? null,
      emailStatus: best?.email ? best.emailStatus : null,
      title: best?.title ?? null,
      phone: best?.phone ?? null,
      source: best?.source ?? null,
      verified: result.verified,
      stopped: result.stopped,
      skipped: null,
      contactPointId,
      costMicros: run.meter.spentMicros - spentBefore,
      steps: result.steps,
    };
    await ctx.emit('enrichment.completed', {
      personId,
      source: out.source,
      emailStatus: out.emailStatus,
      verified: out.verified,
      stopped: out.stopped,
    });
    return { out, checked };
  }

  /** Adds a found email or phone to the person; a conflict (another person owns it) is skipped. */
  async function addPoint(ctx: ActionCtx, personId: string, kind: 'email' | 'phone', value: string): Promise<string | null> {
    try {
      const r = await ctx.run<unknown, { contactPointId: string }>('people.contact_points.add', { personId, kind, value });
      return r.contactPointId;
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if (code === 'conflict' || code === 'invalid_input') return null;
      throw err;
    }
  }

  /**
   * The most one person can take: the pages of the company website when their reader is paid, a lookup at whoever
   * answers for the chosen provider, one per alternative, and a check of every hit the waterfall can find
   * unverified (cache, site, each provider).
   */
  function perPerson(inst: InstallInfo, verify = true, only?: string): { parts: CostPart[]; lookups: number; pages: number; checks: number } {
    const lookups = only ? [only] : worstLookups(inst.providerId ?? RECOMMENDED_PROVIDER, inst.connected, inst.settings.alternatives);
    const own = only ? 0 : (inst.settings.cacheDays > 0 ? 1 : 0) + (inst.settings.siteExtraction ? 1 : 0);
    const checks = verify && inst.verifiers.length > 0 ? lookups.length + own : 0;
    const page = pagePart(inst.scrapers);
    const pages = !only && inst.settings.siteExtraction && page.maxMicros > 0 ? SITE_PATHS.length : 0;
    const times = (n: number, part: CostPart) => Array.from({ length: n }, () => part);
    return { parts: [...lookups.map(lookupPart), ...times(pages, page), ...times(checks, checkPart(inst.verifiers))], lookups: lookups.length, pages, checks };
  }

  const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const perPersonWords = (p: { lookups: number; pages: number; checks: number }) => {
    const words = [
      count(p.lookups, 'lookup'),
      ...(p.pages > 0 ? [`up to ${count(p.pages, 'page')} of the company website`] : []),
      ...(p.checks > 0 ? [`up to ${count(p.checks, 'email check')}`] : []),
    ];
    return words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0]!;
  };

  /**
   * The people of a page an earlier run finished. Somebody it had nothing to look up with stays done only
   * while that is so: a company or LinkedIn address added since, or an address typed in by hand, opens them again.
   */
  async function doneInPage(ctx: Pick<ActionCtx, 'run' | 'tx'>, page: ListRow[], verify: boolean): Promise<Map<string, DoneBefore>> {
    const done = await repo.doneAmong(ctx.tx, page.map((r) => r.id), verify);
    for (const row of page) {
      if (!done.get(row.id)?.neverAsked) continue;
      if (row.primaryEmail || canLookUp(lookupInput(PersonShape.parse(await ctx.run('people.get', { personId: row.id }))))) done.delete(row.id);
    }
    return done;
  }

  /** What a bulk run on `target` would do and the most it can cost (pages the target). */
  async function previewOf(ctx: Pick<ActionCtx, 'run' | 'tx'>, target: Target, verify: boolean, inPlace = false): Promise<PreviewOutput> {
    const c = { selected: 0, needAddress: 0, verifyOnly: 0, alreadyDone: 0 };
    for await (const page of targetPages(ctx, target)) {
      const done = await doneInPage(ctx, page, verify);
      for (const row of page) {
        c.selected += 1;
        const plan = inPlace ? (row.primaryEmail && row.verificationState === 'valid' ? 'done' : 'address') : planOf(row, done, verify);
        if (plan === 'done') c.alreadyDone += 1;
        else if (plan === 'address') c.needAddress += 1;
        else c.verifyOnly += 1;
      }
    }
    const inst = await repo.install(ctx.tx);
    const primary = inst.providerId ?? RECOMMENDED_PROVIDER;
    const { parts: address } = perPerson(inst, verify);
    const check = checkPart(inst.verifiers);
    const needVerification = verify ? c.needAddress + c.verifyOnly : 0;
    const cost = addCost(sumCost(address, c.needAddress), sumCost([check], verify ? c.verifyOnly : 0));
    const { maxMicros } = cost;
    const providers = [primary, ...inst.settings.alternatives.filter((a) => a !== primary)];
    // `exact` needs every provider to be in BILLS_ON_SUCCESS_ONLY; Icypeas and MillionVerifier are not.
    const exact = maxMicros === 0 || (needVerification === 0 && providers.every((p) => BILLS_ON_SUCCESS_ONLY.has(p)));
    const parts = [
      c.needAddress ? `${c.needAddress} to look up at up to ${usd(sumCost(address).maxMicros)} each` : '',
      c.verifyOnly && verify ? `${c.verifyOnly} to check at up to ${usd(check.maxMicros)} each` : '',
    ].filter(Boolean);
    return {
      selected: c.selected,
      needAddress: c.needAddress,
      needVerification,
      alreadyDone: c.alreadyDone,
      maxMicros,
      moneyMicros: cost.moneyMicros ?? maxMicros,
      exact,
      basis: parts.length ? parts.join(', ') + paidWith(cost) : 'nothing to look up or check',
    };
  }

  /** One person of a bulk run: the outcome to record (null: not done) and whether it hit the limit. */
  async function processPerson(
    ctx: ActionCtx,
    row: ListRow,
    plan: Exclude<Plan, 'done'>,
    verify: boolean,
    run: RunState,
    usageRunPrefix?: string,
  ): Promise<{ outcome: BulkOutcome | null; budget: boolean }> {
    if (plan === 'verify') {
      const person = PersonShape.parse(await ctx.run('people.get', { personId: row.id }));
      const cp =
        person.contactPoints.find((p) => p.kind === 'email' && p.value === row.primaryEmail && p.verificationState === 'unverified') ??
        person.contactPoints.find((p) => p.kind === 'email' && p.verificationState === 'unverified');
      if (!cp) return { outcome: { personId: row.id, address: 'had', verification: 'skipped', skipped: false }, budget: false };
      let status: EmailStatus | null;
      try {
        status = (await verifier(ctx, run, (await repo.install(ctx.tx)).verifiers)(cp.value))?.status ?? null;
      } catch (err) {
        // An empty checker account leaves the address unchecked: a later run checks it.
        if (isEmptyAccount(err)) return { outcome: { personId: row.id, address: 'had', verification: 'skipped', skipped: false }, budget: false };
        if (isBudgetStop(err)) return { outcome: null, budget: true };
        throw err;
      }
      if (status) await repo.setEmailState(ctx.tx, cp.id, status, ctx.now());
      return { outcome: { personId: row.id, address: 'had', verification: status ?? 'skipped', skipped: false }, budget: false };
    }
    const { out: r, checked } = await lookUp(ctx, row.id, false, { verify, run, ...(usageRunPrefix ? { usageRunPrefix } : {}) });
    const budget = r.stopped === 'budget';
    // Nobody was asked: `skipped` tells this apart from a lookup that found nothing (`doneOf`).
    if (r.skipped === 'no_lookup_input') return { outcome: { personId: row.id, address: 'not_found', verification: 'skipped', skipped: true }, budget };
    if (r.skipped === 'has_verified_email') return { outcome: { personId: row.id, address: 'had', verification: 'valid', skipped: true }, budget };
    if (budget && !r.email) return { outcome: null, budget };
    if (!r.email) {
      // A provider error is not "not found": the person stays open for a re-run.
      const failed = r.steps.some((s) => s.outcome === 'error' || s.code === PROVIDER_CREDIT);
      return { outcome: { personId: row.id, address: failed ? 'failed' : 'not_found', verification: 'skipped', skipped: false }, budget };
    }
    return {
      outcome: { personId: row.id, address: 'found', verification: checked && r.emailStatus ? r.emailStatus : 'skipped', skipped: false },
      budget,
    };
  }

  /** An outcome for a person who needed nothing (counted as skipped). */
  function doneOutcome(row: ListRow, earlier?: Pick<BulkOutcome, 'address' | 'verification'>): BulkOutcome {
    // Done by an earlier run: carry its result (an address found then is one this person has now).
    if (earlier) {
      return { personId: row.id, address: earlier.address === 'found' ? 'had' : earlier.address, verification: earlier.verification, skipped: true };
    }
    const state = row.primaryEmail ? row.verificationState : null;
    const verification = state && Status.safeParse(state).success ? (state as EmailStatus) : 'skipped';
    return { personId: row.id, address: row.primaryEmail ? 'had' : 'not_found', verification, skipped: true };
  }

  /**
   * The bulk job: pages the target, works person by person and records each one
   * in its own committed transaction with what the run has spent, so a stop (limit, outage,
   * restart) keeps the results and a retry or a re-run skips those already done. It stops before
   * a call that could take spending past the run's limit: min(the user's maximum, the approved
   * maximum), and the router's workspace budget stops it the same way.
   */
  async function runBulkJob(jctx: ActionCtx & { transaction?<T>(fn: (c: ActionCtx) => Promise<T>): Promise<T> }, payload: unknown) {
    const runId = (payload as { runId?: unknown } | null)?.runId;
    if (typeof runId !== 'string') return { ran: false };
    // The grant core wrote when a person started this run: its id tags this run's spend.
    const grantId = (payload as { ztrJobGrant?: { id?: unknown } } | null)?.ztrJobGrant?.id;
    const usageRunPrefix = typeof grantId === 'string' ? grantId : undefined;
    const inTx = <T>(fn: (c: ActionCtx) => Promise<T>): Promise<T> => (jctx.transaction ? jctx.transaction(fn) : fn(jctx));
    const run = await inTx((c) => repo.getRun(c.tx, runId));
    if (!run || (run.state !== 'queued' && run.state !== 'running')) return { ran: false };
    const target = Target.parse(run.target);
    await inTx((c) => repo.updateRun(c.tx, runId, { state: 'running' }));

    const rows: ListRow[] = [];
    try {
      for await (const page of targetPages(jctx, target)) rows.push(...page);
    } catch (err) {
      await inTx((c) => repo.updateRun(c.tx, runId, { state: 'failed' }));
      throw err;
    }
    await inTx((c) => repo.updateRun(c.tx, runId, { selected: rows.length }));

    // A retried job (core restarted) skips the people this run already recorded.
    const handled = new Set<string>();
    for (let after: string | null = null; ; ) {
      const page: (BulkOutcome & { id: string })[] = await inTx((c) => repo.outcomes(c.tx, runId, after, OUTCOMES_PAGE));
      for (const o of page) handled.add(o.personId);
      if (page.length < OUTCOMES_PAGE) break;
      after = page[page.length - 1]!.id;
    }

    const state = newRun(run.maxMicros, run.spentMicros);
    const { meter } = state;
    const inst = await inTx((c) => repo.install(c.tx));
    const end = async (outcome: 'failed') => {
      await inTx((c) => repo.updateRun(c.tx, runId, { state: outcome, spentMicros: meter.spentMicros }));
      const counts = await inTx((c) => repo.counts(c.tx, runId));
      await inTx((c) => c.emit('run.finished', { toolId: 'enrichment', runId, kind: 'enrichment', found: counts.found, state: outcome }));
      return { ran: true };
    };
    let stopped = false;
    /** An address could not be checked because the checker's account is empty. */
    let unchecked = false;
    outer: for (let i = 0; i < rows.length; i += PAGE) {
      const chunk = rows.slice(i, i + PAGE).filter((r) => !handled.has(r.id));
      if (chunk.length === 0) continue;
      const done = await inTx((c) => doneInPage(c, chunk, run.verify));
      for (const row of chunk) {
        const plan = planOf(row, done, run.verify);
        if (plan === 'done') {
          await inTx((c) => repo.addOutcome(c.tx, runId, doneOutcome(row, done.get(row.id))));
          continue;
        }
        let res: { outcome: BulkOutcome | null; budget: boolean };
        try {
          res = await inTx(async (c) => {
            const r = await processPerson(c, row, plan, run.verify, state, usageRunPrefix);
            if (r.outcome) await repo.addOutcome(c.tx, runId, r.outcome);
            await repo.updateRun(c.tx, runId, { spentMicros: meter.spentMicros });
            return r;
          });
        } catch (err) {
          const code = (err as { code?: unknown } | null)?.code;
          if (code === 'needs_key') return end('failed');
          // This person could not be looked up or checked (provider error): recorded, run goes on.
          await inTx(async (c) => {
            await repo.addOutcome(c.tx, runId, { personId: row.id, address: 'failed', verification: 'skipped', skipped: false });
            await repo.updateRun(c.tx, runId, { spentMicros: meter.spentMicros });
          });
          continue;
        }
        if (res.budget) {
          stopped = true;
          break outer;
        }
        if (plan === 'verify' && state.empty.has(CHECKS)) unchecked = true;
        // Every account is empty: the rest stays open for a run after credits were added.
        if (nobodyLeft(state, inst)) return end('failed');
      }
    }
    if (unchecked && !stopped) return end('failed');
    await inTx((c) => repo.updateRun(c.tx, runId, { state: 'succeeded', stoppedAtBudget: stopped, spentMicros: meter.spentMicros }));
    const counts = await inTx((c) => repo.counts(c.tx, runId));
    await inTx(async (c) => {
      await c.emit('enrichment.bulk_completed', { jobId: runId, selected: rows.length, ...counts, spentMicros: meter.spentMicros, stoppedAtBudget: stopped });
      // The run-level event notifications read (core `runs/events.ts` RUN_FINISHED).
      await c.emit('run.finished', { toolId: 'enrichment', runId, kind: 'enrichment', found: counts.found, state: stopped ? 'stopped_at_budget' : 'succeeded' });
    });
    return { ran: true };
  }

  const enrich = defineAction({
    id: 'enrichment.enrich',
    version: 1,
    title: 'Enrich person',
    description:
      'Finds a work email (and title, phone) for one person: cache, the company site, the chosen provider, then the alternatives enabled in settings. Stops at the first verified email; catch-all results stay unknown. Each paid lookup is budget-checked, and costMicros says what it cost. providerId asks that connected provider only.',
    input: EnrichInput,
    output: EnrichOutput,
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: false,
    /** For the approval ticket: everything the waterfall can take for one person. */
    async estimateCost(ctx, input) {
      const p = perPerson(await repo.install(ctx.tx), true, input.providerId);
      const cost = sumCost(p.parts);
      return { ...cost, currency: 'USD', basis: perPersonWords(p) + paidWith(cost) };
    },
    async handler(ctx, input) {
      return enrichPerson(ctx, input.personId, input.force, { run: newRun(ctx.approvedMaxMicros), ...(input.providerId ? { providerId: input.providerId } : {}) });
    },
  });

  const enrichBulk = defineAction({
    id: 'enrichment.enrich_bulk',
    version: 2,
    title: 'Find and verify emails',
    description:
      'Finds and verifies work emails for a target (exactly one of personIds (1-500), listId, sourceRun or a people.list filter) as a background job, within maxMicros: it stops before a call that could pass min(maxMicros, the approved maximum, the workspace budget). Returns { jobId }; read progress with enrichment.bulk_status. People already done are skipped, so a re-run picks up where a stopped run ended. Version 1 input ({ personIds, force }) still runs in place and returns its counts.',
    input: EnrichBulkInput,
    output: z.union([BulkRunOutput, BulkOutput]),
    effects: ['write', 'spend'],
    permissions: ['people:write'],
    idempotent: false,
    /**
     * For the approval ticket. Version 2: the preview's maximum, lowered to the run's `maxMicros`
     * (the job never passes it). Version 1: every selected person, times the most one person can take.
     * `moneyMicros` is the part paid with money; lookups and checks paid with credits are not in it.
     */
    async estimateCost(ctx, input) {
      if ('target' in input) {
        const p = await previewOf(ctx, input.target, input.verify);
        const cost = atMost(p, input.maxMicros);
        return {
          ...cost,
          currency: 'USD',
          basis: `${p.selected} selected: ${p.basis}` + (cost.maxMicros < p.maxMicros ? `, stopped at your ${usd(cost.maxMicros)} limit` : ''),
        };
      }
      const people = new Set(input.personIds).size;
      const p = perPerson(await repo.install(ctx.tx));
      const cost = sumCost(p.parts, people);
      return {
        ...cost,
        currency: 'USD',
        basis: `up to ${count(people, 'person', 'people')}, each with ${perPersonWords(p)}, at up to ${usd(sumCost(p.parts).maxMicros)} each${paidWith(cost)}`,
      };
    },
    async handler(ctx, input) {
      if ('target' in input) {
        // The run's limit: the user's maximum, never above what a person approved.
        const limit = Math.min(input.maxMicros, ctx.approvedMaxMicros ?? Number.POSITIVE_INFINITY);
        const jobId = await repo.createRun(ctx.tx, { target: input.target, verify: input.verify, maxMicros: limit });
        await ctx.enqueue(BULK_QUEUE, { runId: jobId, workspaceId: ctx.workspaceId }, { singletonKey: `${BULK_QUEUE}:${jobId}` });
        return { jobId };
      }
      const run = newRun(ctx.approvedMaxMicros);
      const inst = await repo.install(ctx.tx);
      const ids = [...new Set(input.personIds)];
      const c = { processed: 0, found: 0, verified: 0, skipped: 0, failed: 0 };
      let stopped: 'budget' | null = null;
      let left = 0;
      for (const [i, id] of ids.entries()) {
        let r: EnrichOutput;
        try {
          r = await enrichPerson(ctx, id, input.force, { run });
        } catch (err) {
          const code = (err as { code?: unknown }).code;
          if (code === 'needs_key') throw err;
          if (isBudgetStop(err)) {
            stopped = 'budget';
            left = ids.length - i;
            break;
          }
          c.failed += 1;
          continue;
        }
        c.processed += 1;
        if (r.skipped) c.skipped += 1;
        if (r.email) c.found += 1;
        if (r.verified) c.verified += 1;
        // Nobody after this one is looked up, and this one was not either when it has no address.
        const open = ids.length - i - (r.email ? 1 : 0);
        if (r.stopped) {
          stopped = r.stopped;
          left = open;
          break;
        }
        if (nobodyLeft(run, inst)) {
          // Every account is empty. With nothing to keep, say so; else the people left count as failed.
          if (c.found === 0) throw run.empty.get(CHOSEN);
          if (!r.email) c.processed -= 1;
          c.failed += ids.length - c.processed - c.failed;
          left = open;
          break;
        }
      }
      await ctx.emit('enrichment.bulk_completed', { total: ids.length, ...c, stopped });
      // A synchronous bulk call is a run of its own (no stored run to read back).
      await ctx.emit('run.finished', {
        toolId: 'enrichment',
        runId: `sync:${randomUUID()}`,
        kind: 'enrichment',
        found: c.found,
        state: stopped === 'budget' ? 'stopped_at_budget' : 'succeeded',
      });
      return { total: ids.length, ...c, stopped, left, costMicros: run.meter.spentMicros };
    },
  });

  const bulkPreview = defineAction({
    id: 'enrichment.bulk_preview',
    version: 2,
    title: 'Preview find and verify',
    description:
      'For a target (exactly one of personIds (1-500), listId, sourceRun or a people.list filter): how many are selected, need an address, need a check or are already done, and the most a run can cost (maxMicros, USD micros). exact is false while any provider can bill on a miss or per check: show it as "at most".',
    input: PreviewInput,
    output: PreviewOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      return previewOf(ctx, input.target, input.verify, input.inPlace);
    },
  });

  const bulkStatus = defineAction({
    id: 'enrichment.bulk_status',
    version: 1,
    title: 'Find and verify progress',
    description:
      'Progress and result of a find-and-verify run (jobId from enrichment.enrich_bulk): counts, what it spent, whether it stopped at the spending limit, and each person\'s outcome (500 per page, nextCursor for more).',
    input: BulkStatusInput,
    output: BulkStatusOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const run = await repo.getRun(ctx.tx, input.jobId);
      if (!run) throw new ZtrError('not_found', `run "${input.jobId}" not found`);
      const counts = await repo.counts(ctx.tx, run.id);
      const page = await repo.outcomes(ctx.tx, run.id, input.cursor ?? null, OUTCOMES_PAGE + 1);
      const shown = page.slice(0, OUTCOMES_PAGE);
      return {
        state: run.state,
        selected: run.selected,
        ...counts,
        spentMicros: run.spentMicros,
        maxMicros: run.maxMicros,
        stoppedAtBudget: run.stoppedAtBudget,
        outcomes: shown.map(({ personId, address, verification }) => ({ personId, address, verification })),
        nextCursor: page.length > OUTCOMES_PAGE ? shown[shown.length - 1]!.id : null,
      };
    },
  });

  const provenanceList = defineAction({
    id: 'enrichment.provenance.list',
    version: 1,
    title: 'Field provenance',
    description: 'Which provider found which field (email, title, phone) for a person, with its status and time, newest first.',
    input: ProvenanceInput,
    output: ProvenanceOutput,
    effects: ['read'],
    permissions: ['people:read'],
    idempotent: true,
    async handler(ctx, input) {
      const rows = await repo.provenance(ctx.tx, input.personId, input.limit);
      return { rows: rows.map(({ personId: _p, ...r }) => r) };
    },
  });

  const settingsUpdate = defineAction({
    id: 'enrichment.settings.update',
    version: 1,
    title: 'Enrichment settings',
    description:
      'Saves the waterfall settings (siteExtraction, cacheDays, enabled alternatives) through tools.configure on the current provider. Each alternative needs a key: the vendor key vendor.<vendor> (shared with that vendor in every tool), or one of its own saved as enrichment.<providerId>.',
    input: SettingsInput,
    output: SettingsOutput,
    effects: ['admin'],
    permissions: ['modules:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const inst = await repo.install(ctx.tx);
      if (!inst.providerId) throw new ZtrError('invalid_input', 'choose a provider with tools.configure first');
      const settings = {
        siteExtraction: input.siteExtraction ?? inst.settings.siteExtraction,
        cacheDays: input.cacheDays ?? inst.settings.cacheDays,
        alternatives: input.alternatives ? [...new Set(input.alternatives)] : inst.settings.alternatives,
      };
      const view = await ctx.run<unknown, { state: string }>('tools.configure', {
        id: TOOL_ID,
        providerId: inst.providerId,
        settings,
      });
      return { ...settings, state: view.state };
    },
  });

  /** Background jobs (core `tools/background.ts` runs them as this tool, per workspace). */
  const jobs = {
    [BULK_QUEUE]: { queue: BULK_QUEUE, singleton: false, handler: runBulkJob },
  };

  return Object.assign(
    defineTool({
      actions: [enrich, enrichBulk, bulkPreview, bulkStatus, provenanceList, settingsUpdate],
      providers,
      async exportPerson(ctx, personId) {
        return { provenance: (await repo.provenance(ctx.tx, personId, 500)).map(({ id: _id, ...r }) => r) };
      },
      // Returns the deleted row count; the loader records it in the erasure receipt.
      async purgePerson(ctx, personId) {
        return (await repo.purgePerson(ctx.tx, personId)) as unknown as void;
      },
    }),
    { jobs },
  );
}

export default createEnrichmentTool();
