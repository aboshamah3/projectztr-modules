// LeadMagic email finder: name + domain, or a LinkedIn profile URL alone. Key in `X-API-Key`.
// Read on 2026-12-25: https://leadmagic.io/openapi.json and https://leadmagic.io/docs/v1/credits. A valid
// address costs 1 credit (a personal one 2), nothing found is free, and `credits_consumed` names the real cost.
import { z } from 'zod';
import { ZtrError } from '@ztr/sdk';
import { byName, makeProvider, str, unexpected, type EmailStatus, type Found, type ProviderSpec } from '../common.js';

export const LEADMAGIC_ID = 'leadmagic';
export const LEADMAGIC_BASE = 'https://api.leadmagic.io/v1';

const Answer = z.object({
  email: z.string().nullable(),
  status: z.string().nullable().optional(),
  credits_consumed: z.number().nonnegative().nullable().optional(),
  retryable: z.boolean().nullable().optional(),
});

/** LeadMagic `status` → status. */
export function mapLeadMagicStatus(s: string | null | undefined): EmailStatus {
  const v = (s ?? '').toLowerCase();
  return v === 'valid' || v === 'invalid' ? v : 'unknown';
}

export const leadMagicSpec: ProviderSpec = {
  id: LEADMAGIC_ID,
  label: 'LeadMagic',
  base: LEADMAGIC_BASE,
  auth: { type: 'header', name: 'x-api-key' },
  check: (api) => api.get('/credits'),
  async find(api, i): Promise<Found | null> {
    if (!byName(i) && !i.linkedinUrl) return null;
    const body = Answer.safeParse(
      await api.post('/people/email-finder', byName(i) ? { first_name: i.firstName, last_name: i.lastName, domain: i.domain } : { profile_url: i.linkedinUrl }),
    );
    if (!body.success) throw unexpected('LeadMagic');
    const email = str(body.data.email);
    if (!email) {
      if (body.data.retryable === true) throw new ZtrError('unavailable', 'LeadMagic has no final answer for this person yet: try again later');
      return null;
    }
    const emailStatus = mapLeadMagicStatus(body.data.status);
    return { email, confidence: emailStatus === 'valid' ? 0.9 : 0.5, emailStatus, credits: body.data.credits_consumed ?? 1 };
  },
};

export const leadMagicProvider = () => makeProvider(leadMagicSpec);
