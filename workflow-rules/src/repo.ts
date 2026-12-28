// Database access of the workflow-rules tool. Tool code runs on the action's (or job's)
// ztr_app transaction, so RLS scopes every statement to the workspace.
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import type { Condition } from './common.js';

export interface EndpointRow {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  createdAt: Date;
}

export type RuleAction =
  | { type: 'webhook'; endpointId: string | null }
  | { type: 'run_action'; actionId: string; input: Record<string, unknown> };

export interface RuleRow {
  id: string;
  name: string;
  enabled: boolean;
  trigger: string;
  conditions: Condition[];
  action: RuleAction;
  maxRunsPerHour: number;
  lastFiredAt: Date | null;
  lastResult: unknown;
}

export type DeliveryStatus = 'pending' | 'delivered' | 'failed';
export interface DeliveryRow {
  id: string;
  endpointId: string;
  ruleId: string | null;
  eventType: string;
  personId: string | null;
  payload: unknown;
  status: DeliveryStatus;
  attempts: number;
  nextAttemptAt: Date;
  lastStatus: number | null;
  lastError: string | null;
  deliveredAt: Date | null;
  createdAt: Date;
}

export interface RuleInput {
  name: string;
  enabled: boolean;
  trigger: string;
  conditions: Condition[];
  action: RuleAction;
  maxRunsPerHour: number;
}

export interface WorkflowRepo {
  listEndpoints(tx: Tx): Promise<EndpointRow[]>;
  getEndpoint(tx: Tx, id: string): Promise<EndpointRow | null>;
  saveEndpoint(tx: Tx, e: { id?: string | undefined; name: string; url: string; enabled: boolean }): Promise<EndpointRow | null>;
  deleteEndpoint(tx: Tx, id: string): Promise<boolean>;
  listRules(tx: Tx): Promise<RuleRow[]>;
  enabledRules(tx: Tx, trigger: string): Promise<RuleRow[]>;
  saveRule(tx: Tx, r: RuleInput & { id?: string | undefined }): Promise<RuleRow | null>;
  deleteRule(tx: Tx, id: string): Promise<boolean>;
  /** Counts one run in the rule's hourly window; false (nothing counted) when the window is full. */
  takeRun(tx: Tx, ruleId: string, now: Date): Promise<boolean>;
  recordResult(tx: Tx, ruleId: string, now: Date, result: unknown): Promise<void>;
  insertDelivery(
    tx: Tx,
    d: { endpointId: string; ruleId: string | null; eventType: string; personId: string | null; payload: unknown; now: Date },
  ): Promise<string>;
  /** Due pending deliveries, oldest first, locked for this job (`skip locked`). */
  dueDeliveries(tx: Tx, now: Date, limit: number): Promise<DeliveryRow[]>;
  updateDelivery(
    tx: Tx,
    id: string,
    u: { status: DeliveryStatus; attempts: number; nextAttemptAt: Date; lastStatus: number | null; lastError: string | null; deliveredAt: Date | null; now: Date },
  ): Promise<void>;
  listDeliveries(tx: Tx, q: { endpointId?: string | undefined; status?: DeliveryStatus | undefined; limit: number }): Promise<DeliveryRow[]>;
  /** Raw body of a stored core webhook receipt (RLS: this workspace only). */
  receiptBody(tx: Tx, receiptId: string): Promise<Uint8Array | null>;
  deliveriesForPerson(tx: Tx, personId: string): Promise<DeliveryRow[]>;
  purgePerson(tx: Tx, personId: string): Promise<number>;
}

type Rows<T> = { rows: T[]; rowCount?: number | null };
const exec = <T>(tx: Tx, q: SQL) => tx.execute(q) as unknown as Promise<Rows<T>>;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const date = (v: Date | string) => new Date(v);
const dateOrNull = (v: Date | string | null) => (v === null ? null : new Date(v));
const json = (v: unknown) => JSON.stringify(v);

type EndpointDb = { id: string; name: string; url: string; enabled: boolean; created_at: Date | string };
const endpointOf = (r: EndpointDb): EndpointRow => ({ id: r.id, name: r.name, url: r.url, enabled: r.enabled, createdAt: date(r.created_at) });

type RuleDb = {
  id: string;
  name: string;
  enabled: boolean;
  trigger: string;
  conditions: Condition[];
  action_type: 'webhook' | 'run_action';
  endpoint_id: string | null;
  action_id: string | null;
  action_input: Record<string, unknown> | null;
  max_runs_per_hour: number;
  last_fired_at: Date | string | null;
  last_result: unknown;
};
const ruleOf = (r: RuleDb): RuleRow => ({
  id: r.id,
  name: r.name,
  enabled: r.enabled,
  trigger: r.trigger,
  conditions: r.conditions ?? [],
  action:
    r.action_type === 'webhook'
      ? { type: 'webhook', endpointId: r.endpoint_id }
      : { type: 'run_action', actionId: r.action_id ?? '', input: r.action_input ?? {} },
  maxRunsPerHour: r.max_runs_per_hour,
  lastFiredAt: dateOrNull(r.last_fired_at),
  lastResult: r.last_result ?? null,
});
const RULE_COLS = sql`id, name, enabled, trigger, conditions, action_type, endpoint_id, action_id, action_input, max_runs_per_hour, last_fired_at, last_result`;

