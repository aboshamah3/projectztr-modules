// Providers of the `email` tool, keyed by the manifest's provider ids. Capability: message.send@1.
//
// The mailboxes themselves are core records (`channel_account`), and the core owns the SMTP, Gmail
// and Microsoft Graph transports: only `dispatch/send.ts` sends, after the policy gate. The core
// resolves a mailbox's transport through this tool's provider ids (`smtp_imap` -> `smtp`,
// `gmail` -> `gmail`, `microsoft` -> `microsoft-graph`; see apps/core/src/email/tool.ts), so a
// workspace without this tool installed (or with it paused) sends no email at all.
//
// So the tool's own `message.send@1` never sends: called directly it refuses, and nothing in the
// core calls it for email. What the providers do here is the health check of what each one needs:
// - `smtp` needs nothing of its own (the app password is stored on each mailbox);
// - `gmail` and `microsoft-graph` need the OAuth client (client id and secret) that core uses to
//   connect mailboxes. The check sends a probe refresh to the vendor's token endpoint through
//   `ctx.fetch` (egress-checked): `invalid_grant` means the client was accepted.
import { ZtrError, httpError, type ProviderCtx, type ProviderImpl, type Transport } from '@ztr/sdk';

export const SMTP = 'smtp' as const;
export const GMAIL = 'gmail' as const;
export const MICROSOFT_GRAPH = 'microsoft-graph' as const;
export const PROVIDER_IDS = [SMTP, GMAIL, MICROSOFT_GRAPH] as const;
export type EmailProviderId = (typeof PROVIDER_IDS)[number];

/** Recommended provider (registry/recommended.json). */
export const PROVIDER_ID = SMTP;

/** Mailbox kind (core `channel_account.kind`) -> the provider that carries it. */
export const PROVIDER_FOR_KIND = { smtp_imap: SMTP, gmail: GMAIL, microsoft: MICROSOFT_GRAPH } as const;
export type MailboxKind = keyof typeof PROVIDER_FOR_KIND;

export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const microsoftTokenUrl = (tenant: string): string =>
  `https://login.microsoftonline.com/${encodeURIComponent(tenant || 'common')}/oauth2/v2.0/token`;

/** Refresh token sent by the check; never valid, so a known client gets `invalid_grant`. */
export const PROBE_REFRESH_TOKEN = 'ztr-provider-check';

/** `details.reason` of the refusal from this tool's own `message.send@1`. */
export const CORE_DISPATCH_ONLY = 'core_dispatch_only' as const;

export interface OAuthClientValue {
  clientId: string;
  clientSecret: string;
  tenantId?: string;
}

/**
 * The stored OAuth client when it is a JSON object (`{ client_id, client_secret, tenant_id? }`, a
 * secure link that marks both fields secret). A bare value is only the secret: the client id then
 * lives in the credential's metadata, which providers cannot read, and the result is null.
 */
export function parseOAuthClient(raw: string): OAuthClientValue | null {
  const s = raw.trim();
  if (!s.startsWith('{')) return null;
  let v: { client_id?: unknown; client_secret?: unknown; tenant_id?: unknown };
  try {
    v = JSON.parse(s) as typeof v;
  } catch {
    return null;
  }
  if (typeof v.client_id !== 'string' || !v.client_id || typeof v.client_secret !== 'string' || !v.client_secret) return null;
  const tenant = typeof v.tenant_id === 'string' ? v.tenant_id.trim() : '';
  return { clientId: v.client_id, clientSecret: v.client_secret, ...(tenant ? { tenantId: tenant } : {}) };
}

/**
 * Probes the vendor's token endpoint with the OAuth client and a refresh token that is never
 * valid. Resolves when the vendor accepted the client (`invalid_grant`, or an unexpected 200);
 * throws `invalid_credentials` when it refused the client, `throttled` (with `retryAfterMs`) on 429,
 * `unavailable` on 5xx or a malformed body. Messages never carry the secret or the response body.
 */
