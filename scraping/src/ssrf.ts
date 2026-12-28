// SSRF guard of the scraping tool. Core's `ctx.fetch` for a `public:*` provider already resolves
// every hop and refuses private addresses (apps/core/src/tools/egress.ts); this tool checks
// again, before any request, on the URL it is about to fetch and on every redirect target, so a
// page can never steer the scraper at the host it runs on or the private network around it.
import { isIP } from 'node:net';
import { ZtrError } from '@ztr/sdk';

/** Host names that always mean "this machine" or a private name space. */
const BLOCKED_NAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback', 'metadata.google.internal']);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

function ipv4Octets(ip: string): number[] {
  return ip.split('.').map((x) => Number(x));
}

/** Private, loopback, link-local, CGNAT, multicast, reserved and other non-public IPv4 blocks. */
export function isBlockedIPv4(ip: string): boolean {
  const [a = 0, b = 0, c = 0] = ipv4Octets(ip);
  if (a === 0) return true; // 0.0.0.0/8 "this network"
  if (a === 10) return true; // 10/8 private
  if (a === 127) return true; // loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  if (a === 169 && b === 254) return true; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12 private
  if (a === 192 && b === 168) return true; // 192.168/16 private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol assignments, TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

function expandIPv6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  // Embedded IPv4 tail (::ffff:1.2.3.4).
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const [a = 0, b = 0, c = 0, d = 0] = ipv4Octets(v4[1]!);
    s = `${s.slice(0, -v4[1]!.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return null;
  const parts = [...head, ...Array<string>(fill).fill('0'), ...tail].map((h) => Number.parseInt(h || '0', 16));
  if (parts.length !== 8 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  return parts;
}

/** Loopback, unspecified, unique-local, link-local, multicast, and IPv4 blocks mapped into IPv6. */
export function isBlockedIPv6(ip: string): boolean {
  const p = expandIPv6(ip);
  if (!p) return true; // unparsable: refuse
  const [p0 = 0, p1 = 0, , , , p5 = 0, p6 = 0, p7 = 0] = p;
  const zeroTo = (n: number) => p.slice(0, n).every((x) => x === 0);
  if (zeroTo(7) && (p7 === 0 || p7 === 1)) return true; // :: and ::1
  if ((p0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((p0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((p0 & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((p0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (p0 === 0x2001 && p1 === 0x0db8) return true; // documentation
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  if (zeroTo(5) && p5 === 0xffff) return isBlockedIPv4(v4(p6, p7)); // ::ffff:a.b.c.d mapped
  if (zeroTo(6)) return isBlockedIPv4(v4(p6, p7)); // ::a.b.c.d compatible
  if (p0 === 0x64 && p1 === 0xff9b && p.slice(2, 6).every((x) => x === 0)) return isBlockedIPv4(v4(p6, p7)); // NAT64
  if (p0 === 0x2002) return isBlockedIPv4(v4(p1, p.at(2) ?? 0)); // 6to4
  return false;
}

/** True when a URL host (name or IP literal, brackets allowed) must never be fetched. */
export function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === '') return true;
  const kind = isIP(h);
  if (kind === 4) return isBlockedIPv4(h);
  if (kind === 6) return isBlockedIPv6(h);
  if (BLOCKED_NAMES.has(h)) return true;
  if (BLOCKED_SUFFIXES.some((s) => h.endsWith(s))) return true;
  // A bare label (no dot) resolves through the local search domain: refuse it.
  if (!h.includes('.')) return true;
  return false;
}

/**
 * Parses and vets a URL the scraper is about to fetch: http or https only, no credentials in the
 * URL, no private, loopback or link-local host. Throws `forbidden` (or `invalid_input` for a URL
 * that does not parse); the message names the host, never the full URL.
 */
export function assertPublicUrl(raw: string | URL, base?: URL): URL {
  let url: URL;
  try {
    url = raw instanceof URL ? new URL(raw.href) : new URL(raw, base);
  } catch {
    throw new ZtrError('invalid_input', 'not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ZtrError('forbidden', `refusing to fetch a ${url.protocol.replace(/:$/, '')} URL: only http and https`, { reason: 'scheme' });
  }
  if (url.username || url.password) {
    throw new ZtrError('forbidden', 'refusing to fetch a URL that carries credentials', { reason: 'credentials' });
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHost(host)) {
    throw new ZtrError('forbidden', `refusing to fetch ${host}: private, loopback or link-local address`, { reason: 'private_address', host });
  }
  url.hash = '';
  return url;
}
