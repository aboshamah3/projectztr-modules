// BuiltWith (alternative, never recommended): technology adoption through its Lists API. A
// keyword is a technology name; each result is a site that uses it, dated by BuiltWith's first
// detection. One request answers one keyword; later pages come from the provider store.
// Address, fields and error codes as BuiltWith's API reference documents them (read 2026-12-25).
import { ZtrError, jsonApi, type JsonApi, type ProviderCtx, type ProviderImpl, type SignalWatch, type SignalWatchItem } from '@ztr/sdk';
import { BUILTWITH_REQUEST_MICROS, DAY_MS, MAX_ITEMS, MAX_KEYWORDS, SIGNAL_WINDOW_DAYS, checkSearchLimit, decodeRun, encodeRun, noCredit, oneSource, requireKey, searchWatch, signalItem, startLimitMicros, str, rec, type Source } from '../common.js';

export const BUILTWITH_ID = 'builtwith';
export const BUILTWITH_BASE = 'https://api.builtwith.com';
const SUPPORTED: readonly Source[] = ['technology'];

// The key goes in a header, never in the address.
const client = (ctx: ProviderCtx): JsonApi => jsonApi(ctx, { base: BUILTWITH_BASE, auth: { type: 'header', name: 'authorization', prefix: 'API ' }, label: 'BuiltWith' });

export function mapResult(raw: Record<string, unknown>, tech: string, now: Date): SignalWatchItem | null {
  const domain = str(raw.D) ?? str(raw.domain);
  if (!domain) return null;
  return signalItem({
    url: `https://${domain.replace(/^https?:\/\//, '')}`,
    author: str(raw.N) ?? str(raw.name) ?? domain,
    text: `${domain} uses ${tech}`,
    at: raw.FD ?? raw.FI ?? raw.FirstIndexed ?? raw.firstDetected ?? now.toISOString(),
  });
}

/** BuiltWith answers a refusal as `Errors: [{ Code }]`; its own message is never shown. */
function throwErrors(body: unknown, tech: string): void {
  const errors = rec(body).Errors;
  if (!Array.isArray(errors) || errors.length === 0) return;
  const code = Number(rec(errors[0]).Code);
  if (code === -2) throw new ZtrError('invalid_credentials', 'BuiltWith did not accept the API key: enter a working key for BuiltWith');
  if (code === -3) throw noCredit('the BuiltWith account has no API credits left: buy credits at BuiltWith');
  if (code === -4) throw new ZtrError('invalid_input', `BuiltWith does not know the technology "${tech}": use the name as builtwith.com spells it`);
  if (code === -5) throw noCredit('this search needs a larger BuiltWith plan: the plan of the account does not include this many technologies');
  throw new ZtrError('unavailable', `BuiltWith could not answer${Number.isFinite(code) ? ` (error code ${code})` : ''}`);
}

async function search(ctx: ProviderCtx, tech: string): Promise<{ items: SignalWatchItem[]; costMicros: number }> {
  const since = new Date(Date.now() - SIGNAL_WINDOW_DAYS * DAY_MS).toISOString().slice(0, 10);
  const body = await client(ctx).get<{ Results?: unknown }>('/lists14/api.json', { query: { TECH: tech.replace(/\s+/g, '-'), SINCE: since } });
  throwErrors(body, tech);
  if (!Array.isArray(body?.Results)) throw new ZtrError('unavailable', 'BuiltWith returned an unexpected response');
  await ctx.usage({ costMicros: BUILTWITH_REQUEST_MICROS, units: 1, unit: 'request' });
  const now = new Date();
  return { items: body.Results.map((r) => mapResult(rec(r), tech, now)).filter((m): m is SignalWatchItem => m !== null), costMicros: BUILTWITH_REQUEST_MICROS };
}

export const builtwithSignalWatch: SignalWatch = {
  async start(ctx, i, o) {
    await requireKey(ctx, 'BuiltWith');
    oneSource(i.sources, SUPPORTED, 'BuiltWith');
    if (i.keywords.length > MAX_KEYWORDS) throw new ZtrError('invalid_input', `a watch covers at most ${MAX_KEYWORDS} keywords`);
    const maxMicros = startLimitMicros(o);
    checkSearchLimit('BuiltWith', BUILTWITH_REQUEST_MICROS, maxMicros);
    return { externalId: encodeRun({ ...i, limit: MAX_ITEMS, ...(maxMicros !== undefined ? { maxMicros } : {}) }, o.idempotencyKey) };
  },
  async status(ctx, externalId, page) {
    await requireKey(ctx, 'BuiltWith');
    return searchWatch(ctx, externalId, decodeRun(externalId), page, { priceMicros: BUILTWITH_REQUEST_MICROS, search: (tech) => search(ctx, tech) });
  },
  async cancel() {
    /* nothing runs at the provider between calls */
  },
};

export function createBuiltwithProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the BuiltWith API key is not set' };
      try {
        // The usage address is free and answers for this key.
        throwErrors(await client(ctx).get('/usagev2/api.json'), '');
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'signal.watch@1': builtwithSignalWatch },
  };
}
