// Providers of the analytics tool. Neither provides a capability: reports are the tool's own
// actions over the core event log.
//
// `builtin` (recommended, mode `code`): no key, no egress; nothing to check.
// `umami` (alternative, mode `api`): the user's own Umami instance (base URL in the `umamiUrl`
// setting, any public host via the `public:*` egress token) with an API key. Page analytics stay in
// Umami's own dashboard; the tool only verifies the connection, because the SDK has no
// page-analytics capability a tool action could call (see docs/tools/analytics.md).
import { ZtrError, jsonApi, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';

export const PROVIDER_ID = 'builtin';
export const UMAMI_ID = 'umami';

export function createProvider(): ProviderImpl {
  return {
    async check() {
      return { ok: true };
    },
    capabilities: {},
  };
}

/** The Umami base URL from the tool settings (the router passes the settings values): http(s) origin plus path, no query. */
export function umamiBase(settings: unknown): string {
  const raw = (settings as { umamiUrl?: unknown } | null)?.umamiUrl;
  if (typeof raw !== 'string' || raw.trim() === '') throw new ZtrError('invalid_input', 'set the Umami URL (the `umamiUrl` setting) first');
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new ZtrError('invalid_input', 'the Umami URL is not a valid URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ZtrError('invalid_input', 'the Umami URL must start with https://');
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

/** The API root: an own server serves it under `/api`, Umami Cloud at `api.umami.is/v1` (`/us`, `/eu` for a region). */
function apiRoot(base: string): string {
  const u = new URL(base);
  if (u.hostname !== 'api.umami.is' && u.hostname !== 'cloud.umami.is') return `${base}/api`;
  const path = u.hostname === 'api.umami.is' && u.pathname !== '/' ? u.pathname.replace(/\/+$/, '') : '/v1';
  return `https://api.umami.is${path}`;
}

/** What the card says after a failed check: what to do next, never the key. */
function umamiWords(err: ZtrError): string {
  const status = (err.details as { status?: number } | undefined)?.status;
  if (status === 401) return 'Umami did not accept the API key (HTTP 401): create a new key in Umami and enter it here';
  if (status === 402 || status === 403) return `Umami refused this (HTTP ${status}): your own server needs Umami 3.4 or newer, Umami Cloud needs the Pro plan`;
  if (status === 404) return 'Umami was not found there (HTTP 404): check the Umami address';
  if (status === 429) return 'Umami is limiting how often ZTR may ask (HTTP 429): wait a minute and try again';
  return err.message;
}

export function createUmamiProvider(): ProviderImpl {
  return {
    async check(ctx: ProviderCtx) {
      try {
        const api = jsonApi(ctx, { base: apiRoot(umamiBase(ctx.settings)), auth: { type: 'bearer' }, label: 'Umami' });
        if (!(await ctx.secret())) return { ok: false, message: 'the Umami API key is not set' };
        const body = (await api.get('/websites', { query: { pageSize: 1 } })) as { data?: unknown } | null;
        if (!body || typeof body !== 'object' || !Array.isArray(body.data)) return { ok: false, message: 'Umami answered with an unexpected body' };
        await ctx.usage({ costMicros: 0, units: 1, unit: 'call' });
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: umamiWords(err) };
        throw err;
      }
    },
    capabilities: {},
  };
}
