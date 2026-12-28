// Shared pieces of the workflow-rules tool: the trigger catalogue, the outgoing URL guard,
// webhook signing, the retry schedule, rule conditions and input templates.
import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { ZtrError } from '@ztr/sdk';

export const TOOL_ID = 'workflow-rules';
/** The tool-local capability its providers implement: one signed POST to a public URL. */
export const DELIVER_CAPABILITY = 'webhook.deliver@1';
/** Incoming webhook slug (core ingress, `hmac-sha256` over the raw body). */
export const INCOMING_SLUG = 'workflow-rules.in';
/** Trigger name of rules that fire on a signed incoming webhook. */
export const INCOMING_TRIGGER = 'webhook.in';
/** Background job queue that delivers due outgoing webhooks (every minute, one per workspace). */
export const DELIVER_QUEUE = 'workflow-rules.deliver';

/** Core events a rule can fire on (each is consumed by a subscriber), plus `webhook.in`. */
export const CORE_TRIGGERS = [
  'person.created',
  'person.updated',
  'reply.received',
  'enquiry.received',
  'deal.created',
  'deal.moved',
  'deal.won',
  'enrollment.created',
  'enrollment.completed',
  'enrollment.exited',
  'message.bounced',
  'import.completed',
] as const;
export const TRIGGERS = [...CORE_TRIGGERS, INCOMING_TRIGGER] as const;
export type Trigger = (typeof TRIGGERS)[number];

/** Credential holding an outgoing endpoint's signing secret (entered by a human via `secrets.request_link`). */
export const endpointSecretName = (endpointId: string) => `${TOOL_ID}.out.${endpointId}`;
/** Credential holding the incoming webhook secret (core reads it as `<toolId>.webhook.<slug>`). */
export const INCOMING_SECRET_NAME = `${TOOL_ID}.webhook.${INCOMING_SLUG}`;

// ---- outgoing URL guard ----------------------------------------------------------------------------
// The first line of defence; core's `public:*` egress re-checks every hop, resolves DNS once and
// connects to the checked address (no rebinding). Deliveries never follow redirects.

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan', '.intranet', '.corp'];

function ipv4Blocked(a: string): boolean {
  const p = a.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [x, y] = p as [number, number, number, number];
  return (
    x === 0 ||
    x === 10 ||
    x === 127 ||
    (x === 100 && y >= 64 && y <= 127) ||
    (x === 169 && y === 254) ||
    (x === 172 && y >= 16 && y <= 31) ||
    (x === 192 && y === 0) ||
    (x === 192 && y === 168) ||
    (x === 198 && (y === 18 || y === 19)) ||
    x >= 224
  );
}

/** True for loopback, private, link-local, CGNAT, multicast, reserved and metadata addresses. */
export function isPrivateAddress(address: string): boolean {
  const a = address.replace(/^\[|\]$/g, '').toLowerCase();
  const fam = isIP(a);
  if (fam === 4) return ipv4Blocked(a);
  if (fam !== 6) return true;
  if (a === '::' || a === '::1') return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return ipv4Blocked(mapped[1]!);
  if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(a)) return true;
  const first = parseInt(a.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  if (a.startsWith('64:ff9b:') || a.startsWith('2001:db8:') || a.startsWith('100::')) return true;
  return false;
}

/**
 * Parses an outgoing webhook URL and refuses anything that is not https to a public host name or
 * public IP: no credentials in the URL, no localhost, no single-label or internal names, no
 * private, loopback, link-local or metadata address.
 */
export function assertPublicUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ZtrError('invalid_input', 'the webhook URL is not a valid URL', { reason: 'invalid_url' });
  }
  const refuse = (why: string) => new ZtrError('invalid_input', `the webhook URL ${why}`, { reason: 'private_target' });
  if (u.protocol !== 'https:') throw new ZtrError('invalid_input', 'the webhook URL must start with https://', { reason: 'invalid_url' });
  if (u.username || u.password) throw refuse('must not carry a user name or password');
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host) throw refuse('has no host');
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw refuse('points at a private or reserved address');
  } else {
    if (host === 'localhost' || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) throw refuse('points at a local or internal host');
    if (!host.includes('.')) throw refuse('needs a public host name');
    // Hex/octal/decimal-encoded IPv4 forms (`0x7f.1`, `2130706433`) are normalised by URL; anything
    // left that is all digits and dots is not a real name.
    if (/^[0-9.]+$/.test(host)) throw refuse('points at a private or reserved address');
  }
  return u;
}

// ---- signing -----------------------------------------------------------------------------------------

