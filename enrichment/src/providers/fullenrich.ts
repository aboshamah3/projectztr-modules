// FullEnrich: asynchronous enrichment (start, then read the result). Bearer key.
// Read on 2026-12-25: https://docs.fullenrich.com/api/v2/contact/enrich/bulk/post and /get. An enrichment takes
// 30 to 90 seconds; until it is done the result is HTTP 400 with `error.enrichment.in_progress`. A work address
// costs 1 credit, nothing found is free, and so is a person found in the last 3 months; `cost.credits` names
// the real cost. A phone number would cost 10 credits more, so only the work address is asked for.
import { z } from 'zod';
import { POLL_REQUEST, byName, endedError, makeProvider, noCreditError, startAndRead, str, unexpected, type EmailStatus, type Found, type Polling, type ProviderSpec } from '../common.js';

export const FULLENRICH_ID = 'fullenrich';
export const FULLENRICH_BASE = 'https://app.fullenrich.com/api/v2';

export const fullEnrichPolling: Polling = { intervalMs: 5_000, totalMs: 40_000 };

const Started = z.object({ enrichment_id: z.string().min(1) });
const Result = z.object({
  status: z.string(),
  cost: z.object({ credits: z.number().nonnegative().nullable().optional() }).nullable().optional(),
  data: z
    .array(
      z.object({
        contact_info: z
          .object({ most_probable_work_email: z.object({ email: z.string().nullable().optional(), status: z.string().nullable().optional() }).nullable().optional() })
          .nullable()
          .optional(),
        profile: z
          .object({ employment: z.object({ current: z.object({ title: z.string().nullable().optional() }).nullable().optional() }).nullable().optional() })
          .nullable()
          .optional(),
      }),
    )
    .optional(),
});

const RUNNING = new Set(['CREATED', 'IN_PROGRESS', 'RATE_LIMIT']);

/** FullEnrich email status → status. `CATCH_ALL` is unknown, never valid. */
export function mapFullEnrichStatus(s: string | null | undefined): { status: EmailStatus; catchAll: boolean } {
  switch ((s ?? '').toUpperCase()) {
    case 'DELIVERABLE':
      return { status: 'valid', catchAll: false };
    case 'INVALID':
    case 'INVALID_DOMAIN':
      return { status: 'invalid', catchAll: false };
    case 'CATCH_ALL':
      return { status: 'unknown', catchAll: true };
    default:
      return { status: 'unknown', catchAll: false };
  }
}

export const fullEnrichSpec: ProviderSpec = {
  id: FULLENRICH_ID,
  label: 'FullEnrich',
  base: FULLENRICH_BASE,
  auth: { type: 'bearer' },
  refusals: {
    // Not finished is no error.
    read: (_status, body) => (body.code === 'error.enrichment.in_progress' ? Response.json({ status: 'IN_PROGRESS' }) : null),
  },
  check: (api) => api.get('/account/credits'),
  async find(api, i, ctx): Promise<Found | null> {
    if (!byName(i) && !i.linkedinUrl) return null;
    const { value, resumed } = await startAndRead({
      id: FULLENRICH_ID,
      label: 'FullEnrich',
      ctx,
      input: i,
      polling: fullEnrichPolling,
      async start() {
        const person = {
          ...(i.firstName ? { first_name: i.firstName } : {}),
          ...(i.lastName ? { last_name: i.lastName } : {}),
          ...(i.domain ? { domain: i.domain } : {}),
          ...(i.linkedinUrl ? { linkedin_url: i.linkedinUrl } : {}),
        };
        const started = Started.safeParse(
          await api.post('/contact/enrich/bulk', { name: 'ztr-enrichment', data: [{ ...person, enrich_fields: ['contact.work_emails'] }] }, POLL_REQUEST),
        );
        if (!started.success) throw unexpected('FullEnrich');
        return started.data.enrichment_id;
      },
      async read(id) {
        const r = Result.safeParse(await api.get(`/contact/enrich/bulk/${encodeURIComponent(id)}`, POLL_REQUEST));
        if (!r.success) throw unexpected('FullEnrich');
        const state = r.data.status.toUpperCase();
        if (RUNNING.has(state)) return null;
        if (state === 'CREDITS_INSUFFICIENT') throw noCreditError('FullEnrich');
        if (state !== 'FINISHED') throw endedError('FullEnrich');
        return { done: r.data };
      },
    });
    const found = value.data?.[0];
    const email = str(found?.contact_info?.most_probable_work_email?.email);
    if (!email) return null;
    const title = str(found?.profile?.employment?.current?.title);
    const m = mapFullEnrichStatus(found?.contact_info?.most_probable_work_email?.status);
    return {
      email,
      ...(title ? { title } : {}),
      confidence: m.status === 'valid' ? 0.9 : 0.5,
      emailStatus: m.status,
      catchAll: m.catchAll,
      credits: resumed ? 0 : (value.cost?.credits ?? 1),
    };
  },
};

export const fullEnrichProvider = () => makeProvider(fullEnrichSpec);