type DeliveryDb = {
  id: string;
  endpoint_id: string;
  rule_id: string | null;
  event_type: string;
  person_id: string | null;
  payload: unknown;
  status: DeliveryStatus;
  attempts: number;
  next_attempt_at: Date | string;
  last_status: number | null;
  last_error: string | null;
  delivered_at: Date | string | null;
  created_at: Date | string;
};
const deliveryOf = (r: DeliveryDb): DeliveryRow => ({
  id: r.id,
  endpointId: r.endpoint_id,
  ruleId: r.rule_id,
  eventType: r.event_type,
  personId: r.person_id,
  payload: r.payload,
  status: r.status,
  attempts: r.attempts,
  nextAttemptAt: date(r.next_attempt_at),
  lastStatus: r.last_status,
  lastError: r.last_error,
  deliveredAt: dateOrNull(r.delivered_at),
  createdAt: date(r.created_at),
});
const DELIVERY_COLS = sql`id, endpoint_id, rule_id, event_type, person_id, payload, status, attempts, next_attempt_at, last_status, last_error, delivered_at, created_at`;

export const sqlRepo: WorkflowRepo = {
  async listEndpoints(tx) {
    const r = await exec<EndpointDb>(tx, sql`select id, name, url, enabled, created_at from tool_workflow_rules.endpoint order by created_at desc, id limit 500`);
    return r.rows.map(endpointOf);
  },
  async getEndpoint(tx, id) {
    if (!UUID_RE.test(id)) return null;
    const r = await exec<EndpointDb>(tx, sql`select id, name, url, enabled, created_at from tool_workflow_rules.endpoint where id = ${id}::uuid`);
    return r.rows[0] ? endpointOf(r.rows[0]) : null;
  },
  async saveEndpoint(tx, e) {
    if (e.id !== undefined) {
      if (!UUID_RE.test(e.id)) return null;
      const r = await exec<EndpointDb>(tx, sql`
        update tool_workflow_rules.endpoint set name = ${e.name}, url = ${e.url}, enabled = ${e.enabled}, updated_at = now()
         where id = ${e.id}::uuid returning id, name, url, enabled, created_at`);
      return r.rows[0] ? endpointOf(r.rows[0]) : null;
    }
    const r = await exec<EndpointDb>(tx, sql`
      insert into tool_workflow_rules.endpoint (workspace_id, name, url, enabled)
      values (current_setting('app.workspace_id'), ${e.name}, ${e.url}, ${e.enabled})
      returning id, name, url, enabled, created_at`);
    return endpointOf(r.rows[0]!);
  },
  async deleteEndpoint(tx, id) {
    if (!UUID_RE.test(id)) return false;
    const r = await exec<{ id: string }>(tx, sql`delete from tool_workflow_rules.endpoint where id = ${id}::uuid returning id`);
    return r.rows.length > 0;
  },
  async listRules(tx) {
    const r = await exec<RuleDb>(tx, sql`select ${RULE_COLS} from tool_workflow_rules.rule order by created_at desc, id limit 500`);
    return r.rows.map(ruleOf);
  },
  async enabledRules(tx, trigger) {
    const r = await exec<RuleDb>(tx, sql`select ${RULE_COLS} from tool_workflow_rules.rule where enabled and trigger = ${trigger} order by created_at, id limit 200`);
    return r.rows.map(ruleOf);
  },
  async saveRule(tx, x) {
    const endpointId = x.action.type === 'webhook' ? x.action.endpointId : null;
    const actionId = x.action.type === 'run_action' ? x.action.actionId : null;
    const actionInput = x.action.type === 'run_action' ? json(x.action.input) : null;
    if (x.id !== undefined) {
      if (!UUID_RE.test(x.id)) return null;
      const r = await exec<RuleDb>(tx, sql`
        update tool_workflow_rules.rule
           set name = ${x.name}, enabled = ${x.enabled}, trigger = ${x.trigger}, conditions = ${json(x.conditions)}::jsonb,
               action_type = ${x.action.type}, endpoint_id = ${endpointId}::uuid, action_id = ${actionId},
               action_input = ${actionInput}::jsonb, max_runs_per_hour = ${x.maxRunsPerHour}, updated_at = now()
         where id = ${x.id}::uuid returning ${RULE_COLS}`);
      return r.rows[0] ? ruleOf(r.rows[0]) : null;
    }
    const r = await exec<RuleDb>(tx, sql`
      insert into tool_workflow_rules.rule (workspace_id, name, enabled, trigger, conditions, action_type, endpoint_id, action_id, action_input, max_runs_per_hour)
      values (current_setting('app.workspace_id'), ${x.name}, ${x.enabled}, ${x.trigger}, ${json(x.conditions)}::jsonb, ${x.action.type},
              ${endpointId}::uuid, ${actionId}, ${actionInput}::jsonb, ${x.maxRunsPerHour})
      returning ${RULE_COLS}`);
    return ruleOf(r.rows[0]!);
  },
  async deleteRule(tx, id) {
    if (!UUID_RE.test(id)) return false;
    const r = await exec<{ id: string }>(tx, sql`delete from tool_workflow_rules.rule where id = ${id}::uuid returning id`);
    return r.rows.length > 0;
  },
  async takeRun(tx, ruleId, now) {
    const r = await exec<{ id: string }>(tx, sql`
      update tool_workflow_rules.rule
         set window_start = case when window_start is null or window_start <= ${now}::timestamptz - interval '1 hour' then ${now}::timestamptz else window_start end,
             window_count = case when window_start is null or window_start <= ${now}::timestamptz - interval '1 hour' then 1 else window_count + 1 end
       where id = ${ruleId}::uuid
         and (window_start is null or window_start <= ${now}::timestamptz - interval '1 hour' or window_count < max_runs_per_hour)
      returning id`);
    return r.rows.length > 0;
  },
  async recordResult(tx, ruleId, now, result) {
    await exec(tx, sql`update tool_workflow_rules.rule set last_fired_at = ${now}, last_result = ${json(result)}::jsonb where id = ${ruleId}::uuid`);
  },
  async insertDelivery(tx, d) {
    const r = await exec<{ id: string }>(tx, sql`
      insert into tool_workflow_rules.delivery (workspace_id, endpoint_id, rule_id, event_type, person_id, payload, next_attempt_at)
      values (current_setting('app.workspace_id'), ${d.endpointId}::uuid, ${d.ruleId}::uuid, ${d.eventType},
              ${d.personId}::uuid, ${json(d.payload)}::jsonb, ${d.now})
      returning id`);
    return r.rows[0]!.id;
  },
  async dueDeliveries(tx, now, limit) {
    const r = await exec<DeliveryDb>(tx, sql`
      select ${DELIVERY_COLS} from tool_workflow_rules.delivery
       where status = 'pending' and next_attempt_at <= ${now}
       order by next_attempt_at, id
       limit ${limit}
       for update skip locked`);
    return r.rows.map(deliveryOf);
  },
  async updateDelivery(tx, id, u) {
    await exec(tx, sql`
      update tool_workflow_rules.delivery
         set status = ${u.status}, attempts = ${u.attempts}, next_attempt_at = ${u.nextAttemptAt}, last_status = ${u.lastStatus},
             last_error = ${u.lastError}, delivered_at = ${u.deliveredAt}, updated_at = ${u.now}
       where id = ${id}::uuid`);
  },
  async listDeliveries(tx, q) {
    const ep = q.endpointId !== undefined && UUID_RE.test(q.endpointId) ? q.endpointId : null;
    if (q.endpointId !== undefined && ep === null) return [];
    const r = await exec<DeliveryDb>(tx, sql`
      select ${DELIVERY_COLS} from tool_workflow_rules.delivery
       where (${ep}::uuid is null or endpoint_id = ${ep}::uuid)
         and (${q.status ?? null}::text is null or status = ${q.status ?? null}::text)
       order by created_at desc, id
       limit ${q.limit}`);
    return r.rows.map(deliveryOf);
  },
  async receiptBody(tx, receiptId) {
    if (!UUID_RE.test(receiptId)) return null;
    const r = await exec<{ body: Uint8Array | null }>(tx, sql`select body from public.webhook_receipt where id = ${receiptId}::uuid limit 1`);
    return r.rows[0]?.body ?? null;
  },
  async deliveriesForPerson(tx, personId) {
    if (!UUID_RE.test(personId)) return [];
    const r = await exec<DeliveryDb>(tx, sql`select ${DELIVERY_COLS} from tool_workflow_rules.delivery where person_id = ${personId}::uuid order by created_at, id`);
    return r.rows.map(deliveryOf);
  },
  async purgePerson(tx, personId) {
    if (!UUID_RE.test(personId)) return 0;
    const r = await exec<{ id: string }>(tx, sql`delete from tool_workflow_rules.delivery where person_id = ${personId}::uuid returning id`);
    return r.rows.length;
  },
};
