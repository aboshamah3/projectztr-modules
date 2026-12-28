// The `leadfeeder` provider (alternative, mode `api`). Same shape as Snitcher: visits arrive by
// webhook, `check` is the only API call (API v1, `X-Api-Key`, read 2026-12-25).
// Leadfeeder documents no signature for its webhook, which core's ingress requires.
import { ZtrError, jsonApi, type JsonApi, type ProviderCtx, type ProviderImpl, type VisitorIdentify } from '@ztr/sdk';
import { parseVisits, vendorWords, type Aliases } from './common.js';

export const LEADFEEDER_ID = 'leadfeeder';
export const LEADFEEDER_BASE = 'https://api.leadfeeder.com';
export const LEADFEEDER_WEBHOOK_SLUG = 'visitors.leadfeeder';

export const LEADFEEDER_ALIASES: Aliases = {
  lists: ['visits', 'data', 'leads', 'visitors'],
  company: ['attributes', 'company', 'lead'],
  domain: ['website_url', 'url', 'domain', 'company_domain', 'website'],
  pages: ['page_urls', 'pages', 'page_visits', 'page_views'],
  at: ['visit_start', 'started_at', 'timestamp', 'at', 'last_visit_date', 'created_at'],
};

const client = (ctx: ProviderCtx): JsonApi =>
  jsonApi(ctx, { base: `${LEADFEEDER_BASE}/v1`, auth: { type: 'header', name: 'x-api-key' }, label: 'Leadfeeder' });

export const leadfeederIdentify: VisitorIdentify = {
  async parse(ctx, payload) {
    void ctx;
    return parseVisits(payload, LEADFEEDER_ALIASES, new Date());
  },
};

export function createLeadfeederProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'the Leadfeeder API key is not set' };
      try {
        await client(ctx).get('/accounts');
        await ctx.usage({ costMicros: 0, units: 1, unit: 'request' });
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: vendorWords('Leadfeeder', err) };
        throw err;
      }
    },
    capabilities: { 'visitor.identify@1': leadfeederIdentify },
  };
}
