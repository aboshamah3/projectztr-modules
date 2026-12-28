// Workflow rules tool (`workflow-rules`, embedded). Event rules ("when X happens and the event
// matches, do Y") plus webhooks in and out:
// - In: core ingress `POST /in/<workspace>/workflow-rules.in`, verified `hmac-sha256` with the
//   credential `workflow-rules.webhook.workflow-rules.in`; rules with trigger `webhook.in` fire.
// - Out: rules queue signed deliveries to endpoints; the `workflow-rules.deliver` job posts them
//   through the tool-local `webhook.deliver@1` capability (`ctx.fetch`, SSRF-guarded `public:*`
//   egress), retrying with backoff.
// - A rule that runs an action does so through `ctx.run`, so core's approval gate decides; the
//   tool never approves anything and never sends a message itself.
import { z } from 'zod';
import { ZtrError, defineAction, defineTool, type ActionCtx, type ToolDef } from '@ztr/sdk';
import {
  CORE_TRIGGERS,
  DELIVER_QUEUE,
  INCOMING_SECRET_NAME,
  INCOMING_SLUG,
  TRIGGERS,
  assertPublicUrl,
  endpointSecretName,
  isPath,
  RUN_ACTION_UNSUPPORTED,
} from './common.js';
import { deliverDue, fireRules, onIncoming } from './engine.js';
import { ACTIVEPIECES_ID, PROVIDER_ID, createActivepiecesProvider, createProvider } from './provider.js';
import { sqlRepo, type DeliveryRow, type EndpointRow, type RuleRow, type WorkflowRepo } from './repo.js';

export * from './common.js';
export { ACTIVEPIECES_ID, PROVIDER_ID, activepiecesBase, createActivepiecesProvider, createProvider, DELIVERY_TIMEOUT_MS } from './provider.js';
export type { DeliverInput, DeliverResult, WebhookDeliver } from './provider.js';
export { deliverDue, deliverOne, deliveryBody, fireRules, onIncoming, DELIVERED_EVENT, DELIVERY_FAILED_EVENT, FIRED_EVENT } from './engine.js';
export { sqlRepo, type WorkflowRepo } from './repo.js';

const Id = z.uuid();
const Name = z.string().trim().min(1).max(200);

export const ConditionSchema = z
  .object({
    path: z.string().refine(isPath, 'a dotted field path such as personId or data.stage'),
    op: z.enum(['eq', 'neq', 'exists', 'contains', 'in']),
    value: z.unknown().optional(),
  })
  .strict();

export const RuleSaveInput = z
  .object({
    id: Id.optional(),
    name: Name,
    enabled: z.boolean().default(true),
    trigger: z.enum(TRIGGERS),
    conditions: z.array(ConditionSchema).max(20).default([]),
    /** `webhook` posts the event to an endpoint. `run_action` is refused (RUN_ACTION_UNSUPPORTED). */
    actionType: z.enum(['webhook', 'run_action']),
    endpointId: Id.optional(),
    actionId: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/).max(200).optional(),
    /** Input of the action; strings may use `{{event.<path>}}` placeholders. */
    actionInput: z.record(z.string(), z.unknown()).default({}),
    maxRunsPerHour: z.number().int().min(1).max(1000).default(60),
  })
  .strict();

const RuleView = z.object({
  id: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  trigger: z.string(),
  conditions: z.array(z.object({ path: z.string(), op: z.string(), value: z.unknown().optional() })),
  actionType: z.enum(['webhook', 'run_action']),
  endpointId: z.string().nullable(),
  actionId: z.string().nullable(),
  actionInput: z.record(z.string(), z.unknown()).nullable(),
  maxRunsPerHour: z.number().int(),
  lastFiredAt: z.date().nullable(),
  lastOutcome: z.string().nullable(),
});
type RuleView = z.infer<typeof RuleView>;

const EndpointView = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string(),
  enabled: z.boolean(),
  /** Credential holding the signing secret; enter it with `secrets.request_link`. */
  secretCredential: z.string(),
  signingSecretSet: z.boolean(),
  createdAt: z.date(),
});

