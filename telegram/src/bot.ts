// `bot` (recommended): a Telegram bot, through the Telegram Bot API with grammY's API client.
// grammY takes a custom `fetch`, so every request goes through `ctx.fetch` (egress-checked:
// api.telegram.org). The bot token (from @BotFather) is the provider credential; Telegram puts it in
// the request path (`/bot<token>/<method>`), so it is format-checked before any request and never
// appears in an error message. Sending happens only when core's dispatcher calls this transport
// after the outbound gate and a human approval.
import { Api, GrammyError, HttpError } from 'grammy';
import { ZtrError, httpError, type ProviderCtx, type ProviderImpl, type Transport } from '@ztr/sdk';
import { assertInitiated, chatKey, chatStateOf, coreRefusal, isBotToken, preflightInitiated } from './common.js';

export const BOT_ID = 'bot';
export const API_ROOT = 'https://api.telegram.org';
const LABEL = 'Telegram Bot API';

interface Last {
  status: number | null;
  retryAfter: string | null;
  /** Core refused the request, so it never left. Kept here because grammY wraps what `fetch` throws. */
  refused: ZtrError | null;
}

/** A grammY API client bound to the provider ctx: `ctx.fetch` for every call, the last HTTP status kept for error mapping. */
export async function botApi(ctx: ProviderCtx): Promise<{ api: Api; last: Last }> {
  const token = await ctx.secret();
  if (!token) throw new ZtrError('needs_key', `the ${LABEL} bot token is not set`);
  if (!isBotToken(token)) throw new ZtrError('invalid_credentials', `the ${LABEL} bot token is not in the format @BotFather gives (<digits>:<letters>)`);
  const last: Last = { status: null, retryAfter: null, refused: null };
  const fetchVia = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    last.status = null;
    last.retryAfter = null;
    last.refused = null;
    const res = await ctx.fetch(input, init).catch((err: unknown) => {
      last.refused = coreRefusal(err);
      throw err;
    });
    last.status = res.status;
    last.retryAfter = res.headers.get('retry-after');
    return res;
  }) as typeof fetch;
  const api = new Api(token, {
    apiRoot: API_ROOT,
    // grammY types `fetch` as node-fetch's; ctx.fetch is the WHATWG fetch it calls the same way.
    fetch: fetchVia as never,
    timeoutSeconds: 30,
    sensitiveLogs: false,
  });
  return { api, last };
}

/**
 * Maps a grammY failure to a ZtrError (the SDK's HTTP mapping: 401/403 → invalid_credentials, 429 →
 * throttled with retryAfterMs from `Retry-After` or Telegram's `parameters.retry_after`, 5xx and
 * malformed bodies → unavailable). Never includes the token, the URL or Telegram's description.
 */
export function mapError(err: unknown, method: string, last: Last): ZtrError {
  if (last.refused) return last.refused;
  if (err instanceof ZtrError) return err; // our own checks
  if (err instanceof GrammyError) {
    const status = last.status !== null && last.status >= 400 ? last.status : err.error_code;
    const retry = last.retryAfter ?? (typeof err.parameters?.retry_after === 'number' ? String(err.parameters.retry_after) : null);
    if (typeof status === 'number' && status >= 400) return plainStatus(status, method, retry);
    return new ZtrError('unavailable', `${LABEL} ${method} returned an unexpected response`);
  }
  if (err instanceof HttpError) {
    if (last.status !== null && last.status >= 400) return plainStatus(last.status, method, last.retryAfter);
    if (last.status !== null) return new ZtrError('unavailable', `${LABEL} ${method} returned malformed JSON (HTTP ${last.status})`, { status: last.status });
    return new ZtrError('unavailable', `${LABEL} ${method} failed (network error)`);
  }
  return new ZtrError('unavailable', `${LABEL} ${method} failed`);
}

/** What the person can do about a refusal; every other status keeps the SDK's mapping. Telegram answers 404 for a bot it does not know. */
function plainStatus(status: number, method: string, retryAfter: string | null): ZtrError {
  const e = httpError(LABEL, method, status, retryAfter);
  if (status === 401 || status === 404) {
    return new ZtrError('invalid_credentials', `Telegram did not accept the bot token (HTTP ${status}): copy it again from @BotFather and enter it here`, e.details);
  }
  if (status === 429) return new ZtrError('throttled', 'Telegram is getting too many requests from this bot (HTTP 429): wait a minute and try again', e.details);
  return e;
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

const unknownOutcome = () =>
  new ZtrError('outcome_unknown', `${LABEL} sendMessage: the request may have been delivered; the answer was lost or unreadable`);

async function call<T>(ctx: ProviderCtx, method: string, fn: (api: Api) => Promise<T>): Promise<T> {
  const { api, last } = await botApi(ctx);
  try {
    return await fn(api);
  } catch (err) {
    throw mapError(err, method, last);
  }
}

export function createBotProvider(): ProviderImpl {
  const transport: Transport = {
    async preflight(ctx, i) {
      return preflightInitiated(ctx.store, i.to);
    },
    async send(ctx, i) {
      const chatId = await assertInitiated(ctx.store, i.to);
      let msg: { message_id?: unknown; chat?: { id?: unknown } } | undefined;
      const { api, last } = await botApi(ctx);
      try {
        try {
          msg = await api.sendMessage(chatId, i.body, { link_preview_options: { is_disabled: true } });
        } catch (raw) {
          // After the request may have been written (a lost answer, a timeout, an unreadable 2xx
          // body) the message may be out: outcome_unknown, which core never resends. A refusal
          // Telegram answered (4xx/5xx), a refusal of core or a connection that never opened keeps its mapping.
          if (!last.refused && !(raw instanceof ZtrError) && !(last.status !== null && last.status >= 400) && !provesNotSent(raw)) throw unknownOutcome();
          throw mapError(raw, 'sendMessage', last);
        }
      } catch (err) {
        // 403 on sendMessage is the person (not the token): they blocked the bot or never started it.
        // Close the chat so the gate's preflight stops further messages, and report not_initiated.
        if (err instanceof ZtrError && err.code === 'invalid_credentials' && (err.details as { status?: number } | undefined)?.status === 403) {
          const st = chatStateOf(await ctx.store.get(chatKey(chatId)));
          if (st) await ctx.store.set(chatKey(chatId), { ...st, blocked: true });
          throw new ZtrError('blocked_by_policy', 'the person blocked the bot or never started it', { reason: 'not_initiated', status: 403 });
        }
        throw err;
      }
      if (typeof msg?.message_id !== 'number') throw unknownOutcome();
      // Bot API messages are free; Telegram publishes no per-message price.
      await ctx.usage({ costMicros: 0, units: 1, unit: 'message' });
      return { externalId: `${chatId}:${msg.message_id}` };
    },
  };
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: `the ${LABEL} bot token is not set` };
      try {
        const me = await call(ctx, 'getMe', (api) => api.getMe());
        if (me?.is_bot !== true) return { ok: false, message: `${LABEL} getMe returned an unexpected response` };
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: { 'message.send@1': transport },
  };
}
