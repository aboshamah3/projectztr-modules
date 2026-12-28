// Icypeas (recommended). Email search by first name, last name and company domain. The key goes in the
// `Authorization` header as is (no scheme).
// Read on 2026-12-25: https://api-doc.icypeas.com/reference/email-search and /reference/get-results. A search
// is started (`/email-search`), runs at Icypeas for some seconds, and is read with its id
// (`/bulk-single-searchs/read`, at most 30 times a minute). Icypeas answers a refused search, an empty
// account included, with HTTP 200, `success: false` and `validationErrors`. An address found costs 1 credit;
// a search that finds nothing is free.
import { z } from 'zod';
import { ZtrError } from '@ztr/sdk';
import { POLL_REQUEST, accountError, byName, endedError, makeProvider, noCreditError, startAndRead, str, unexpected, type EmailStatus, type Found, type Polling, type ProviderSpec } from '../common.js';

export const ICYPEAS_ID = 'icypeas';
export const ICYPEAS_BASE = 'https://app.icypeas.com/api';
/** One read every 3 seconds stays below Icypeas's 30 a minute. */
export const icypeasPolling: Polling = { intervalMs: 3_000, totalMs: 40_000 };

const Refused = z.object({ success: z.literal(false), validationErrors: z.array(z.object({ type: z.string().optional(), message: z.string().optional() })).default([]) });
const Started = z.object({ item: z.object({ _id: z.string().min(1) }) });
const Read = z.object({
  items: z.array(
    z.object({
      status: z.string(),
      results: z.object({ emails: z.array(z.object({ email: z.string(), certainty: z.string().nullable().optional() })).optional() }).nullable().optional(),
    }),
  ),
});

const RUNNING = new Set(['NONE', 'SCHEDULED', 'IN_PROGRESS']);
const NOTHING_FOUND = new Set(['NOT_FOUND', 'DEBITED_NOT_FOUND', 'BAD_INPUT']);

/** Icypeas certainty → status. `probable` is how a catch-all domain shows: unknown, never valid. */
export function mapIcypeasCertainty(c: string | null | undefined): { status: EmailStatus; catchAll: boolean; confidence: number } {
  switch ((c ?? '').toLowerCase()) {
    case 'ultra_sure':
      return { status: 'valid', catchAll: false, confidence: 0.98 };
    case 'very_sure':
      return { status: 'valid', catchAll: false, confidence: 0.9 };
    case 'sure':
      return { status: 'unknown', catchAll: false, confidence: 0.7 };
    case 'probable':
      return { status: 'unknown', catchAll: true, confidence: 0.5 };
    case 'undeliverable':
      return { status: 'invalid', catchAll: false, confidence: 0.1 };
    default:
      return { status: 'unknown', catchAll: false, confidence: 0.3 };
  }
}

/** What a refused request means; Icypeas's own words are not passed on. */
function refusalOf(errors: { type?: string | undefined; message?: string | undefined }[]): ZtrError {
  const said = errors.map((e) => `${e.type ?? ''} ${e.message ?? ''}`).join(' ');
  if (/insufficient/i.test(said)) return noCreditError('Icypeas');
  if (/unpaid/i.test(said)) return accountError('the Icypeas plan is not paid: pay it or choose a plan at Icypeas');
  return new ZtrError('invalid_input', 'Icypeas could not search with this name and company');
}

/** The answer, or the refusal it holds as an error. */
function answer<T>(shape: z.ZodType<T>, raw: unknown): T {
  const refused = Refused.safeParse(raw);
  if (refused.success) throw refusalOf(refused.data.validationErrors);
  const body = shape.safeParse(raw);
  if (!body.success) throw unexpected('Icypeas');
  return body.data;
}

export const icypeasSpec: ProviderSpec = {
  id: ICYPEAS_ID,
  label: 'Icypeas',
  base: ICYPEAS_BASE,
  auth: { type: 'header', name: 'authorization' },
  // Free. Without the account's email address it answers `success: false`, but only to a working key.
  check: (api) => api.post('/a/actions/subscription-information', {}),
  async find(api, i, ctx): Promise<Found | null> {
    if (!byName(i)) return null;
    const { value, resumed } = await startAndRead({
      id: ICYPEAS_ID,
      label: 'Icypeas',
      ctx,
      input: i,
      polling: icypeasPolling,
      start: async () => answer(Started, await api.post('/email-search', { firstname: i.firstName, lastname: i.lastName, domainOrCompany: i.domain }, POLL_REQUEST)).item._id,
      async read(id) {
        const item = answer(Read, await api.post('/bulk-single-searchs/read', { id }, POLL_REQUEST)).items[0];
        const status = item?.status.toUpperCase();
        if (!item || status === undefined || RUNNING.has(status)) return null;
        if (status === 'INSUFFICIENT_FUNDS') throw noCreditError('Icypeas');
        if (status === 'ABORTED') throw endedError('Icypeas');
        return { done: NOTHING_FOUND.has(status) ? undefined : item.results?.emails?.[0] };
      },
    });
    const email = str(value?.email);
    if (!email) return null;
    const m = mapIcypeasCertainty(value?.certainty);
    return { email, confidence: m.confidence, emailStatus: m.status, catchAll: m.catchAll, credits: resumed ? 0 : 1 };
  },
};

export const icypeasProvider = () => makeProvider(icypeasSpec);