const DeliveryView = z.object({
  id: z.string(),
  endpointId: z.string(),
  ruleId: z.string().nullable(),
  eventType: z.string(),
  status: z.enum(['pending', 'delivered', 'failed']),
  attempts: z.number().int(),
  nextAttemptAt: z.date(),
  lastStatus: z.number().int().nullable(),
  lastError: z.string().nullable(),
  deliveredAt: z.date().nullable(),
  createdAt: z.date(),
});

export const RulesListInput = z.object({}).strict();
export const RulesListOutput = z.object({ rules: z.array(RuleView), triggers: z.array(z.string()) });
export const RuleSaveOutput = RuleView;
export const IdInput = z.object({ id: Id }).strict();
export const DeleteOutput = z.object({ id: z.string(), deleted: z.boolean() });
export const EndpointsListInput = z.object({}).strict();
export const EndpointsListOutput = z.object({ endpoints: z.array(EndpointView), incoming: z.object({ slug: z.string(), secretCredential: z.string() }) });
export const EndpointSaveInput = z.object({ id: Id.optional(), name: Name, url: z.string().trim().min(1).max(2000), enabled: z.boolean().default(true) }).strict();
export const EndpointSaveOutput = EndpointView;
export const EndpointTestOutput = z.object({ deliveryId: z.string(), endpointId: z.string() });
export const DeliveriesListInput = z
  .object({ endpointId: Id.optional(), status: z.enum(['pending', 'delivered', 'failed']).optional(), limit: z.number().int().min(1).max(200).default(50) })
  .strict();
export const DeliveriesListOutput = z.object({ deliveries: z.array(DeliveryView) });

const outcomeOf = (r: unknown): string | null => {
  const o = (r as { outcome?: unknown } | null)?.outcome;
  return typeof o === 'string' ? o : null;
};

function ruleView(r: RuleRow): RuleView {
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    trigger: r.trigger,
    conditions: r.conditions,
    actionType: r.action.type,
    endpointId: r.action.type === 'webhook' ? r.action.endpointId : null,
    actionId: r.action.type === 'run_action' ? r.action.actionId : null,
    actionInput: r.action.type === 'run_action' ? r.action.input : null,
    maxRunsPerHour: r.maxRunsPerHour,
    lastFiredAt: r.lastFiredAt,
    lastOutcome: outcomeOf(r.lastResult),
  };
}

async function endpointView(ctx: ActionCtx, e: EndpointRow): Promise<z.infer<typeof EndpointView>> {
  const name = endpointSecretName(e.id);
  // Only whether it is set; the value never leaves the delivery worker.
  const set = (await ctx.secrets.get(name).catch(() => null)) !== null;
  return { id: e.id, name: e.name, url: urlFor(ctx, e.url), enabled: e.enabled, secretCredential: name, signingSecretSet: set, createdAt: e.createdAt };
}

/**
 * A webhook URL often carries its own secret in the path or query (Zapier, Slack). Only an
 * owner or admin (or core itself) sees it whole; a member sees the scheme and host, the rest masked.
 */
function urlFor(ctx: ActionCtx, url: string): string {
  if (ctx.principal.kind === 'system' || ctx.principal.role === 'owner' || ctx.principal.role === 'admin') return url;
  try {
    const u = new URL(url);
    const hidden = (u.pathname !== '/' && u.pathname !== '') || u.search !== '' || u.hash !== '';
    return `${u.protocol}//${u.host}${hidden ? '/…' : ''}`;
  } catch {
    return '…';
  }
}

const deliveryView = (d: DeliveryRow): z.infer<typeof DeliveryView> => ({
  id: d.id,
  endpointId: d.endpointId,
  ruleId: d.ruleId,
  eventType: d.eventType,
  status: d.status,
  attempts: d.attempts,
  nextAttemptAt: d.nextAttemptAt,
  lastStatus: d.lastStatus,
  lastError: d.lastError,
  deliveredAt: d.deliveredAt,
  createdAt: d.createdAt,
});

export interface WorkflowOptions {
  repo?: WorkflowRepo;
}

/** A background job as core's tool runner reads it from the entry (`jobs` next to the ToolDef). */
export interface ToolJob {
  queue: string;
  everyMinutes?: number;
  singleton: boolean;
  handler(ctx: ActionCtx, payload: unknown): Promise<unknown>;
}

