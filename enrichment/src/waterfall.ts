// The enrichment waterfall: steps run in order (cache → built-in site extraction → the chosen
// provider → alternatives the user enabled) and the run stops at the first verified email.
// An unverified address is checked with `email.verify@1` when it is available. A catch-all
// result is recorded `unknown`, never `valid`. A budget stop (`quota_exhausted`, or core's
// `budget_exceeded`) halts the run and keeps the hits found so far. An empty account at a vendor has the
// first code too but is no limit of this workspace: that step failed, and the next one runs.
import { PROVIDER_CREDIT, type EmailStatus } from './common.js';

export interface Hit {
  source: string;
  email?: string;
  title?: string;
  phone?: string;
  confidence: number;
  emailStatus: EmailStatus;
  catchAll?: boolean;
  /** Served from the cache: no new provenance and no cache write. */
  cached?: boolean;
  /** An email checker answered for this address (whatever it said). */
  checked?: boolean;
}

export type StepOutcome = 'hit' | 'unverified' | 'miss' | 'skipped' | 'error' | 'budget';

export interface StepRecord {
  source: string;
  outcome: StepOutcome;
  status?: EmailStatus;
  /** Error code or skip reason. */
  code?: string;
  /** What went wrong and what to do, in plain words. */
  message?: string;
}

/** Thrown by a step that does not apply (no key, tool not active, missing input). */
export class SkipStep extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export interface Step {
  /** Read after `run`, which may name the provider that really answered. */
  source: string;
  run(): Promise<Hit | null>;
  /** Error codes that abort the whole run instead of moving to the next step. */
  fatal?: readonly string[];
  /** The most one call of this step can cost (a paid lookup); free steps leave it out. */
  maxMicros?: number;
}

export interface WaterfallOptions {
  /**
   * Called before a paid step with its `maxMicros`; throws `quota_exhausted` when the call could
   * take spending past the run's limit, which stops the waterfall before the call (a budget stop).
   */
  reserve?(micros: number): void;
}

export type Verify = (email: string) => Promise<{ status: EmailStatus } | null>;

export interface WaterfallResult {
  best: Hit | null;
  verified: boolean;
  stopped: 'budget' | null;
  steps: StepRecord[];
  hits: Hit[];
}

const codeOf = (err: unknown): string => String((err as { code?: unknown } | null)?.code ?? 'error');

/** The vendor's account is empty (not a spend limit of this workspace). */
export const isEmptyAccount = (err: unknown): boolean =>
  codeOf(err) === 'quota_exhausted' && (err as { details?: { reason?: unknown } | null }).details?.reason === PROVIDER_CREDIT;

/** A limit of this run or of this workspace refused the call before it was made. */
export const isBudgetStop = (err: unknown): boolean => codeOf(err) === 'budget_exceeded' || (codeOf(err) === 'quota_exhausted' && !isEmptyAccount(err));

/**
 * A failed step. Its message is a fixed sentence of a provider or of core: an error without a code is not ours
 * to show, and one of the website step may hold text of that website.
 */
function failure(source: string, err: unknown): StepRecord {
  const ours = source !== 'site' && typeof (err as { code?: unknown } | null)?.code === 'string';
  const message = ours ? String((err as { message?: unknown }).message ?? '').slice(0, 300) : '';
  return { source, outcome: 'error', code: isEmptyAccount(err) ? PROVIDER_CREDIT : codeOf(err), ...(message ? { message } : {}) };
}

/** Catch-all is `unknown`; nothing else can lift it to `valid`. */
function normalise(h: Hit): Hit {
  return h.catchAll && h.emailStatus === 'valid' ? { ...h, emailStatus: 'unknown' } : h;
}

export async function runWaterfall(steps: Step[], verify: Verify | null, opts: WaterfallOptions = {}): Promise<WaterfallResult> {
  const records: StepRecord[] = [];
  const hits: Hit[] = [];
  let stopped: WaterfallResult['stopped'] = null;

  for (const step of steps) {
    let hit: Hit | null;
    try {
      if (step.maxMicros !== undefined && opts.reserve) opts.reserve(step.maxMicros);
      hit = await step.run();
    } catch (err) {
      if (err instanceof SkipStep) {
        records.push({ source: step.source, outcome: 'skipped', code: err.reason });
        continue;
      }
      const code = codeOf(err);
      if (isBudgetStop(err)) {
        records.push({ source: step.source, outcome: 'budget', code });
        stopped = 'budget';
        break;
      }
      if (step.fatal?.includes(code)) throw err;
      records.push(failure(step.source, err));
      continue;
    }
    if (!hit || (!hit.email && !hit.phone && !hit.title)) {
      records.push({ source: step.source, outcome: 'miss' });
      continue;
    }
    hit = normalise(hit);

    let unchecked: StepRecord | undefined;
    // Verify an address the provider did not verify (never a catch-all: it cannot become valid).
    if (hit.email && hit.emailStatus !== 'valid' && hit.emailStatus !== 'invalid' && !hit.catchAll && verify) {
      try {
        const v = await verify(hit.email);
        if (v) hit = { ...hit, emailStatus: v.status, checked: true };
      } catch (err) {
        if (isBudgetStop(err)) {
          hits.push(hit);
          records.push({ source: step.source, outcome: 'unverified', status: hit.emailStatus });
          records.push({ source: 'verify', outcome: 'budget', code: codeOf(err) });
          stopped = 'budget';
          break;
        }
        unchecked = failure('verify', err);
      }
    }

    hits.push(hit);
    const verified = Boolean(hit.email) && hit.emailStatus === 'valid';
    records.push({ source: step.source, outcome: verified ? 'hit' : 'unverified', status: hit.emailStatus });
    if (unchecked) records.push(unchecked);
    if (verified) break;
  }

  return { ...pickBest(hits), stopped, steps: records, hits };
}

/** The verified hit, else the most confident non-invalid one; title and phone filled from any hit. */
function pickBest(hits: Hit[]): { best: Hit | null; verified: boolean } {
  const withEmail = hits.filter((h) => h.email && h.emailStatus !== 'invalid');
  const verified = withEmail.find((h) => h.emailStatus === 'valid');
  const base = verified ?? [...withEmail].sort((a, b) => b.confidence - a.confidence)[0] ?? hits.find((h) => h.phone || h.title) ?? null;
  if (!base) return { best: null, verified: false };
  const title = base.title ?? hits.find((h) => h.title)?.title;
  const phone = base.phone ?? hits.find((h) => h.phone)?.phone;
  const best: Hit = { ...base, ...(title ? { title } : {}), ...(phone ? { phone } : {}) };
  if (best.email && base.emailStatus === 'invalid') delete best.email;
  return { best, verified: Boolean(verified) };
}
