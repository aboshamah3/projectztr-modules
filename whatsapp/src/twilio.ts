// `twilio` (alternative): Twilio's WhatsApp sender. The secret is `<Account SID>:<Auth Token>`
// (HTTP basic), the sending number in settings (`fromNumber`). Twilio's Messages API takes a form
// body, so this provider posts form data through `ctx.fetch` itself, with the same error mapping
// as `jsonApi`. A template goes out by its Content id: `template:<name>:<language>` is looked up at
// content.twilio.com (free) and sent only when WhatsApp approved it. Twilio's inbound messages do not
// arrive here (core has no verifier for its signature), so the 24-hour window never opens: templates only.
import { ZtrError, parseRetryAfter, type ProviderCtx, type ProviderImpl, type Transport } from '@ztr/sdk';
import { assertSendable, parseTemplateBody, preflightWindow, requireSetting, settingsOf, toE164 } from './common.js';
import { recipient } from './meta-cloud.js';
import { twilioRefusal, withPlainRefusal } from './refusal.js';

export const TWILIO_ID = 'twilio';
export const TWILIO_API_BASE = 'https://api.twilio.com/2010-04-01';
export const TWILIO_CONTENT_BASE = 'https://content.twilio.com';
const LABEL = 'Twilio';

function accountSid(secret: string): string {
  const sid = secret.split(':')[0] ?? '';
  if (!/^AC[0-9a-fA-F]{32}$/.test(sid)) throw new ZtrError('invalid_credentials', `${LABEL}: the key must be "<Account SID>:<Auth Token>"`);
  return sid;
}

/** Errors that prove the request never left: no connection was opened. */
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

/** True when the error chain shows the connection never opened, so nothing was sent. */
export function provesNotSent(err: unknown): boolean {
  let e: unknown = err;
  for (let depth = 0; e && typeof e === 'object' && depth < 6; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && NOT_SENT_CODES.has(code)) return true;
    const x = e as { cause?: unknown; error?: unknown };
    e = x.cause ?? x.error;
  }
  return false;
}

const unknownOutcome = (method: string) =>
  new ZtrError('outcome_unknown', `${LABEL} ${method}: the message may have been sent; the answer was lost or unreadable`);

/** One request; `path` gives the whole address from the account SID in the key. */
function call(ctx: ProviderCtx, method: 'GET' | 'POST', url: (sid: string) => string, form?: Record<string, string>): Promise<unknown> {
  return withPlainRefusal(ctx, twilioRefusal, (c) => request(c, method, url, form));
}

async function request(ctx: ProviderCtx, method: 'GET' | 'POST', url: (sid: string) => string, form?: Record<string, string>): Promise<unknown> {
  const secret = await ctx.secret();
  if (!secret) throw new ZtrError('needs_key', `the ${LABEL} API key is not set`);
  const sid = accountSid(secret);
  const headers = new Headers({ accept: 'application/json', authorization: `Basic ${Buffer.from(secret, 'utf8').toString('base64')}` });
  const init: RequestInit = { method, headers, signal: AbortSignal.timeout(30_000) };
  if (form) {
    headers.set('content-type', 'application/x-www-form-urlencoded');
    init.body = new URLSearchParams(form).toString();
  }
  let res: Response;
  try {
    res = await ctx.fetch(new URL(url(sid)), init);
  } catch (err) {
    if (err instanceof ZtrError) throw err; // core's refusal, made ours by `withPlainRefusal`: nothing was sent
    // A POST that may have reached Twilio (lost answer, timeout) may have sent the message.
    if (method === 'POST' && !provesNotSent(err)) throw unknownOutcome(method);
    throw new ZtrError('unavailable', `${LABEL} ${method} failed (network error)`);
  }
  if (res.status >= 400) {
    await res.body?.cancel().catch(() => {});
    if (res.status === 401 || res.status === 403) throw new ZtrError('invalid_credentials', `${LABEL} rejected the key (HTTP ${res.status})`);
    if (res.status === 429) {
      const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
      throw new ZtrError('throttled', `${LABEL} rate limit (HTTP 429)`, retryAfterMs === null ? {} : { retryAfterMs });
    }
    if (res.status >= 500) throw new ZtrError('unavailable', `${LABEL} ${method} failed (HTTP ${res.status})`, { status: res.status });
    if (res.status === 404) throw new ZtrError('not_found', `${LABEL} ${method}: not found`);
    throw new ZtrError('invalid_input', `${LABEL} ${method} was refused (HTTP ${res.status})`, { status: res.status });
  }
  try {
    return JSON.parse(await res.text()) as unknown;
  } catch {
    if (method === 'POST') throw unknownOutcome(method);
    throw new ZtrError('unavailable', `${LABEL} ${method} returned malformed JSON (HTTP ${res.status})`, { status: res.status });
  }
}

