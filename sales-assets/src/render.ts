// Marp markdown -> PDF, entirely offline. The markdown is cleaned (no HTML, images, links, web
// addresses, front matter or directives), parsed with Marp's own markdown-it so slide boundaries
// are exactly Marp's, and drawn with pdfkit's built-in fonts. Nothing here fetches anything and
// the PDF carries no link, image or URI object, so no viewer can reach out when it opens.
import { Marp } from '@marp-team/marp-core';
import PDFDocument from 'pdfkit';

export const MAX_MARKDOWN_CHARS = 40_000;
const MAX_SLIDES = 30;

/** Removes everything that could name a remote resource; keeps the words. */
export function sanitizeMarkdown(input: string): string {
  let s = input.replace(/\r\n?/g, '\n');
  s = s.replace(/^﻿/, '');
  s = s.replace(/^---\n[\s\S]*?\n---\n/, ''); // front matter (marp directives, theme, background urls)
  s = s.replace(/<!--[\s\S]*?-->/g, ''); // directives in comments
  s = s.replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<script[\s\S]*?<\/script>/gi, '');
  s = s.replace(/<\/?[a-zA-Z][^>\n]*>/g, ''); // any other tag
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1'); // image -> alt text
  s = s.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, '$1');
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'); // link -> text
  s = s.replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1');
  s = s.replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, ''); // reference definitions
  s = s.replace(/\burl\s*\([^)]*\)/gi, '');
  s = s.replace(/@import\b[^\n;]*;?/gi, '');
  s = s.replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/gi, ''); // bare web addresses
  return s.trim().slice(0, MAX_MARKDOWN_CHARS);
}

type Block = { kind: 'h1' | 'h2' | 'h3' | 'p' | 'li'; text: string; marker?: string; depth?: number };
type Token = { type: string; tag?: string; content?: string; children?: Token[] | null };

function inlineText(children: Token[] | null | undefined): string {
  let out = '';
  for (const c of children ?? []) {
    if (c.type === 'text' || c.type === 'code_inline') out += c.content ?? '';
    else if (c.type === 'softbreak' || c.type === 'hardbreak') out += ' ';
    else if (c.type === 'image') out += c.content ?? ''; // alt text only, never the source
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** Splits the markdown into slides of simple blocks using Marp's token stream. */
export function parseSlides(markdown: string): Block[][] {
  const marp = new Marp({ html: false });
  const tokens = marp.markdown.parse(sanitizeMarkdown(markdown), {}) as unknown as Token[];
  const slides: Block[][] = [];
  let cur: Block[] | null = null;
  const lists: { ordered: boolean; n: number }[] = [];
  let heading: Block['kind'] | null = null;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type === 'marpit_slide_open') cur = [];
    else if (t.type === 'marpit_slide_close') {
      if (cur && cur.length > 0) slides.push(cur);
      cur = null;
    } else if (!cur) continue;
    else if (t.type === 'heading_open') heading = t.tag === 'h1' ? 'h1' : t.tag === 'h2' ? 'h2' : 'h3';
    else if (t.type === 'heading_close') heading = null;
    else if (t.type === 'bullet_list_open') lists.push({ ordered: false, n: 0 });
    else if (t.type === 'ordered_list_open') lists.push({ ordered: true, n: 0 });
    else if (t.type === 'bullet_list_close' || t.type === 'ordered_list_close') lists.pop();
    else if (t.type === 'list_item_open') {
      const l = lists[lists.length - 1];
      if (l) l.n += 1;
    } else if (t.type === 'inline') {
      const text = inlineText(t.children);
      if (!text) continue;
      const l = lists[lists.length - 1];
      if (heading) cur.push({ kind: heading, text });
      else if (l) cur.push({ kind: 'li', text, marker: l.ordered ? `${l.n}.` : '•', depth: lists.length - 1 });
      else cur.push({ kind: 'p', text });
    }
  }
  return slides.slice(0, MAX_SLIDES);
}

const SIZES = { h1: 34, h2: 28, h3: 22, p: 18, li: 18 } as const;

/** Renders the markdown to a landscape 16:9 PDF; returns the bytes and the page count. */
export async function renderPdf(markdown: string, title: string): Promise<{ pdf: Buffer; pages: number }> {
  const slides = parseSlides(markdown);
  if (slides.length === 0) slides.push([{ kind: 'p', text: '(empty)' }]);
  const doc = new PDFDocument({
    size: [960, 540],
    margin: 56,
    autoFirstPage: false,
    bufferPages: true,
    compress: false,
    info: { Title: title.slice(0, 200), Creator: 'ProjectZTR', Producer: 'ProjectZTR' },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<void>((resolve, reject) => {
    doc.on('end', resolve);
    doc.on('error', reject);
  });
  for (const blocks of slides) {
    doc.addPage();
    for (const b of blocks) {
      const heading = b.kind === 'h1' || b.kind === 'h2' || b.kind === 'h3';
      doc.font(heading ? 'Helvetica-Bold' : 'Helvetica').fontSize(SIZES[b.kind]).fillColor(heading ? '#111111' : '#222222');
      if (b.kind === 'li') {
        const indent = (b.depth ?? 0) * 24;
        doc.text(`${b.marker} ${b.text}`, doc.page.margins.left + indent, undefined, { lineGap: 3, paragraphGap: 6 });
      } else {
        doc.text(b.text, doc.page.margins.left, undefined, { lineGap: 3, paragraphGap: heading ? 14 : 8 });
      }
    }
  }
  const pages = doc.bufferedPageRange().count;
  doc.end();
  await done;
  return { pdf: Buffer.concat(chunks), pages };
}
