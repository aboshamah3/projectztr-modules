// Page templates are Puck-compatible JSON data (`{ root: { props }, content: [{ type, props }] }`)
// and are rendered here, server-side, to static HTML. No React, no scripts, no remote scripts: core
// serves the result with a CSP that blocks every script. Every value (template text and every
// variable) is HTML-escaped; links and images must be http(s) URLs after variable substitution.
import { z } from 'zod';

const Id = z.string().max(100).optional();
const Text = (max: number) => z.string().max(max);

export const HeadingBlock = z.object({
  type: z.literal('Heading'),
  props: z.object({ id: Id, text: Text(300), level: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2) }),
});
export const TextBlock = z.object({ type: z.literal('Text'), props: z.object({ id: Id, text: Text(5000) }) });
export const ButtonBlock = z.object({
  type: z.literal('Button'),
  props: z.object({ id: Id, label: Text(100).min(1), href: Text(2000).min(1) }),
});
export const ImageBlock = z.object({
  type: z.literal('Image'),
  props: z.object({ id: Id, src: Text(2000).min(1), alt: Text(300).default('') }),
});
/** A personal video (for example a Tavus `hosted_url`): shown as a link card, never an embed or script. */
export const VideoBlock = z.object({
  type: z.literal('Video'),
  props: z.object({ id: Id, url: Text(2000).min(1), label: Text(100).default('Watch your video'), thumbnail: Text(2000).optional() }),
});
export const DividerBlock = z.object({ type: z.literal('Divider'), props: z.object({ id: Id }).default({}) });
export const SpacerBlock = z.object({
  type: z.literal('Spacer'),
  props: z.object({ id: Id, size: z.enum(['sm', 'md', 'lg']).default('md') }).default({ size: 'md' }),
});

export const Block = z.discriminatedUnion('type', [HeadingBlock, TextBlock, ButtonBlock, ImageBlock, VideoBlock, DividerBlock, SpacerBlock]);
export type Block = z.infer<typeof Block>;
export const BLOCK_TYPES = ['Heading', 'Text', 'Button', 'Image', 'Video', 'Divider', 'Spacer'] as const;

const Color = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a #rrggbb colour');

export const TemplateData = z.object({
  root: z
    .object({ props: z.object({ title: Text(200).default(''), accent: Color.default('#2563eb') }).default({ title: '', accent: '#2563eb' }) })
    .default({ props: { title: '', accent: '#2563eb' } }),
  content: z.array(Block).max(100),
  /** Puck keeps nested zones here; this renderer has no nested zones and ignores them. */
  zones: z.record(z.string(), z.unknown()).optional(),
});
export type TemplateData = z.infer<typeof TemplateData>;

/** Values a template can reference as `{{person.firstName}}`, `{{company.name}}`, `{{vars.<key>}}`. */
export interface PageVars {
  person: { name: string | null; firstName: string | null };
  company: { name: string | null; domain: string | null };
  vars: Record<string, string>;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const VAR_RE = /\{\{\s*([a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)?)\s*(?:\|([^}]{0,100}))?\}\}/g;

function lookup(v: PageVars, path: string): string | null {
  const [head, key] = path.split('.') as [string, string | undefined];
  if (!key) return null;
  if (head === 'person') return key === 'name' ? v.person.name : key === 'firstName' ? v.person.firstName : null;
  if (head === 'company') return key === 'name' ? v.company.name : key === 'domain' ? v.company.domain : null;
  if (head === 'vars') return Object.prototype.hasOwnProperty.call(v.vars, key) ? (v.vars[key] ?? null) : null;
  return null;
}

/**
 * Replaces `{{path}}` and `{{path|fallback}}` with raw values (one pass: a value is never scanned
 * again, so a value holding `{{...}}` stays literal). The result is NOT escaped: escape at output.
 */
export function substitute(text: string, v: PageVars): string {
  return text.replace(VAR_RE, (_m, path: string, fallback?: string) => {
    const val = lookup(v, path);
    return val !== null && val !== '' ? val : (fallback ?? '').trim();
  });
}