/** The Content id of an approved template, by its name and language at Twilio. Reads only. */
async function approvedContentSid(ctx: ProviderCtx, tpl: { name: string; language: string }): Promise<string> {
  const query = new URLSearchParams({ ContentName: tpl.name, Language: tpl.language, PageSize: '100' });
  const found = (await call(ctx, 'GET', () => `${TWILIO_CONTENT_BASE}/v2/Content?${query}`)) as { contents?: unknown } | null;
  // The search matches parts of names: compare name and language exactly.
  const items = (Array.isArray(found?.contents) ? (found.contents as Record<string, unknown>[]) : []).filter(
    (x) => typeof x?.sid === 'string' && /^HX[0-9a-fA-F]{32}$/.test(x.sid) && x.language === tpl.language,
  );
  let waiting = false;
  for (const x of items.slice(0, 10)) {
    const a = (await call(ctx, 'GET', () => `${TWILIO_CONTENT_BASE}/v1/Content/${x.sid as string}/ApprovalRequests`)) as { whatsapp?: { name?: unknown; status?: unknown } } | null;
    if (x.friendly_name !== tpl.name && a?.whatsapp?.name !== tpl.name) continue;
    if (a?.whatsapp?.status === 'approved') return x.sid as string;
    waiting = true;
  }
  if (waiting) {
    throw new ZtrError('blocked_by_policy', `WhatsApp has not approved the template "${tpl.name}" (${tpl.language}) at Twilio: only an approved template can be sent`, {
      reason: 'template_not_approved',
    });
  }
  throw new ZtrError('invalid_input', `Twilio has no template "${tpl.name}" (${tpl.language}): make it in Twilio's Content Template Builder with this name and language`, {
    reason: 'template_not_found',
  });
}

export function createTwilioProvider(): ProviderImpl {
  const transport: Transport = {
    async preflight(ctx, i) {
      return preflightWindow(ctx.store, i.to, new Date(), i.body);
    },
    async send(ctx, i) {
      const to = recipient(i.to);
      await assertSendable(ctx.store, to, i.body);
      const from = toE164(requireSetting(settingsOf(ctx.settings).fromNumber, 'fromNumber', LABEL));
      if (!from) throw new ZtrError('unavailable', `${LABEL}: the setting "fromNumber" is not a phone number`, { reason: 'not_configured' });
      const tpl = parseTemplateBody(i.body);
      const content: Record<string, string> = tpl ? { ContentSid: await approvedContentSid(ctx, tpl) } : { Body: i.body };
      const res = (await call(ctx, 'POST', (sid) => `${TWILIO_API_BASE}/Accounts/${sid}/Messages.json`, {
        From: `whatsapp:${from}`,
        To: `whatsapp:${to}`,
        ...content,
      })) as { sid?: unknown } | null;
      if (typeof res?.sid !== 'string' || res.sid === '') throw unknownOutcome('POST');
      await ctx.usage({ costMicros: 0, units: 1, unit: 'message' });
      return { externalId: res.sid };
    },
  };
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: `the ${LABEL} API key is not set` };
      if (!settingsOf(ctx.settings).fromNumber) return { ok: false, message: 'set the WhatsApp number that Twilio sends from (settings: fromNumber)' };
      try {
        await call(ctx, 'GET', (sid) => `${TWILIO_API_BASE}/Accounts/${sid}.json`);
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'message.send@1': transport },
  };
}
