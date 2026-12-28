// Shared helpers: tolerant parsing of the providers' webhook payloads into company visits, and the
// consent-gated tracking snippet. Company level only: an IP address is never read or stored, and an
// entry without a company domain is dropped.
import { ZtrError, type VisitorVisit } from '@ztr/sdk';

export const TOOL_ID = 'visitor-identification';
export const MAX_PAGES = 20;
export const MAX_VISITS_PER_PAYLOAD = 500;

const obj = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** `https://www.Acme.com/x` or `acme.com` becomes `acme.com`; null for anything that is not a domain (an IP included). */
export function normalizeDomain(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  let h = s.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  h = h.split(/[/?#]/)[0] ?? '';
  h = h.replace(/^[^@]*@/, '').replace(/:\d+$/, '').replace(/^www\./, '').replace(/\.$/, '');
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h) || IPV4.test(h) || h.length > 253) return null;
  return h;
}

function pathOf(v: unknown): string | undefined {
  const o = obj(v);
  const raw = str(o ? (o.url ?? o.path ?? o.page ?? o.href) : v);
  if (!raw) return undefined;
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/i.exec(raw);
  const p = m ? m[1]! || '/' : raw.split(/[?#]/)[0]!;
  return p.slice(0, 500) || '/';
}

export function isoAt(v: unknown): string | undefined {
  let d: Date;
  if (typeof v === 'number' && Number.isFinite(v)) d = new Date(v < 1e12 ? v * 1000 : v);
  else if (typeof v === 'string' && v.trim() !== '') d = new Date(v.trim());
  else return undefined;
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export interface Aliases {
  /** Keys that hold a list of visits when the payload is an object. */
  lists: string[];
  /** Keys of the company object. */
  company: string[];
  /** Keys that hold the company domain (on the visit, or inside the company object). */
  domain: string[];
  pages: string[];
  at: string[];
}

function pick(o: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
}

function itemsOf(payload: unknown, a: Aliases): unknown[] {
  if (Array.isArray(payload)) return payload;
  const o = obj(payload);
  if (!o) return [];
  for (const k of a.lists) if (Array.isArray(o[k])) return o[k] as unknown[];
  // A single record wrapped in `data`.
  const data = obj(o.data);
  if (data) return [data];
  return [o];
}

/** One visit per entry that names a company domain; an entry without one is skipped (never an error). */
export function parseVisits(payload: unknown, a: Aliases, now: Date): VisitorVisit[] {
  const out: VisitorVisit[] = [];
  for (const item of itemsOf(payload, a).slice(0, MAX_VISITS_PER_PAYLOAD)) {
    const o = obj(item);
    if (!o) continue;
    const company = obj(pick(o, a.company)) ?? {};
    const domain = normalizeDomain(pick(company, a.domain) ?? pick(o, a.domain));
    if (!domain) continue;
    const rawPages = pick(o, a.pages) ?? pick(company, a.pages);
    const list = Array.isArray(rawPages) ? rawPages : rawPages === undefined ? [] : [rawPages];
    const pages = [...new Set(list.map(pathOf).filter((p): p is string => !!p))].slice(0, MAX_PAGES);
    out.push({ companyDomain: domain, pages, at: isoAt(pick(o, a.at) ?? pick(company, a.at)) ?? now.toISOString() });
  }
  return out;
}

/** What the provider's card says after a failed check: what to do next, never the key. */
export function vendorWords(name: string, err: ZtrError): string {
  switch ((err.details as { status?: number } | undefined)?.status) {
    case 401:
      return `${name} did not accept the API key (HTTP 401): create a new key in ${name} and enter it here`;
    case 402:
      return `the ${name} account has no credit left (HTTP 402): add credit or renew the plan at ${name}`;
    case 403:
      return `your ${name} plan or key does not allow this (HTTP 403): check that your plan includes the API`;
    case 429:
      return `${name} is limiting how often ZTR may ask (HTTP 429): wait a minute and try again`;
    default:
      return err.message;
  }
}

export const COOKIE_RE = /^[A-Za-z0-9_.-]{1,64}$/;
export const VALUE_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export interface SnippetOptions {
  scriptUrl: string;
  /** Cookie the site's consent banner writes. */
  consentCookie: string;
  /** Cookie value that means the visitor accepted analytics. */
  consentValue: string;
}

/**
 * JavaScript that injects the provider's tracking script only once consent is recorded: the
 * cookie holds the accepted value, `window.ztrConsent === true`, or a `ztr:consent` event fires
 * after the banner is accepted. With no consent nothing is requested from the provider.
 * `window.ztrConsent === false` always wins.
 */
export function buildConsentSnippet(o: SnippetOptions): string {
  let url: URL;
  try {
    url = new URL(o.scriptUrl);
  } catch {
    throw new ZtrError('invalid_input', 'the tracking script URL is not a valid URL');
  }
  if (url.protocol !== 'https:') throw new ZtrError('invalid_input', 'the tracking script URL must start with https://');
  if (!COOKIE_RE.test(o.consentCookie) || !VALUE_RE.test(o.consentValue)) {
    throw new ZtrError('invalid_input', 'the consent cookie name and value may only use letters, digits, dot, dash and underscore');
  }
  const lit = (v: string) => JSON.stringify(v).replace(/</g, '\\u003c');
  return [
    '(function(){',
    `var C=${lit(o.consentCookie)},V=${lit(o.consentValue)},U=${lit(url.toString())},done=false;`,
    'function ok(){if(window.ztrConsent===false)return false;if(window.ztrConsent===true)return true;',
    "var p=document.cookie?document.cookie.split('; '):[];",
    "for(var i=0;i<p.length;i++){if(p[i].indexOf(C+'=')===0)return decodeURIComponent(p[i].slice(C.length+1))===V;}return false;}",
    'function load(){if(done||!ok())return;done=true;var s=document.createElement("script");s.async=true;s.src=U;document.head.appendChild(s);}',
    "load();window.addEventListener('ztr:consent',load);",
    '})();',
  ].join('\n');
}
