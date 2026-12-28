// Built-in checks (mode `code`, no key): syntax, MX lookup, disposable domains and role
// addresses. On its own it can never prove a mailbox exists, so it never returns `valid`:
// bad syntax or no MX → `invalid`; disposable or role → `risky`; otherwise `unknown` with
// reason `needs_provider`.
import { promises as dns } from 'node:dns';
import type { ProviderImpl } from '@ztr/sdk';
import disposableTxt from './data/disposable.txt';
import rolesTxt from './data/roles.txt';
import { domainOf, type VerifyResult } from './common.js';

const parseList = (txt: string): Set<string> =>
  new Set(
    txt
      .split(/\r?\n/)
      .map((l) => l.trim().toLowerCase())
      .filter((l) => l !== '' && !l.startsWith('#')),
  );

export const DISPOSABLE_DOMAINS: ReadonlySet<string> = parseList(disposableTxt);
export const ROLE_LOCAL_PARTS: ReadonlySet<string> = parseList(rolesTxt);

export type MxResolver = (domain: string) => Promise<{ exchange: string; priority: number }[]>;

// Pragmatic address syntax: one @, a dot-atom local part, and an LDH domain with a TLD.
const LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const LABEL = /^(?!-)[A-Za-z0-9-]{1,63}(?<!-)$/;

export function syntaxOk(email: string): boolean {
  if (email.length > 254) return false;
  const at = email.lastIndexOf('@');
  if (at <= 0 || at !== email.indexOf('@')) return false;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length > 64 || !LOCAL.test(local)) return false;
  const labels = domain.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return false;
  return /^[A-Za-z]{2,63}$/.test(labels.at(-1)!) || /^xn--[A-Za-z0-9-]+$/.test(labels.at(-1)!);
}

export function isRoleAddress(email: string): boolean {
  const local = email.slice(0, email.lastIndexOf('@')).toLowerCase().split('+')[0]!;
  return ROLE_LOCAL_PARTS.has(local);
}

export function isDisposable(email: string): boolean {
  return DISPOSABLE_DOMAINS.has(domainOf(email));
}

const NO_DOMAIN = new Set(['ENOTFOUND', 'ENODATA', 'ENONAME', 'NXDOMAIN']);

export async function checkBuiltin(email: string, resolveMx: MxResolver = (d) => dns.resolveMx(d)): Promise<VerifyResult> {
  const e = email.trim();
  if (!syntaxOk(e)) return { status: 'invalid', reason: 'bad_syntax', costMicros: 0 };
  let mx: { exchange: string }[];
  try {
    mx = await resolveMx(domainOf(e));
  } catch (err) {
    const code = (err as { code?: string }).code ?? '';
    if (NO_DOMAIN.has(code)) return { status: 'invalid', reason: 'no_mx', costMicros: 0 };
    return { status: 'unknown', reason: 'dns_error', costMicros: 0 };
  }
  // A null MX (RFC 7505: a single "." exchange) means the domain accepts no mail.
  if (mx.length === 0 || mx.every((r) => r.exchange === '' || r.exchange === '.')) {
    return { status: 'invalid', reason: 'no_mx', costMicros: 0 };
  }
  if (isDisposable(e)) return { status: 'risky', reason: 'disposable', costMicros: 0 };
  if (isRoleAddress(e)) return { status: 'risky', reason: 'role_address', costMicros: 0 };
  return { status: 'unknown', reason: 'needs_provider', costMicros: 0 };
}

export function builtinProvider(resolveMx?: MxResolver): ProviderImpl {
  return {
    async check() {
      return { ok: true };
    },
    capabilities: {
      'email.verify@1': async (_ctx, i) => checkBuiltin(i.email, resolveMx),
    },
  };
}
