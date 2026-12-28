// HTML to `{ title, text, links }`: linkedom parses, Readability picks the main content. Links are
// read before Readability runs (it rewrites the document) and kept only when they are http(s).
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';

/** Most characters of page text returned. */
export const MAX_TEXT_CHARS = 100_000;
/** Most links returned. */
export const MAX_LINKS = 200;

export interface Extracted {
  title: string;
  text: string;
  links: string[];
}

const squash = (s: string | null | undefined): string =>
  (s ?? '')
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

export function extractLinks(doc: { querySelectorAll(s: string): ArrayLike<{ getAttribute(n: string): string | null }> }, pageUrl: URL): string[] {
  const out = new Set<string>();
  const anchors = doc.querySelectorAll('a[href]');
  for (let i = 0; i < anchors.length && out.size < MAX_LINKS; i++) {
    const href = anchors[i]!.getAttribute('href');
    if (!href) continue;
    let u: URL;
    try {
      u = new URL(href.trim(), pageUrl);
    } catch {
      continue;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
    if (u.username || u.password) continue;
    u.hash = '';
    out.add(u.href);
  }
  return [...out];
}

export function extractHtml(html: string, pageUrl: URL): Extracted {
  const { document } = parseHTML(html);
  const links = extractLinks(document as never, pageUrl);
  const docTitle = squash(document.querySelector('title')?.textContent);
  let title = docTitle;
  let text = '';
  try {
    const article = new Readability(document as never, { charThreshold: 100 }).parse();
    if (article) {
      title = squash(article.title) || docTitle;
      text = squash(article.textContent);
    }
  } catch {
    /* fall back to the body text below */
  }
  if (!text) {
    const { document: fresh } = parseHTML(html);
    for (const el of fresh.querySelectorAll('script, style, noscript, template')) el.remove();
    text = squash(fresh.body?.textContent ?? fresh.documentElement?.textContent);
  }
  return { title, text: text.slice(0, MAX_TEXT_CHARS), links };
}

export function extractPlain(body: string): Extracted {
  return { title: '', text: squash(body).slice(0, MAX_TEXT_CHARS), links: [] };
}