export async function probeOAuthClient(
  ctx: ProviderCtx,
  o: { label: string; url: string; client: OAuthClientValue; scope?: string },
): Promise<void> {
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: PROBE_REFRESH_TOKEN,
    client_id: o.client.clientId,
    client_secret: o.client.clientSecret,
    ...(o.scope ? { scope: o.scope } : {}),
  });
  let res: Response;
  try {
    res = await ctx.fetch(o.url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
    });
  } catch (err) {
    if (err instanceof ZtrError) throw err;
    throw new ZtrError('unavailable', `${o.label} could not be reached`);
  }
  if (res.status === 429 || res.status >= 500) {
    await res.body?.cancel().catch(() => {});
    throw httpError(o.label, 'POST', res.status, res.headers.get('retry-after'));
  }
  let body: { error?: unknown } | null;
  try {
    body = (await res.json()) as { error?: unknown } | null;
  } catch {
    throw new ZtrError('unavailable', `${o.label} returned malformed JSON (HTTP ${res.status})`, { status: res.status });
  }
  if (res.ok) return;
  const error = typeof body?.error === 'string' ? body.error : null;
  if (error === 'invalid_grant') return;
  if (error === 'invalid_client' || error === 'unauthorized_client' || res.status === 401 || res.status === 403) {
    throw new ZtrError('invalid_credentials', `${o.label} refused the OAuth client (${error ?? `HTTP ${res.status}`})`, {
      status: res.status,
    });
  }
  throw httpError(o.label, 'POST', res.status);
}

/** This tool's `message.send@1`: email is sent only by the core dispatcher, after the gate. */
export const refuseDirectSend: Transport = {
  async send() {
    throw new ZtrError(
      'unavailable',
      'email is sent by the core from a connected mailbox, after the approval gate; this provider has no direct send',
      { reason: CORE_DISPATCH_ONLY },
    );
  },
};

function oauthProvider(o: {
  label: string;
  tokenUrl: (c: OAuthClientValue) => string;
  scope?: string;
}): ProviderImpl {
  return {
    async check(ctx) {
      const raw = await ctx.secret();
      if (!raw) return { ok: false, message: `the ${o.label} OAuth client (client id and secret) is not set` };
      const client = parseOAuthClient(raw);
      if (!client) {
        // Stored with a non-secret client_id field: the tool cannot see the id, the core can.
        return { ok: true, message: `the ${o.label} OAuth client is stored; it is verified when a mailbox connects` };
      }
      try {
        await probeOAuthClient(ctx, { label: o.label, url: o.tokenUrl(client), client, ...(o.scope ? { scope: o.scope } : {}) });
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'message.send@1': refuseDirectSend },
  };
}

export function createSmtpProvider(): ProviderImpl {
  return {
    // Nothing tool-wide to check: each mailbox's SMTP and IMAP logins are checked by the core
    // (`mailboxes.check`, `email.mailboxes.check`).
    async check() {
      return { ok: true, message: 'each mailbox is checked on its own (Check now)' };
    },
    capabilities: { 'message.send@1': refuseDirectSend },
  };
}

export function createGmailProvider(): ProviderImpl {
  return oauthProvider({ label: 'Google', tokenUrl: () => GOOGLE_TOKEN_URL });
}

export function createMicrosoftGraphProvider(): ProviderImpl {
  return oauthProvider({
    label: 'Microsoft',
    tokenUrl: (c) => microsoftTokenUrl(c.tenantId ?? 'common'),
    scope: 'https://graph.microsoft.com/.default offline_access',
  });
}

export function createProviders(): Record<EmailProviderId, ProviderImpl> {
  return {
    [SMTP]: createSmtpProvider(),
    [GMAIL]: createGmailProvider(),
    [MICROSOFT_GRAPH]: createMicrosoftGraphProvider(),
  };
}
