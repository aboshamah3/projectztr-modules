// The rule engine and the delivery worker.
//
// Firing: a core event (or a signed incoming webhook) is matched against the workspace's enabled
// rules for that trigger. A matching rule queues an outgoing webhook delivery. Rules never run
// actions: a `run_action` rule (only possible from a row stored before it was refused at save) is
// recorded as refused (`not_supported`) and nothing runs (see RUN_ACTION_UNSUPPORTED). The engine
// never calls `ctx.run`, never approves and never asks for a transport.
//
// Delivering: the `workflow-rules.deliver` job takes due deliveries, signs each body with the
// endpoint's secret (a credential) and posts it through the `webhook.deliver@1` capability
// (`ctx.fetch`, `public:*` egress). 2xx is delivered; 408/425/429/5xx and network errors are
// retried with exponential backoff (honouring Retry-After) up to MAX_ATTEMPTS; a redirect, another
// 4xx or an egress refusal (private address, rebinding) fails at once.
import type { ActionCtx } from '@ztr/sdk';
import {
  DELIVER_CAPABILITY,
  DELIVER_QUEUE,
  INCOMING_SLUG,
  INCOMING_TRIGGER,
  MAX_ATTEMPTS,
  RETRY_STATUS,
  backoffSeconds,
  endpointSecretName,
  matches,
  signatureHeaders,
} from './common.js';
import type { DeliverInput, DeliverResult } from './provider.js';
import type { DeliveryRow, RuleRow, WorkflowRepo } from './repo.js';

export const FIRED_EVENT = 'workflow_rules.fired';
export const DELIVERED_EVENT = 'workflow_rules.delivered';
export const DELIVERY_FAILED_EVENT = 'workflow_rules.delivery_failed';

export type RuleOutcome =
  | { ruleId: string; outcome: 'queued'; deliveryId: string }
  | { ruleId: string; outcome: 'done' }
  | { ruleId: string; outcome: 'refused' | 'failed' | 'skipped'; reason: string };

const codeOf = (err: unknown) => String((err as { code?: unknown } | null)?.code ?? 'error');
const personOf = (payload: unknown): string | null => {
  const v = (payload as { personId?: unknown } | null)?.personId;
  return typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v) ? v : null;
};

async function runRule(ctx: ActionCtx, repo: WorkflowRepo, rule: RuleRow, trigger: string, payload: unknown): Promise<RuleOutcome> {
  const now = ctx.now();
  if (!(await repo.takeRun(ctx.tx, rule.id, now))) return { ruleId: rule.id, outcome: 'skipped', reason: 'hourly_limit' };
  if (rule.action.type === 'webhook') {
    if (!rule.action.endpointId) return { ruleId: rule.id, outcome: 'skipped', reason: 'endpoint_deleted' };
    const deliveryId = await repo.insertDelivery(ctx.tx, {
      endpointId: rule.action.endpointId,
      ruleId: rule.id,
      eventType: trigger,
      personId: personOf(payload),
      payload,
      now,
    });
    return { ruleId: rule.id, outcome: 'queued', deliveryId };
  }
  // Rules never run actions (RUN_ACTION_UNSUPPORTED): nothing reaches ctx.run.
  return { ruleId: rule.id, outcome: 'refused', reason: 'not_supported' };
}

/** Runs every enabled rule for `trigger` whose conditions match. Never throws for a single rule. */
export async function fireRules(ctx: ActionCtx, repo: WorkflowRepo, trigger: string, payload: unknown): Promise<RuleOutcome[]> {
  const rules = await repo.enabledRules(ctx.tx, trigger);
  const out: RuleOutcome[] = [];
  let queued = false;
  for (const rule of rules) {
    if (!matches(rule.conditions, payload)) continue;
    let r: RuleOutcome;
    try {
      r = await runRule(ctx, repo, rule, trigger, payload);
    } catch (err) {
      r = { ruleId: rule.id, outcome: 'failed', reason: codeOf(err) };
    }
    out.push(r);
    if (r.outcome === 'queued') queued = true;
    await repo.recordResult(ctx.tx, rule.id, ctx.now(), r).catch(() => {});
    await ctx.emit(FIRED_EVENT, { trigger, ...r }).catch(() => {});
  }
  // Prompt delivery; the every-minute schedule picks the rows up anyway.
  if (queued) await ctx.enqueue(DELIVER_QUEUE, {}).catch(() => {});
  return out;
}

/**
 * `webhook.received` for this tool's slug: core verified the hmac-sha256 signature before it
 * stored the receipt. The body must be JSON `{ "event": "<name>", "data": { ... } }`; rules with
 * trigger `webhook.in` see `{ event, data }`. Anything else is ignored.
 */
