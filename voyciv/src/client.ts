// HTTP client for the VoyCiv API.
//
// - Base URL: setting `apiUrl`, else `https://<UPSTREAM_HOST>` (./upstream.ts).
// - Auth: `X-API-Key: <key>` from `ctx.secret()`.
// - Every request goes through `ctx.fetch` (egress-checked by core) and reports one `ctx.usage` unit.
// - 429: waits `Retry-After` (at most 60 s) and retries, up to MAX_ATTEMPTS; otherwise `throttled`.
// - 5xx / network errors: GET and DELETE are retried with a short backoff, then `unavailable`.
// - Errors never carry upstream text (bodies, titles, details), the URL or the key. Only machine
//   codes from a fixed list (`upstreamCode`) and field names of validation errors are kept.
import { ZtrError, parseRetryAfter, type ProviderCtx } from '@ztr/sdk';
import { UPSTREAM_HOST } from './upstream.js';

/** The longest `Retry-After` the client waits for before giving up with `throttled`. */
export const MAX_RETRY_AFTER_MS = 60_000;
/** Attempts per request (first try included) for 429 and retryable 5xx answers. */
export const MAX_ATTEMPTS = 3;
/** Wait before retrying a 429 that names no `Retry-After`. */
const DEFAULT_RETRY_AFTER_MS = 1_000;
const BACKOFF_MS = [500, 2_000];

export const MESSAGES = {
  rejected: 'VoyCiv did not accept this key. Make a new one in VoyCiv and enter it here',
  missingKey: 'The VoyCiv key is not set',
  unavailable: 'VoyCiv does not answer right now. Try again in a few minutes',
  throttled: 'VoyCiv is busy: too many requests in a short time. Try again in a minute',
  unreadable: 'VoyCiv returned an unreadable answer',
  plan: 'Your VoyCiv plan does not include this. Choose a higher plan in VoyCiv, then try again',
  credits: 'Your VoyCiv account has no sending credits left. Add credits in VoyCiv, then try again',
  notFound: 'VoyCiv could not find that item',
  conflict: 'VoyCiv refused the request because of a conflict',
  rejectedInput: 'VoyCiv did not accept the request',
  halted: 'This launch was paused or cancelled while VoyCiv was still taking its people',
  neverStarted: 'This campaign never started in VoyCiv, so there is nothing to pause',
  busy: 'VoyCiv is still starting this campaign. Pause it again in a minute',
} as const;

/** Error `type` codes the client may repeat in error details. */
const KNOWN_CODES = new Set([
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'AUTHENTICATION_FAILED',
  'PLAN_REQUIRED',
  'RESOURCE_LIMIT_EXCEEDED',
  'DUPLICATE_RESOURCE',
  'RESOURCE_NOT_EDITABLE',
  'RESOURCE_MODIFIED',
  'INSUFFICIENT_SENDING_CREDITS',
  'SENDER_DISCONNECTED',
  'SERVICE_UNAVAILABLE',
]);

export type Query = Record<string, string | number | boolean | null | undefined>;

export interface ClientOptions {
  /** The API host (default: `UPSTREAM_HOST`). */
  host?: string;
  /** Sleep used between retries (tests pass a fake). */
  sleep?: (ms: number) => Promise<void>;
}

