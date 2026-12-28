// People Data Labs Person Enrichment: name + company, or a LinkedIn profile. Key in `X-Api-Key`.
// PDL does not verify the addresses it returns, so an email from PDL is `unknown` until the
// waterfall verifies it (email.verify@1).
// Read on 2026-12-25: https://docs.peopledatalabs.com/docs/reference-person-enrichment-api. Every match costs 1
// credit, with an address or without, so `required=work_email` asks for matches that have one; no match (404)
// is free. The `x-call-credits-spent` header names the real cost. The free plan answers `true` in place of the
// address, and bills the match.
import { z } from 'zod';
import { byName, headerCredits, makeProvider, str, unexpected, type Found, type ProviderSpec } from '../common.js';

export const PDL_ID = 'people-data-labs';
export const PDL_BASE = 'https://api.peopledatalabs.com/v5';

const Field = z.union([z.string(), z.boolean()]).nullable().optional();
const Answer = z.object({ likelihood: z.number().optional(), data: z.object({ work_email: Field, job_title: Field, mobile_phone: Field }) });

export const pdlSpec: ProviderSpec = {
  id: PDL_ID,
  label: 'People Data Labs',
  base: PDL_BASE,
  auth: { type: 'header', name: 'x-api-key' },
  check: (api) => api.get('/autocomplete', { query: { field: 'title', text: 'sales', size: 1 } }),
  async find(api, i): Promise<Found | null> {
    if (!byName(i) && !i.linkedinUrl) return null;
    const body = Answer.safeParse(
      await api.get('/person/enrich', {
        query: {
          ...(byName(i) ? { first_name: i.firstName, last_name: i.lastName, company: i.domain } : {}),
          ...(i.linkedinUrl ? { profile: i.linkedinUrl } : {}),
          min_likelihood: 6,
          required: 'work_email',
        },
      }),
    );
    if (!body.success) throw unexpected('People Data Labs');
    const d = body.data.data;
    const email = str(d.work_email);
    const title = str(d.job_title);
    const phone = str(d.mobile_phone);
    return {
      ...(email ? { email } : {}),
      ...(title ? { title } : {}),
      ...(phone ? { phone } : {}),
      confidence: typeof body.data.likelihood === 'number' ? body.data.likelihood / 10 : 0.5,
      emailStatus: 'unknown',
      credits: headerCredits(api, 'x-call-credits-spent') ?? 1,
    };
  },
};

export const pdlProvider = () => makeProvider(pdlSpec);