export async function onIncoming(ctx: ActionCtx, repo: WorkflowRepo, payload: unknown): Promise<RuleOutcome[] | null> {
  const p = payload as { receiptId?: unknown; slug?: unknown } | null;
  if (p?.slug !== INCOMING_SLUG || typeof p.receiptId !== 'string') return null;
  const raw = await repo.receiptBody(ctx.tx, p.receiptId);
  if (!raw) return null;
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(raw).toString('utf8'));
  } catch {
    return null;
  }
  const b = body as { event?: unknown; data?: unknown } | null;
  if (!b || typeof b !== 'object' || typeof b.event !== 'string' || b.event.length === 0 || b.event.length > 100) return null;
  const data = b.data && typeof b.data === 'object' && !Array.isArray(b.data) ? b.data : {};
  return fireRules(ctx, repo, INCOMING_TRIGGER, { event: b.event, data, receiptId: p.receiptId });
}

type Deliver = (ctx: unknown, i: DeliverInput) => Promise<DeliverResult>;

export interface DeliveryOutcome {
  id: string;
  status: 'delivered' | 'retry' | 'failed';
  httpStatus: number | null;
  reason: string | null;
}

/** The JSON body that is signed and sent. */
export function deliveryBody(d: Pick<DeliveryRow, 'id' | 'eventType' | 'payload' | 'createdAt'>): string {
  return JSON.stringify({ id: d.id, event: d.eventType, createdAt: d.createdAt.toISOString(), data: d.payload });
}

/** One attempt of one delivery; updates its row. */
export async function deliverOne(ctx: ActionCtx, repo: WorkflowRepo, d: DeliveryRow, getDeliver: () => Promise<Deliver>): Promise<DeliveryOutcome> {
  const now = ctx.now();
  const attempts = d.attempts + 1;
  const finish = async (status: 'delivered' | 'retry' | 'failed', httpStatus: number | null, reason: string | null, retryAfter?: number | null) => {
    const giveUp = status === 'retry' && attempts >= MAX_ATTEMPTS;
    const final = giveUp ? 'failed' : status;
    const next = final === 'retry' ? new Date(now.getTime() + backoffSeconds(attempts, retryAfter) * 1000) : now;
    await repo.updateDelivery(ctx.tx, d.id, {
      status: final === 'retry' ? 'pending' : final,
      attempts,
      nextAttemptAt: next,
      lastStatus: httpStatus,
      lastError: giveUp ? `gave up after ${attempts} attempts: ${reason ?? 'error'}` : reason,
      deliveredAt: final === 'delivered' ? now : null,
      now,
    });
    if (final === 'delivered') await ctx.emit(DELIVERED_EVENT, { deliveryId: d.id, endpointId: d.endpointId, attempts }).catch(() => {});
    if (final === 'failed') await ctx.emit(DELIVERY_FAILED_EVENT, { deliveryId: d.id, endpointId: d.endpointId, attempts, reason }).catch(() => {});
    return { id: d.id, status: final, httpStatus, reason };
  };

  const ep = await repo.getEndpoint(ctx.tx, d.endpointId);
  if (!ep) return finish('failed', null, 'endpoint_deleted');
  if (!ep.enabled) return finish('failed', null, 'endpoint_disabled');
  const secret = await ctx.secrets.get(endpointSecretName(ep.id));
  // Never sent unsigned: wait (with backoff) for a human to enter the signing secret.
  if (!secret) return finish('retry', null, 'no_signing_secret');
  const body = deliveryBody(d);
  const headers = {
    ...signatureHeaders(secret, body, now),
    'x-ztr-event': d.eventType,
    'x-ztr-delivery': d.id,
    'webhook-id': d.id,
    'x-ztr-attempt': String(attempts),
  };
  let res: DeliverResult;
  try {
    res = await (await getDeliver())(undefined, { url: ep.url, body, headers });
  } catch (err) {
    const code = codeOf(err);
    if (code === 'forbidden' || code === 'invalid_input') return finish('failed', null, 'blocked_target');
    return finish('retry', null, code === 'needs_key' ? 'needs_key' : 'unreachable');
  }
  if (res.status >= 200 && res.status < 300) return finish('delivered', res.status, null);
  if (res.status >= 300 && res.status < 400) return finish('failed', res.status, 'redirect_refused');
  if (RETRY_STATUS.has(res.status)) return finish('retry', res.status, `http_${res.status}`, res.retryAfterSeconds);
  return finish('failed', res.status, `http_${res.status}`);
}

/** Deliveries one job run handles at most (each attempt times out after 10 s). */
export const DELIVER_BATCH = 20;

/** The job body: every due delivery (rows locked with `skip locked`), oldest first. */
export async function deliverDue(ctx: ActionCtx, repo: WorkflowRepo): Promise<DeliveryOutcome[]> {
  let cached: Deliver | undefined;
  const getDeliver = async () => (cached ??= (await ctx.capability(DELIVER_CAPABILITY as never)) as unknown as Deliver);
  const out: DeliveryOutcome[] = [];
  for (const d of await repo.dueDeliveries(ctx.tx, ctx.now(), DELIVER_BATCH)) out.push(await deliverOne(ctx, repo, d, getDeliver));
  return out;
}
