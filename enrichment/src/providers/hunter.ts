// Hunter Email Finder: domain + name (or a LinkedIn handle). Key in the `X-API-KEY` header.
// Read on 2026-12-25: https://hunter.io/api-documentation/v2. An address found costs 1 credit, nothing found
// is free, and the answer's `X-Credits-Used` header names the real cost (0 for a repeat in the same month).
// Hunter answers 403 when it is asked too fast and 429 when the plan is used up, the other way round than
// usual, and 451 for a person who asked not to be processed.
import { z } from 'zod';
import { byName, headerCredits, makeProvider, str, unexpected, type EmailStatus, type Found, type ProviderSpec } from '../common.js';

export const HUNTER_ID = 'hunter';
export const HUNTER_BASE = 'https://api.hunter.io/v2';

const Answer = z.object({
  data: z
    .object({
      email: z.string().nullable().optional(),
      score: z.number().nullable().optional(),
      position: z.string().nullable().optional(),
      phone_number: z.string().nullable().optional(),
      verification: z.object({ status: z.string().nullable().optional() }).nullable().optional(),
    })
    .nullable(),
});

/** Hunter verification status → status. `accept_all` is a catch-all domain: unknown, never valid. */
export function mapHunterStatus(s: string | null | undefined): { status: EmailStatus; catchAll: boolean } {
  switch ((s ?? '').toLowerCase()) {
    case 'valid':
      return { status: 'valid', catchAll: false };
    case 'invalid':
      return { status: 'invalid', catchAll: false };
    case 'accept_all':
      return { status: 'unknown', catchAll: true };
    case 'disposable':
      return { status: 'risky', catchAll: false };
    default:
      return { status: 'unknown', catchAll: false };
  }
}

function linkedinHandle(url: string | undefined): string | undefined {
  const m = url ? /linkedin\.com\/in\/([^/?#]+)/i.exec(url) : null;
  return m?.[1];
}

export const hunterSpec: ProviderSpec = {
  id: HUNTER_ID,
  label: 'Hunter',
  base: HUNTER_BASE,
  auth: { type: 'header', name: 'x-api-key' },
  refusals: { statuses: { 403: 429, 429: 402 }, noCredit: 'wait for the next month or choose a larger plan at Hunter' },
  check: (api) => api.get('/account'),
  async find(api, i): Promise<Found | null> {
    const handle = linkedinHandle(i.linkedinUrl);
    if (!byName(i) && !handle) return null;
    const raw = await api
      .get('/email-finder', { query: byName(i) ? { domain: i.domain, first_name: i.firstName, last_name: i.lastName } : { linkedin_handle: handle } })
      .catch((err: { details?: { status?: unknown } }) => {
        if (err.details?.status === 451) return { data: null };
        throw err;
      });
    const body = Answer.safeParse(raw);
    if (!body.success) throw unexpected('Hunter');
    const d = body.data.data;
    const email = str(d?.email);
    if (!email) return null;
    const m = mapHunterStatus(d?.verification?.status);
    const title = str(d?.position);
    const phone = str(d?.phone_number);
    return {
      email,
      ...(title ? { title } : {}),
      ...(phone ? { phone } : {}),
      confidence: typeof d?.score === 'number' ? d.score / 100 : 0.5,
      emailStatus: m.status,
      catchAll: m.catchAll,
      credits: headerCredits(api, 'x-credits-used') ?? 1,
    };
  },
};

export const hunterProvider = () => makeProvider(hunterSpec);