export interface ErrorDetails {
  status?: number;
  upstreamCode?: string;
  retryAfterMs?: number;
  fields?: string[];
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function settingsApiUrl(settings: unknown): string | null {
  const v = (settings as { apiUrl?: unknown } | null | undefined)?.apiUrl;
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

/** The API base URL for `ctx`. */
export function baseUrl(ctx: Pick<ProviderCtx, 'settings'>, host: string = UPSTREAM_HOST): string {
  const fromSettings = settingsApiUrl(ctx.settings);
  if (fromSettings) return fromSettings.replace(/\/+$/, '');
  return `https://${host}`;
}

async function readCode(res: Response): Promise<{ upstreamCode?: string; fields?: string[] }> {
  try {
    const body = (await res.json()) as { type?: unknown; errors?: unknown } | null;
    const out: { upstreamCode?: string; fields?: string[] } = {};
    if (typeof body?.type === 'string' && KNOWN_CODES.has(body.type)) out.upstreamCode = body.type;
    if (Array.isArray(body?.errors)) {
      const fields = body.errors
        .map((e) => (e as { field?: unknown } | null)?.field)
        .filter((f): f is string => typeof f === 'string' && /^[A-Za-z0-9_.[\]]{1,64}$/.test(f));
      if (fields.length) out.fields = fields.slice(0, 20);
    }
    return out;
  } catch {
    return {};
  }
}

function errorFor(status: number, extra: { upstreamCode?: string; fields?: string[] }): ZtrError {
  const d: ErrorDetails = { status, ...extra };
  if (status === 401 || status === 406) return new ZtrError('invalid_credentials', MESSAGES.rejected, { status });
  if (status === 402 || extra.upstreamCode === 'INSUFFICIENT_SENDING_CREDITS') return new ZtrError('quota_exhausted', MESSAGES.credits, d);
  if (status === 403) return new ZtrError('forbidden', MESSAGES.plan, d);
  if (status === 404) return new ZtrError('not_found', MESSAGES.notFound, d);
  if (status === 409) return new ZtrError('conflict', MESSAGES.conflict, d);
  if (status >= 500) return new ZtrError('unavailable', MESSAGES.unavailable, { status });
  return new ZtrError('invalid_input', `${MESSAGES.rejectedInput} (HTTP ${status})`, d);
}

export interface VoycivClient {
  /** The base URL in use (no key in it). */
  readonly base: string;
  get<T = unknown>(path: string, query?: Query): Promise<T>;
  post<T = unknown>(path: string, body?: unknown, query?: Query): Promise<T>;
  delete<T = unknown>(path: string, query?: Query): Promise<T>;
}

/** A client bound to one provider context. */
export function createClient(ctx: ProviderCtx, o: ClientOptions = {}): VoycivClient {
  const base = baseUrl(ctx, o.host ?? UPSTREAM_HOST);
  const sleep = o.sleep ?? realSleep;

  async function request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body: unknown, query: Query | undefined): Promise<T> {
    const key = await ctx.secret();
    if (!key) throw new ZtrError('needs_key', MESSAGES.missingKey);
    const url = new URL(`${base}${path.startsWith('/') ? path : `/${path}`}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const retryable5xx = method !== 'POST';

    for (let attempt = 1; ; attempt++) {
      const headers: Record<string, string> = { accept: 'application/json', 'x-api-key': key };
      const init: RequestInit = { method, headers, signal: AbortSignal.timeout(30_000) };
      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      let res: Response;
      try {
        res = await ctx.fetch(url, init);
      } catch (err) {
        // The egress check refuses with a ZtrError (forbidden): keep it. Anything else is the network.
        if (err instanceof ZtrError) throw err;
        if (retryable5xx && attempt < MAX_ATTEMPTS) {
          await sleep(BACKOFF_MS[attempt - 1] ?? 2_000);
          continue;
        }
        throw new ZtrError('unavailable', MESSAGES.unavailable);
      }
      await ctx.usage({ costMicros: 0, units: 1, unit: 'request' });

      if (res.status === 429) {
        const wait = parseRetryAfter(res.headers.get('retry-after')) ?? DEFAULT_RETRY_AFTER_MS;
        await res.body?.cancel().catch(() => {});
        if (wait <= MAX_RETRY_AFTER_MS && attempt < MAX_ATTEMPTS) {
          await sleep(wait);
          continue;
        }
        throw new ZtrError('throttled', MESSAGES.throttled, { status: 429, retryAfterMs: wait });
      }
      if (res.status >= 500 && retryable5xx && attempt < MAX_ATTEMPTS) {
        await res.body?.cancel().catch(() => {});
        await sleep(BACKOFF_MS[attempt - 1] ?? 2_000);
        continue;
      }
      if (res.status >= 400) {
        const extra = res.status >= 500 || res.status === 401 || res.status === 406 ? {} : await readCode(res);
        await res.body?.cancel().catch(() => {});
        throw errorFor(res.status, extra);
      }
      if (res.status === 204 || res.status === 205) return undefined as T;
      let text: string;
      try {
        text = await res.text();
      } catch {
        throw new ZtrError('unavailable', MESSAGES.unreadable);
      }
      if (text.trim() === '') return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new ZtrError('unavailable', MESSAGES.unreadable, { status: res.status });
      }
    }
  }

  return {
    base,
    get: (path, query) => request('GET', path, undefined, query),
    post: (path, body, query) => request('POST', path, body, query),
    delete: (path, query) => request('DELETE', path, undefined, query),
  };
}