/** An http(s) URL (or `mailto:` when allowed), normalised; anything else (javascript:, data:, relative) is null. */
export function safeUrl(raw: string, opts: { https?: boolean; mailto?: boolean } = {}): string | null {
  const s = raw.trim();
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (opts.mailto && u.protocol === 'mailto:') return u.href;
  if (u.protocol === 'https:' || (!opts.https && u.protocol === 'http:')) {
    if (u.username || u.password) return null;
    return u.href;
  }
  return null;
}

function paragraphs(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p !== '')
    .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

function renderBlock(b: Block, v: PageVars, accent: string): string {
  switch (b.type) {
    case 'Heading': {
      const t = substitute(b.props.text, v);
      return t ? `<h${b.props.level}>${escapeHtml(t)}</h${b.props.level}>` : '';
    }
    case 'Text':
      return paragraphs(substitute(b.props.text, v));
    case 'Button': {
      const href = safeUrl(substitute(b.props.href, v), { mailto: true });
      const label = substitute(b.props.label, v);
      if (!href || !label) return '';
      return `<p><a class="btn" style="background:${accent}" href="${escapeHtml(href)}" rel="noopener noreferrer nofollow">${escapeHtml(label)}</a></p>`;
    }
    case 'Image': {
      const src = safeUrl(substitute(b.props.src, v), { https: true });
      if (!src) return '';
      return `<p><img src="${escapeHtml(src)}" alt="${escapeHtml(substitute(b.props.alt, v))}" loading="lazy" referrerpolicy="no-referrer"></p>`;
    }
    case 'Video': {
      const url = safeUrl(substitute(b.props.url, v), { https: true });
      if (!url) return '';
      const thumb = b.props.thumbnail ? safeUrl(substitute(b.props.thumbnail, v), { https: true }) : null;
      const img = thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '';
      return `<p><a class="video" href="${escapeHtml(url)}" rel="noopener noreferrer nofollow">${img}<span>&#9654; ${escapeHtml(substitute(b.props.label, v))}</span></a></p>`;
    }
    case 'Divider':
      return '<hr>';
    case 'Spacer':
      return `<div class="sp-${b.props.size}"></div>`;
  }
}

const STYLE = `*{box-sizing:border-box}body{margin:0;font:17px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1f2937;background:#f9fafb}
main{max-width:680px;margin:0 auto;padding:40px 20px}h1,h2,h3{line-height:1.25;color:#111827}img{max-width:100%;height:auto;border-radius:8px}
.btn{display:inline-block;padding:12px 22px;border-radius:8px;color:#fff;text-decoration:none;font-weight:600}
.video{display:block;color:inherit;text-decoration:none;border:1px solid #e5e7eb;border-radius:10px;padding:12px;background:#fff}
.video span{display:block;font-weight:600;margin-top:6px}hr{border:0;border-top:1px solid #e5e7eb;margin:28px 0}
.sp-sm{height:12px}.sp-md{height:28px}.sp-lg{height:56px}`;

function shell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><main>
${body}
</main></body></html>`;
}

/**
 * Renders stored template data. Blocks that do not parse are skipped (a stored template is
 * re-validated at render time), so a damaged row never breaks the page or leaks markup.
 */
export function renderTemplate(data: unknown, v: PageVars): string {
  const raw = (data && typeof data === 'object' ? data : {}) as { root?: unknown; content?: unknown };
  const root = TemplateData.shape.root.safeParse(raw.root);
  const props = root.success ? root.data.props : { title: '', accent: '#2563eb' };
  const blocks = Array.isArray(raw.content) ? raw.content.slice(0, 100) : [];
  const html = blocks
    .map((b) => Block.safeParse(b))
    .filter((r) => r.success)
    .map((r) => renderBlock(r.data, v, props.accent))
    .filter((s) => s !== '')
    .join('\n');
  return shell(substitute(props.title, v) || 'For you', html);
}

/** The page shown when a page is archived or its person was deleted (HTTP 410). */
export function gonePage(): string {
  return shell('No longer available', '<h1>This page is no longer available</h1>\n<p>The link you followed has expired.</p>');
}

/** First word of a display name, or null. */
export function firstName(name: string | null): string | null {
  const w = name?.trim().split(/\s+/)[0];
  return w ? w : null;
}
