// The `snitcher` provider (recommended, mode `api`). Visits arrive by webhook; `parse` turns the
// payload into company visits. The API is only used by `check`. Field names follow Snitcher's
// webhook and REST API documentation (read 2026-12-25).
import { ZtrError, jsonApi, type JsonApi, type ProviderCtx, type ProviderImpl, type VisitorIdentify } from '@ztr/sdk';
import { isoAt, parseVisits, vendorWords, type Aliases } from './common.js';

export const SNITCHER_ID = 'snitcher';
export const SNITCHER_BASE = 'https://api.snitcher.com';
export const SNITCHER_WEBHOOK_SLUG = 'visitors.snitcher';

export const SNITCHER_ALIASES: Aliases = {
  lists: ['subjects', 'visits', 'visitors', 'sessions', 'data', 'events'],
  company: ['company', 'organization', 'organisation'],
  domain: ['domain', 'company_domain', 'website'],
  pages: ['pages', 'page_urls', 'page_views', 'pageviews', 'page_url', 'url'],
  at: ['last_seen', 'at', 'timestamp', 'started_at', 'visited_at', 'last_seen_at', 'created_at'],
};

const client = (ctx: ProviderCtx): JsonApi => jsonApi(ctx, { base: SNITCHER_BASE, auth: { type: 'bearer' }, label: 'Snitcher' });

type Session = { started_at?: unknown; pageviews?: unknown };
const started = (s: Session) => isoAt(s?.started_at) ?? '';

/**
 * Snitcher's webhook carries, per company (`subjects`), up to 10 recent sessions: the pages of the
 * latest one are this visit's. `contacts_revealed` is about people, not a visit, so nothing of it is read.
 */
function snitcherVisits(payload: unknown): unknown {
  const p = payload as { event?: unknown; subjects?: unknown } | null;
  if (p?.event === 'contacts_revealed') return [];
  if (!Array.isArray(p?.subjects)) return payload;
  return p.subjects.map((s: unknown) => {
    const o = s as { recent_sessions?: unknown } | null;
    if (!Array.isArray(o?.recent_sessions)) return s;
    const latest = (o.recent_sessions as Session[]).reduce<Session | undefined>((a, b) => (!a || started(b) > started(a) ? b : a), undefined);
    return { ...o, pages: latest?.pageviews };
  });
}

export const snitcherIdentify: VisitorIdentify = {
  async parse(ctx, payload) {
    // No network call: the webhook already carries the identified company.
    void ctx;
    return parseVisits(snitcherVisits(payload), SNITCHER_ALIASES, new Date());
  },
};

export function createSnitcherProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the Snitcher API key is not set' };
      try {
        await client(ctx).get('/v1/workspaces');
        await ctx.usage({ costMicros: 0, units: 1, unit: 'request' });
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: vendorWords('Snitcher', err) };
        throw err;
      }
    },
    capabilities: { 'visitor.identify@1': snitcherIdentify },
  };
}
