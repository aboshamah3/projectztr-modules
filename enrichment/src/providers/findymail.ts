// Findymail: search by full name + domain, or by LinkedIn URL. Bearer key. Findymail returns
// only addresses it has verified, so a returned email is `valid`.
// Read on 2026-12-25: https://app.findymail.com/docs/. An address found costs 1 finder credit, nothing found
// is free. 402 is an empty account, 423 a paused subscription.
import { z } from 'zod';
import { accountError, fullName, makeProvider, str, unexpected, type Found, type ProviderSpec } from '../common.js';

export const FINDYMAIL_ID = 'findymail';
export const FINDYMAIL_BASE = 'https://app.findymail.com/api';

const Answer = z.object({
  contact: z
    .object({ email: z.string().nullable().optional(), job_title: z.string().nullable().optional() })
    .nullable()
    .optional(),
});

export const findymailSpec: ProviderSpec = {
  id: FINDYMAIL_ID,
  label: 'Findymail',
  base: FINDYMAIL_BASE,
  auth: { type: 'bearer' },
  refusals: {
    read(status) {
      if (status === 423) throw accountError('the Findymail subscription is paused (HTTP 423): start it again at Findymail', 423);
      return null;
    },
  },
  check: (api) => api.get('/credits'),
  async find(api, i): Promise<Found | null> {
    const name = fullName(i);
    let raw: unknown;
    if (name && i.domain) raw = await api.post('/search/name', { name, domain: i.domain });
    else if (i.linkedinUrl) raw = await api.post('/search/business-profile', { linkedin_url: i.linkedinUrl });
    else return null;
    const body = Answer.safeParse(raw);
    if (!body.success) throw unexpected('Findymail');
    const email = str(body.data.contact?.email);
    if (!email) return null;
    const title = str(body.data.contact?.job_title);
    return { email, ...(title ? { title } : {}), confidence: 0.95, emailStatus: 'valid', credits: 1 };
  },
};

export const findymailProvider = () => makeProvider(findymailSpec);
