// Prospeo: the person by name + company website, or by LinkedIn profile URL. Key in `X-KEY`.
// Read on 2026-12-25: https://prospeo.io/api-docs/enrich-person. Only a verified work address is asked for
// (1 credit; no match is free, and so is a person paid for in the last 90 days: `free_enrichment`). A phone
// number would cost 10 credits, so it is not asked for. Prospeo answers most refusals, "no match" included,
// with HTTP 400 and an `error_code`.
import { z } from 'zod';
import { ZtrError } from '@ztr/sdk';
import { byName, makeProvider, noCreditError, str, unexpected, wrongKeyError, type EmailStatus, type Found, type ProviderSpec } from '../common.js';

export const PROSPEO_ID = 'prospeo';
export const PROSPEO_BASE = 'https://api.prospeo.io';

const Answer = z.object({
  error: z.literal(false),
  free_enrichment: z.boolean().nullable().optional(),
  person: z.object({
    current_job_title: z.string().nullable().optional(),
    email: z.object({ status: z.string().nullable().optional(), email: z.string().nullable().optional() }).nullable().optional(),
  }),
});

/** Prospeo's email `status` → status: only `VERIFIED` is valid. */
export function mapProspeoStatus(s: string | null | undefined): EmailStatus {
  return (s ?? '').toUpperCase() === 'VERIFIED' ? 'valid' : 'unknown';
}

export const prospeoSpec: ProviderSpec = {
  id: PROSPEO_ID,
  label: 'Prospeo',
  base: PROSPEO_BASE,
  auth: { type: 'header', name: 'x-key' },
  refusals: {
    read(status, body) {
      switch (body.error_code) {
        case 'NO_MATCH':
          throw new ZtrError('not_found', 'Prospeo found nobody', { status });
        case 'INVALID_API_KEY':
          throw wrongKeyError('Prospeo', status);
        case 'INSUFFICIENT_CREDITS':
          throw noCreditError('Prospeo', status);
        case 'INVALID_DATAPOINTS':
          throw new ZtrError('invalid_input', 'Prospeo could not search with this name and company', { status });
        case 'INTERNAL_ERROR':
          throw new ZtrError('unavailable', 'Prospeo has a problem at the moment: try again later', { status });
        default:
          return null;
      }
    },
  },
  check: (api) => api.get('/account-information'),
  async find(api, i): Promise<Found | null> {
    if (!byName(i) && !i.linkedinUrl) return null;
    const body = Answer.safeParse(
      await api.post('/enrich-person', {
        only_verified_email: true,
        enrich_mobile: false,
        data: {
          ...(byName(i) ? { first_name: i.firstName, last_name: i.lastName, company_website: i.domain } : {}),
          ...(i.linkedinUrl ? { linkedin_url: i.linkedinUrl } : {}),
        },
      }),
    );
    if (!body.success) throw unexpected('Prospeo');
    const { person } = body.data;
    const email = str(person.email?.email);
    const title = str(person.current_job_title);
    const credits = body.data.free_enrichment === true ? 0 : 1;
    const emailStatus = mapProspeoStatus(person.email?.status);
    return { ...(email ? { email } : {}), ...(title ? { title } : {}), confidence: emailStatus === 'valid' ? 0.9 : 0.5, emailStatus, credits };
  },
};

export const prospeoProvider = () => makeProvider(prospeoSpec);
