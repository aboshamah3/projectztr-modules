// Built-in site extraction: reads the company's own pages through `page.fetch@1` (the scraping
// tool, when it is active) and picks a personal address on the company domain that matches the
// person's name. The address is unverified until `email.verify@1` says otherwise.
import type { PageFetch, PageFetchResult } from '@ztr/sdk';

export const SITE_PATHS = ['/', '/contact', '/team', '/about'] as const;

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

/** Shared inboxes: never a person's address. */
const ROLE_LOCALS = new Set([
  'info', 'hello', 'hi', 'contact', 'sales', 'support', 'help', 'admin', 'office', 'team', 'careers', 'jobs',
  'hr', 'press', 'media', 'marketing', 'billing', 'accounts', 'privacy', 'legal', 'noreply', 'no-reply', 'webmaster',
]);

const fold = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z]/g, '');

/** Addresses on the domain (or a subdomain of it) in a fetched page's text and links. */
export function emailsOnPage(page: Pick<PageFetchResult, 'text' | 'links'>, domain: string): string[] {
  const d = domain.toLowerCase().replace(/^www\./, '');
  const found = new Set<string>();
  const add = (raw: string) => {
    const e = raw.toLowerCase().replace(/^mailto:/, '').split('?')[0]!;
    const host = e.slice(e.lastIndexOf('@') + 1);
    if (host === d || host.endsWith(`.${d}`)) found.add(e);
  };
  for (const m of page.text.matchAll(EMAIL_RE)) add(m[0]);
  for (const l of page.links) if (l.toLowerCase().startsWith('mailto:')) add(l);
  return [...found];
}

/** The address whose local part matches the person's name; role inboxes are skipped. */
export function pickPersonalEmail(emails: string[], firstName: string, lastName: string): string | null {
  const f = fold(firstName);
  const l = fold(lastName);
  if (!f || !l) return null;
  const patterns = [`${f}${l}`, `${f}.${l}`, `${f}_${l}`, `${f}-${l}`, `${f[0]}${l}`, `${f[0]}.${l}`, `${f}${l[0]}`, f, l];
  let best: { email: string; rank: number } | null = null;
  for (const e of emails) {
    const local = e.slice(0, e.indexOf('@'));
    if (ROLE_LOCALS.has(local)) continue;
    const rank = patterns.indexOf(local);
    if (rank >= 0 && (!best || rank < best.rank)) best = { email: e, rank };
  }
  return best?.email ?? null;
}

/**
 * Fetches the company pages one by one and returns the first matching address. A page that
 * fails (404, blocked, down) is skipped; a budget stop (`quota_exhausted`, or core's `budget_exceeded`) is rethrown.
 */
export async function extractFromSite(fetchPage: PageFetch, domain: string, firstName: string, lastName: string): Promise<string | null> {
  const host = domain.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  for (const path of SITE_PATHS) {
    let page: PageFetchResult;
    try {
      page = await fetchPage(undefined as never, { url: `https://${host}${path}` });
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'quota_exhausted' || code === 'budget_exceeded') throw err;
      continue;
    }
    const hit = pickPersonalEmail(emailsOnPage(page, host), firstName, lastName);
    if (hit) return hit;
  }
  return null;
}
