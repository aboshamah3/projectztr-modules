// Hunter (mode `api`, key, egress api.hunter.io) through @ztr/piece-host and the allowlisted
// Activepieces piece action `verify-email`. The piece is imported statically so the bundle
// carries it; the host's allowlist still gates which action runs.
import { hunter } from '@activepieces/piece-hunter';
import { runPieceAction, type LoadedPiece } from '@ztr/piece-host';
import type { KeyValue, ProviderCtx, ProviderImpl, ZtrError } from '@ztr/sdk';
import { costOf, fail, httpError, missingKey, noCredit, tooMany, type VerifyResult, type VerifyStatus } from './common.js';
import { checkMaxMicros } from './prices.js';

export const HUNTER_BASE = 'https://api.hunter.io';
/** Half a Hunter credit. */
export const HUNTER_COST_MICROS = checkMaxMicros(['hunter']);
/** Hunter charges only for these answers. */
const CHARGED = new Set(['valid', 'invalid', 'accept_all']);
/**
 * How long a call waits for an answer. The piece itself waits up to 60 seconds; the caller's database
 * transaction is open meanwhile and is ended after 60 idle seconds, so this stays well below.
 */
export const hunterWait = { totalMs: 45_000 };

const PIECE: LoadedPiece = { pkg: '@activepieces/piece-hunter', piece: hunter as unknown as LoadedPiece['piece'] };

function memoryStore(): KeyValue {
  const m = new Map<string, unknown>();
  return {
    get: async (k) => m.get(k),
    set: async (k, v) => void m.set(k, v),
    delete: async (k) => void m.delete(k),
  };
}

/** Hunter `data.status` → our status. `accept_all` is a catch-all domain: unknown, never valid. */
export function mapHunter(data: { status?: unknown; result?: unknown }): { status: VerifyStatus; reason?: string } {
  switch (String(data.status ?? '').toLowerCase()) {
    case 'valid':
      return { status: 'valid' };
    case 'invalid':
      return { status: 'invalid', reason: 'invalid' };
    case 'accept_all':
      return { status: 'unknown', reason: 'accept_all' };
    case 'disposable':
      return { status: 'risky', reason: 'disposable' };
    case 'webmail':
      return String(data.result ?? '') === 'deliverable' ? { status: 'valid' } : { status: 'unknown', reason: 'webmail' };
    default:
      return { status: 'unknown', reason: 'unknown' };
  }
}

function statusOf(err: unknown): number | null {
  const e = err as { response?: { status?: unknown }; status?: unknown; message?: unknown };
  const s = e?.response?.status ?? e?.status;
  if (typeof s === 'number') return s;
  const m = typeof e?.message === 'string' ? /\b(4\d\d|5\d\d)\b/.exec(e.message) : null;
  return m ? Number(m[1]) : null;
}

/** Hunter's own use of the statuses: 403 is too many calls, 429 is a used-up plan. */
const refusal = (status: number): ZtrError =>
  status === 403 ? tooMany('Hunter') : status === 429 ? noCredit('Hunter', 'wait for the next month or choose a larger plan at Hunter') : httpError('Hunter', status);

/** The piece's answer, or `unavailable` when it takes too long (Hunter does not charge a repeated check again). */
async function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_r, reject) => {
    timer = setTimeout(() => reject(fail('unavailable', 'Hunter is still checking this address: try again in a few minutes', { pending: true })), hunterWait.totalMs);
  });
  // The piece goes on for a while after that: what it ends with is not needed.
  work.catch(() => {});
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyHunter(ctx: ProviderCtx, email: string, runId = 'verify'): Promise<VerifyResult> {
  const k = await ctx.secret();
  if (!k) throw missingKey('hunter');
  let out: unknown;
  try {
    out = await inTime(
      runPieceAction(PIECE, 'verify-email', { type: 'SECRET_TEXT', secret_text: k }, { email }, {
        store: memoryStore(),
        tenantId: ctx.workspaceId,
        runId,
        publicUrl: '',
      }),
    );
  } catch (err) {
    const e = err as { code?: string; details?: { pending?: unknown } | null };
    if (e.code === 'blocked_by_policy' || e.code === 'invalid_input' || e.details?.pending === true) throw err;
    const status = statusOf(err);
    // 451: this person asked Hunter not to be looked at. 222: the mail server gave no usable answer.
    if (status === 451 || status === 222) {
      await ctx.usage({ costMicros: 0, units: 0, unit: 'verification' });
      return { status: 'unknown', reason: status === 451 ? 'not_shared' : 'no_answer', ...costOf(0) };
    }
    // The piece's error may echo request headers (the key); only the status is kept.
    throw status ? refusal(status) : fail('unavailable', 'Hunter could not be reached: try again in a few minutes');
  }
  const o = (out ?? {}) as { data?: Record<string, unknown> } & Record<string, unknown>;
  const data = (o.data && typeof o.data === 'object' ? o.data : o) as { status?: unknown; result?: unknown };
  const costMicros = CHARGED.has(String(data.status ?? '').toLowerCase()) ? HUNTER_COST_MICROS : 0;
  await ctx.usage({ costMicros, units: costMicros > 0 ? 1 : 0, unit: 'verification' });
  return { ...mapHunter(data), ...costOf(costMicros) };
}

export function hunterProvider(): ProviderImpl {
  return {
    async check(ctx) {
      const k = await ctx.secret();
      if (!k) return { ok: false, message: 'the Hunter API key is not set' };
      let res: Response;
      try {
        res = await ctx.fetch(`${HUNTER_BASE}/v2/account`, { headers: { 'X-API-KEY': k, accept: 'application/json' } });
      } catch {
        return { ok: false, message: 'Hunter could not be reached: try again in a few minutes' };
      }
      return res.ok ? { ok: true } : { ok: false, message: refusal(res.status).message };
    },
    capabilities: {
      'email.verify@1': (ctx, i) => verifyHunter(ctx, i.email),
    },
  };
}