export function createTool(o: WorkflowOptions = {}): ToolDef & { jobs: Record<string, ToolJob> } {
  const repo = o.repo ?? sqlRepo;

  const rulesList = defineAction({
    id: 'workflow_rules.rules.list',
    version: 1,
    title: 'Workflow rules',
    description: 'Lists the workspace rules (trigger, conditions, what each does, when it last fired) and the triggers a rule can use.',
    input: RulesListInput,
    output: RulesListOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx) {
      return { rules: (await repo.listRules(ctx.tx)).map(ruleView), triggers: [...TRIGGERS] };
    },
  });

  const rulesSave = defineAction({
    id: 'workflow_rules.rules.save',
    version: 1,
    title: 'Save workflow rule',
    description:
      'Creates (no id) or updates a rule: when `trigger` fires and every condition matches, post the event, signed, to an outgoing webhook endpoint (`actionType: webhook`, `endpointId`). `actionType: run_action` is not supported yet and is refused (invalid_input, reason not_supported): rules cannot run actions.',
    input: RuleSaveInput,
    output: RuleSaveOutput,
    effects: ['write'],
    permissions: ['modules:manage'],
    idempotent: false,
    async handler(ctx, input) {
      if (input.actionType !== 'webhook') {
        throw new ZtrError('invalid_input', RUN_ACTION_UNSUPPORTED, { reason: 'not_supported', fields: ['actionType'] });
      }
      if (!input.endpointId) throw new ZtrError('invalid_input', 'a webhook rule needs endpointId');
      if (input.actionId) throw new ZtrError('invalid_input', 'a webhook rule takes no actionId');
      if (!(await repo.getEndpoint(ctx.tx, input.endpointId))) throw new ZtrError('not_found', `endpoint "${input.endpointId}" not found`);
      const action: RuleRow['action'] = { type: 'webhook', endpointId: input.endpointId };
      const saved = await repo.saveRule(ctx.tx, {
        ...(input.id !== undefined ? { id: input.id } : {}),
        name: input.name,
        enabled: input.enabled,
        trigger: input.trigger,
        conditions: input.conditions.map((c) => ({ path: c.path, op: c.op, ...(c.value !== undefined ? { value: c.value } : {}) })),
        action,
        maxRunsPerHour: input.maxRunsPerHour,
      });
      if (!saved) throw new ZtrError('not_found', `rule "${input.id}" not found`);
      return ruleView(saved);
    },
  });

  const rulesDelete = defineAction({
    id: 'workflow_rules.rules.delete',
    version: 1,
    title: 'Delete workflow rule',
    description: 'Deletes one rule. Deliveries it queued keep going.',
    input: IdInput,
    output: DeleteOutput,
    effects: ['write'],
    permissions: ['modules:manage'],
    idempotent: true,
    async handler(ctx, input) {
      return { id: input.id, deleted: await repo.deleteRule(ctx.tx, input.id) };
    },
  });

  const endpointsList = defineAction({
    id: 'workflow_rules.endpoints.list',
    version: 1,
    title: 'Webhook endpoints',
    description:
      'Lists outgoing webhook endpoints with the credential that holds each signing secret (set it with secrets.request_link) and whether it is set, plus the incoming webhook slug and its credential.',
    input: EndpointsListInput,
    output: EndpointsListOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx) {
      const eps = await repo.listEndpoints(ctx.tx);
      return {
        endpoints: await Promise.all(eps.map((e) => endpointView(ctx, e))),
        incoming: { slug: INCOMING_SLUG, secretCredential: INCOMING_SECRET_NAME },
      };
    },
  });

  const endpointsSave = defineAction({
    id: 'workflow_rules.endpoints.save',
    version: 1,
    title: 'Save webhook endpoint',
    description:
      'Creates (no id) or updates an outgoing webhook endpoint. The URL must be https to a public host (never localhost, a private, link-local or metadata address). Deliveries are signed with the secret in credential `workflow-rules.out.<id>`; nothing is sent until a human enters it via secrets.request_link.',
    input: EndpointSaveInput,
    output: EndpointSaveOutput,
    effects: ['admin'],
    permissions: ['modules:manage'],
    idempotent: false,
    async handler(ctx, input) {
      const url = assertPublicUrl(input.url).toString();
      const saved = await repo.saveEndpoint(ctx.tx, { ...(input.id !== undefined ? { id: input.id } : {}), name: input.name, url, enabled: input.enabled });
      if (!saved) throw new ZtrError('not_found', `endpoint "${input.id}" not found`);
      return endpointView(ctx, saved);
    },
  });

  const endpointsDelete = defineAction({
    id: 'workflow_rules.endpoints.delete',
    version: 1,
    title: 'Delete webhook endpoint',
    description: 'Deletes an outgoing endpoint and its deliveries; webhook rules that used it stop sending.',
    input: IdInput,
    output: DeleteOutput,
    effects: ['admin'],
    permissions: ['modules:manage'],
    idempotent: true,
    async handler(ctx, input) {
      return { id: input.id, deleted: await repo.deleteEndpoint(ctx.tx, input.id) };
    },
  });

  const endpointsTest = defineAction({
    id: 'workflow_rules.endpoints.test',
    version: 1,
    title: 'Send test webhook',
    description: 'Queues one signed `workflow_rules.test` delivery (no personal data) to the endpoint; see workflow_rules.deliveries.list for the result.',
    input: IdInput,
    output: EndpointTestOutput,
    effects: ['write'],
    permissions: ['modules:manage'],
    idempotent: false,
    async handler(ctx, input) {
      const ep = await repo.getEndpoint(ctx.tx, input.id);
      if (!ep) throw new ZtrError('not_found', `endpoint "${input.id}" not found`);
      const now = ctx.now();
      const deliveryId = await repo.insertDelivery(ctx.tx, {
        endpointId: ep.id,
        ruleId: null,
        eventType: 'workflow_rules.test',
        personId: null,
        payload: { test: true, sentAt: now.toISOString() },
        now,
      });
      await ctx.enqueue(DELIVER_QUEUE, {}).catch(() => {});
      return { deliveryId, endpointId: ep.id };
    },
  });

  const deliveriesList = defineAction({
    id: 'workflow_rules.deliveries.list',
    version: 1,
    title: 'Webhook deliveries',
    description: 'Lists outgoing webhook deliveries, newest first, with status, attempts, last HTTP status and next retry.',
    input: DeliveriesListInput,
    output: DeliveriesListOutput,
    effects: ['read'],
    permissions: ['modules:read'],
    idempotent: true,
    async handler(ctx, input) {
      return { deliveries: (await repo.listDeliveries(ctx.tx, input)).map(deliveryView) };
    },
  });

  const subscribers: NonNullable<ToolDef['subscribers']> = {
    'webhook.received': async (ctx, ev) => {
      await onIncoming(ctx, repo, ev.payload);
    },
  };
  for (const t of CORE_TRIGGERS) {
    subscribers[t] = async (ctx, ev) => {
      await fireRules(ctx, repo, t, ev.payload);
    };
  }

  const jobs: Record<string, ToolJob> = {
    [DELIVER_QUEUE]: {
      queue: DELIVER_QUEUE,
      everyMinutes: 1,
      singleton: true,
      handler: async (ctx) => {
        const r = await deliverDue(ctx, repo);
        return { attempted: r.length };
      },
    },
  };

  return Object.assign(
    defineTool({
      actions: [rulesList, rulesSave, rulesDelete, endpointsList, endpointsSave, endpointsDelete, endpointsTest, deliveriesList],
      providers: { [PROVIDER_ID]: createProvider(), [ACTIVEPIECES_ID]: createActivepiecesProvider() },
      subscribers,
      async exportPerson(ctx, personId) {
        return { deliveries: (await repo.deliveriesForPerson(ctx.tx, personId)).map((d) => ({ ...deliveryView(d), payload: d.payload })) };
      },
      // Returns the deleted row count; the loader records it in the erasure receipt.
      async purgePerson(ctx, personId) {
        return (await repo.purgePerson(ctx.tx, personId)) as unknown as void;
      },
    }),
    { jobs },
  );
}

export default createTool();
