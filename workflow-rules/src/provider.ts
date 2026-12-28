// Providers of the workflow-rules tool. Both implement the tool-local capability
// `webhook.deliver@1` (one signed POST, already signed by the caller) through `ctx.fetch`, which
// core builds from the `public:*` egress token: any public host over http(s), every hop re-checked
// against the private/loopback/link-local/metadata block, connected to the checked address.
//
// `builtin` (recommended, mode `code`): rules and webhooks run inside ProjectZTR; no key.
// `activepieces` (alternative, mode `api`): the user's own Activepieces instance (base URL in the
// `activepiecesUrl` setting, API key for the health check). Deliveries may only go to that
// instance (its flow webhook triggers), where the user builds further automations.
import { ZtrError, jsonApi, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { DELIVER_CAPABILITY, assertPublicUrl, parseRetryAfter } from './common.js';

export const PROVIDER_ID = 'builtin';
export const ACTIVEPIECES_ID = 'activepieces';
/** A receiver that has not answered after this long is retried later. */
export const DELIVERY_TIMEOUT_MS = 10_000;
const USER_AGENT = 'ProjectZTR-Webhooks/0.1';

export interface DeliverInput {
  url: string;
  /** The exact JSON body that was signed. */
  body: string;
  /** Signature and id headers (never a credential of ours). */
  headers: Record<string, string>;
}
export interface DeliverResult {
  status: number;
  retryAfterSeconds: number | null;
}
export type WebhookDeliver = (ctx: ProviderCtx, i: DeliverInput) => Promise<DeliverResult>;

async function post(ctx: ProviderCtx, url: URL, i: DeliverInput): Promise<DeliverResult> {
  let res: Response;
  try {
    res = await ctx.fetch(url.toString(), {
      method: 'POST',
      headers: { ...i.headers, 'content-type': 'application/json', 'user-agent': USER_AGENT },
      body: i.body,
      // Never follow: a receiver cannot bounce a signed payload to another (private) address.
      redirect: 'manual',
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    // Egress refusals (private address, rebinding) keep their code; everything else is retryable.
    if (code === 'forbidden' || code === 'invalid_input') throw err;
    throw new ZtrError('unavailable', 'the webhook receiver could not be reached');
  }
  // The receiver's body is never stored or parsed; only the status counts.
  await res.body?.cancel().catch(() => {});
  await ctx.usage({ costMicros: 0, units: 1, unit: 'webhook' });
  return { status: res.status, retryAfterSeconds: parseRetryAfter(res.headers.get('retry-after'), new Date()) };
}

export function createProvider(): ProviderImpl {
  const deliver: WebhookDeliver = async (ctx, i) => post(ctx, assertPublicUrl(i.url), i);
  return {
    async check() {
      return { ok: true };
    },
    capabilities: { [DELIVER_CAPABILITY]: deliver } as ProviderImpl['capabilities'],
  };
}

/** The Activepieces base URL from the tool settings: an https origin plus path, no query. */
export function activepiecesBase(settings: unknown): URL {
  const raw = (settings as { activepiecesUrl?: unknown } | null)?.activepiecesUrl;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ZtrError('invalid_input', 'set the Activepieces URL (the `activepiecesUrl` setting) first');
  }
  const u = assertPublicUrl(raw.trim());
  u.search = '';
  u.hash = '';
  u.pathname = u.pathname.replace(/\/+$/, '') || '/';
  return u;
}

/** True when `target` is on the instance: same origin and under its path. */
function onInstance(base: URL, target: URL): boolean {
  if (target.origin !== base.origin) return false;
  const prefix = base.pathname === '/' ? '/' : `${base.pathname}/`;
  return base.pathname === '/' || target.pathname === base.pathname || target.pathname.startsWith(prefix);
}

/** What the card says after a failed check: what to do next, never the key. */
function activepiecesWords(err: ZtrError): string {
  const status = (err.details as { status?: number } | undefined)?.status;
  if (status === 401) return 'Activepieces did not accept the API key (HTTP 401): create a new key in Activepieces and enter it here';
  if (status === 402 || status === 403) {
    return `Activepieces refused this (HTTP ${status}): API keys need Activepieces Cloud or a paid edition on your own server, and a key made by a platform admin`;
  }
  if (status === 404) return 'Activepieces was not found there (HTTP 404): check the Activepieces URL';
  if (status === 429) return 'Activepieces is limiting how often ZTR may ask (HTTP 429): wait a minute and try again';
  return err.message;
}

export function createActivepiecesProvider(): ProviderImpl {
  const deliver: WebhookDeliver = async (ctx, i) => {
    const base = activepiecesBase(ctx.settings);
    const target = assertPublicUrl(i.url);
    if (!onInstance(base, target)) {
      throw new ZtrError('invalid_input', 'with Activepieces chosen, webhooks go only to your Activepieces instance', { reason: 'not_on_instance' });
    }
    return post(ctx, target, i);
  };
  return {
    async check(ctx: ProviderCtx) {
      try {
        const base = activepiecesBase(ctx.settings);
        if (!(await ctx.secret())) return { ok: false, message: 'Activepieces API key is not set' };
        const api = jsonApi(ctx, { base: `${base.origin}${base.pathname.replace(/\/$/, '')}/api/v1`, auth: { type: 'bearer' }, label: 'Activepieces' });
        const body = (await api.get('/projects', { query: { limit: 1 } })) as { data?: unknown } | null;
        if (!body || typeof body !== 'object' || !Array.isArray(body.data)) return { ok: false, message: 'Activepieces answered with an unexpected body' };
        await ctx.usage({ costMicros: 0, units: 1, unit: 'call' });
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: activepiecesWords(err) };
        throw err;
      }
    },
    capabilities: { [DELIVER_CAPABILITY]: deliver } as ProviderImpl['capabilities'],
  };
}
