// Database access of the Sequencers tool (schema tool_sequencers). Tool code runs in-process on the
// caller's ztr_app transaction, so every statement is scoped by RLS to the workspace; inserts take
// workspace_id from `app.workspace_id`. Only the event sync uses it (./shared.ts `runSync`).
import { sql } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import type { SequenceEvent } from '@ztr/sdk';
import type { SyncStore } from './shared.js';

/** The SQL-backed `SyncStore` for one transaction. */
export function sqlSyncStore(tx: Tx): SyncStore {
  return {
    async getCursor(providerId) {
      const r = await tx.execute<{ cursor: string | null }>(sql`
        select cursor from tool_sequencers.sequencers_sync where provider_id = ${providerId}`);
      return r.rows[0]?.cursor ?? null;
    },
    async setCursor(providerId, cursor) {
      await tx.execute(sql`
        insert into tool_sequencers.sequencers_sync (workspace_id, provider_id, cursor, synced_at)
        values (current_setting('app.workspace_id'), ${providerId}, ${cursor}, now())
        on conflict (workspace_id, provider_id) do update set cursor = excluded.cursor, synced_at = now(), updated_at = now()`);
    },
    async recordEvent(providerId, e: SequenceEvent) {
      const r = await tx.execute(sql`
        insert into tool_sequencers.sequencers_event (workspace_id, provider_id, upstream_event_id, type, at, campaign_id, enrolment_id, step_index)
        values (current_setting('app.workspace_id'), ${providerId}, ${e.id}, ${e.type}, ${e.at}, ${e.campaignId}, ${e.externalRef},
                ${e.stepIndex ?? null})
        on conflict (workspace_id, provider_id, upstream_event_id) do nothing`);
      return (r.rowCount ?? 0) > 0;
    },
  };
}
