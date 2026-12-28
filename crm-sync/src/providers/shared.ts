// Helpers every crm-sync provider shares: the `check` wrapper and the push loop (one request per
// change; a record the CRM refuses or no longer has is reported as rejected, anything else that
// fails the whole push, such as a bad key, rate limiting or an outage, is thrown).
import { ZtrError, type CrmChange, type CrmSync, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { isoAt, statusOf, type CrmContacts } from '../common.js';

export async function checkWith(ctx: ProviderCtx, label: string, probe: () => Promise<unknown>): Promise<{ ok: boolean; message?: string }> {
  if (!(await ctx.secret())) return { ok: false, message: `the ${label} API key is not set` };
  try {
    await probe();
    return { ok: true };
  } catch (err) {
    if (err instanceof ZtrError) return { ok: false, message: err.message };
    throw err;
  }
}

/** Why the CRM refused one contact, in words that say what to do; other errors keep their own. */
export function refusal(err: unknown, label: string): string {
  const status = statusOf(err);
  if (status === 404 || status === 410) return `${label} no longer has this contact`;
  if (status !== undefined) return `${label} did not accept the details of this contact (HTTP ${status}): check the address and give the phone number with its country code`;
  return (err as Error).message;
}

/** Creates one contact; a refusal of its details comes back in our words. */
export async function creating<T>(label: string, make: () => Promise<T>): Promise<T> {
  try {
    return await make();
  } catch (err) {
    const status = statusOf(err);
    if (status === undefined || !(err instanceof ZtrError) || (err.code !== 'invalid_input' && err.code !== 'not_found')) throw err;
    throw new ZtrError('invalid_input', status === 409 ? `${label} already has a contact with these details (HTTP 409): pull first` : refusal(err, label), { status });
  }
}

export async function pushEach(
  ctx: ProviderCtx,
  label: string,
  changes: CrmChange[],
  send: (c: CrmChange) => Promise<void>,
): ReturnType<CrmSync['push']> {
  let applied = 0;
  const rejected: { externalId: string; reason: string }[] = [];
  for (const c of changes) {
    if (c.entity !== 'person') {
      rejected.push({ externalId: c.externalId, reason: `${c.entity} records are not synced yet` });
      continue;
    }
    if (c.op === 'delete') {
      // Deletion is never pushed: removing a CRM record is left to a human in the CRM.
      rejected.push({ externalId: c.externalId, reason: 'deletes are not pushed' });
      continue;
    }
    try {
      await send(c);
      await ctx.usage({ costMicros: 0, units: 1, unit: 'record' });
      applied++;
    } catch (err) {
      const code = err instanceof ZtrError ? err.code : '';
      if (code === 'invalid_input' || code === 'not_found') rejected.push({ externalId: c.externalId, reason: refusal(err, label) });
      else throw err;
    }
  }
  return { applied, rejected };
}

/** One page of a CRM's list: contacts with their id and time of change; `full`: there are more. */
export interface ChangePage<T> {
  rows: T[];
  full: boolean;
}

/** What to ask for: every contact changed at or after `fromMs`, by time; or those of one millisecond, by id, after `afterId`. */
export type ChangeQuery = { fromMs: number } | { atMs: number; afterId: string | null };

/**
 * The contacts that changed after the cursor, one page. A page may end in the middle of contacts that changed
 * at the same moment (an import, a bulk edit), so the time alone does not say where to go on: they are left for
 * the next page, and a page that holds nothing else is read by id. The cursor is a time (all up to it are read),
 * or `<time>#<id>` (of those changed at that time, all up to that id).
 */
export async function changedSince<T extends { id: string; atMs: number }>(cursor: string | null, ask: (q: ChangeQuery) => Promise<ChangePage<T>>): Promise<{ rows: T[]; cursor: string }> {
  const [time, afterId] = (cursor ?? '').split('#') as [string, string?];
  const since = isoAt(time);
  const sinceMs = since ? Date.parse(since) : 0;
  const iso = (ms: number) => new Date(ms).toISOString();
  const byId = (atMs: number, page: ChangePage<T>) => ({ rows: page.rows, cursor: page.full && page.rows.length > 0 ? `${iso(atMs)}#${page.rows.at(-1)!.id}` : iso(atMs) });

  if (since && afterId) {
    const rest = await ask({ atMs: sinceMs, afterId });
    if (rest.rows.length > 0) return byId(sinceMs, rest);
  }
  const page = await ask({ fromMs: since ? sinceMs + 1 : 0 });
  if (page.rows.length === 0) return { rows: [], cursor: iso(sinceMs) };
  const last = Math.max(...page.rows.map((r) => r.atMs));
  if (!page.full) return { rows: page.rows, cursor: iso(last) };
  const whole = page.rows.filter((r) => r.atMs < last);
  if (whole.length > 0) return { rows: whole, cursor: iso(Math.max(...whole.map((r) => r.atMs))) };
  return byId(last, await ask({ atMs: last, afterId: null }));
}

export function provider(check: ProviderImpl['check'], sync: CrmSync & CrmContacts): ProviderImpl {
  return { check, capabilities: { 'crm.sync@1': sync } };
}
