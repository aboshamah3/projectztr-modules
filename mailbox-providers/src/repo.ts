// Database access of the tool, on the action's or the job's transaction (role ztr_app, so RLS scopes every
// statement to the workspace). The tool has no tables: orders are the entries the providers wrote into this
// tool's store (`tool_kv`, see common.ts); the connections and mailboxes are core's.
import { sql } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import { ORDER_PREFIX, TOOL_ID, asOrder, orderKey, type Order } from './common.js';

export interface ProviderRow {
  providerId: string;
  isDefault: boolean;
}

export interface Repo {
  /** The connected providers, the default one first. */
  providers(tx: Tx): Promise<ProviderRow[]>;
  /** Every order, newest first. */
  orders(tx: Tx): Promise<Order[]>;
  /** Writes `next` when the order still is as `seen`: a purchase that moved it meanwhile wins. */
  update(tx: Tx, seen: Order, next: Order): Promise<boolean>;
  /** The addresses connected in ZTR, in lower case. */
  connected(tx: Tx): Promise<Set<string>>;
  /** One purchase at a time in a workspace, until the transaction ends. False: another one is running. */
  lock(tx: Tx): Promise<boolean>;
}

export const sqlRepo: Repo = {
  async providers(tx) {
    const r = await tx.execute<{ provider_id: string; is_default: boolean }>(sql`
      select provider_id, true as is_default from public.tool_install where tool_id = ${TOOL_ID} and provider_id is not null
      union all
      select c.provider_id, false from public.tool_connection c
       where c.tool_id = ${TOOL_ID}
         and not exists (select 1 from public.tool_install i where i.tool_id = c.tool_id and i.provider_id = c.provider_id)
      order by is_default desc, provider_id`);
    return r.rows.map((x) => ({ providerId: x.provider_id, isDefault: x.is_default }));
  },

  async orders(tx) {
    const r = await tx.execute<{ value: unknown }>(sql`
      select value from public.tool_kv where tool_id = ${TOOL_ID} and starts_with(key, ${ORDER_PREFIX})
       order by value->>'orderedAt' desc, key limit 1000`);
    return r.rows.flatMap((x) => asOrder(x.value) ?? []);
  },

  async update(tx, seen, next) {
    const r = await tx.execute(sql`
      update public.tool_kv set value = ${JSON.stringify(next)}::jsonb, updated_at = now()
       where tool_id = ${TOOL_ID} and key = ${orderKey(seen.providerId, seen.kind, seen.name)}
         and value->>'state' = ${seen.state} and value->>'orderedAt' = ${seen.orderedAt}`);
    return (r.rowCount ?? 0) > 0;
  },

  async connected(tx) {
    const r = await tx.execute<{ address: string }>(sql`select lower(address) as address from public.channel_account`);
    return new Set(r.rows.map((x) => x.address));
  },

  async lock(tx) {
    const r = await tx.execute<{ ok: boolean }>(sql`
      select pg_try_advisory_xact_lock(hashtextextended('mailbox-providers:buy:' || current_setting('app.workspace_id'), 0)) as ok`);
    return r.rows[0]?.ok === true;
  },
};