/**
 * Signature headers of one delivery. `x-webhook-signature` is `sha256=<hex>` HMAC of the raw body
 * (what core's `hmac-sha256` ingress verifier accepts); `x-ztr-signature` adds replay protection:
 * `t=<unix seconds>,v1=<hex HMAC of "<t>.<body>">`.
 */
export function signatureHeaders(secret: string, body: string, at: Date): Record<string, string> {
  const t = Math.floor(at.getTime() / 1000);
  const bodySig = createHmac('sha256', secret).update(body, 'utf8').digest('hex');
  const v1 = createHmac('sha256', secret).update(`${t}.${body}`, 'utf8').digest('hex');
  return { 'x-webhook-signature': `sha256=${bodySig}`, 'x-ztr-signature': `t=${t},v1=${v1}` };
}

// ---- retry schedule ------------------------------------------------------------------------------------

export const MAX_ATTEMPTS = 8;
export const BASE_DELAY_S = 60;
export const MAX_DELAY_S = 6 * 3600;

/** Seconds to wait after failed attempt `attempt` (1-based): 1, 2, 4, 8 ... minutes, at most 6 h. */
export function backoffSeconds(attempt: number, retryAfterSeconds?: number | null): number {
  const exp = Math.min(MAX_DELAY_S, BASE_DELAY_S * 2 ** Math.max(0, attempt - 1));
  if (retryAfterSeconds !== undefined && retryAfterSeconds !== null && Number.isFinite(retryAfterSeconds)) {
    return Math.min(MAX_DELAY_S, Math.max(exp, Math.ceil(retryAfterSeconds)));
  }
  return exp;
}

/** `Retry-After` as seconds (delta or HTTP date), or null. */
export function parseRetryAfter(v: string | null, now: Date): number | null {
  if (!v) return null;
  const s = v.trim();
  if (/^\d+$/.test(s)) return Number(s);
  const d = Date.parse(s);
  return Number.isFinite(d) ? Math.max(0, Math.round((d - now.getTime()) / 1000)) : null;
}

/** HTTP statuses worth another attempt. */
export const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

// ---- conditions and templates ------------------------------------------------------------------------

export type ConditionOp = 'eq' | 'neq' | 'exists' | 'contains' | 'in';
export interface Condition {
  path: string;
  op: ConditionOp;
  value?: unknown;
}

const PATH_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;
export const isPath = (p: string) => PATH_RE.test(p) && p.length <= 200;

/** Reads `a.b.c` from an object; never walks prototypes. */
export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const k of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, k)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

export function matches(conditions: readonly Condition[], payload: unknown): boolean {
  return conditions.every((c) => {
    const v = getPath(payload, c.path);
    switch (c.op) {
      case 'exists':
        return v !== undefined && v !== null;
      case 'eq':
        return v === c.value;
      case 'neq':
        return v !== c.value;
      case 'contains':
        return typeof v === 'string' && typeof c.value === 'string' ? v.includes(c.value) : Array.isArray(v) && v.includes(c.value);
      case 'in':
        return Array.isArray(c.value) && c.value.includes(v);
      default:
        return false;
    }
  });
}

const WHOLE = /^\{\{\s*(event(?:\.[A-Za-z0-9_]+)*)\s*\}\}$/;
const INLINE = /\{\{\s*(event(?:\.[A-Za-z0-9_]+)*)\s*\}\}/g;

/**
 * Fills `{{event.path}}` placeholders of a rule's action input from the event payload. A string
 * that is only a placeholder takes the value as is (ids, numbers); inline placeholders are text.
 */
export function render(template: unknown, payload: unknown): unknown {
  const val = (ref: string) => (ref === 'event' ? payload : getPath(payload, ref.slice('event.'.length)));
  if (typeof template === 'string') {
    const whole = WHOLE.exec(template);
    if (whole) return val(whole[1]!) ?? null;
    return template.replace(INLINE, (_m, ref: string) => {
      const v = val(ref);
      return v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    });
  }
  if (Array.isArray(template)) return template.map((x) => render(x, payload));
  if (template && typeof template === 'object') {
    return Object.fromEntries(Object.entries(template as Record<string, unknown>).map(([k, v]) => [k, render(v, payload)]));
  }
  return template;
}

/**
 * `run_action` rules are not supported: subscribers run as the tool's system principal with no
 * permissions, so core's `authorize` refuses every gated action before an approval could be
 * created. Until core offers a seam (a rule running for a delegated human, or a tool request for
 * approval), rules only deliver webhooks. Saving a `run_action` rule is refused, and one stored
 * earlier is refused at fire time without running anything.
 */
export const RUN_ACTION_UNSUPPORTED =
  'run_action rules are not supported yet: rules can only deliver signed webhooks (an action run by a rule cannot reach the approval gate)';
