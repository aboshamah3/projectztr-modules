// Database access of the offer-audience-builder tool. Tool code runs in-process on the action's
// ztr_app transaction, so every statement is scoped by RLS to the workspace.
import { sql } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import { BriefFields } from './common.js';

export interface BriefRow {
  id: string;
  version: number;
  offerId: string | null;
  source: 'interview' | 'form';
  fields: BriefFields;
  createdAt: Date;
}

export interface GroundingRow {
  dispatchId: string;
  briefVersion: number;
  createdAt: Date;
}

export interface BriefRepo {
  latest(tx: Tx): Promise<BriefRow | null>;
  byOfferId(tx: Tx, offerId: string): Promise<BriefRow | null>;
  versions(tx: Tx, limit: number): Promise<BriefRow[]>;
  /** Writes the offer part as a `final` core offer (what drafts are grounded in) and returns its id. */
  insertOffer(tx: Tx, summary: unknown): Promise<string>;
  /** The latest `final` core offer id (the one an interview just finished). */
  latestFinalOfferId(tx: Tx): Promise<string | null>;
  /** Appends the next version (highest + 1). */
  insertBrief(tx: Tx, b: { offerId: string | null; source: 'interview' | 'form'; fields: BriefFields }): Promise<BriefRow>;
  recordGrounding(tx: Tx, g: { dispatchId: string; briefId: string; briefVersion: number }): Promise<void>;
  groundings(tx: Tx, limit: number): Promise<GroundingRow[]>;
}

type Raw = {
  id: string;
  version: number;
  offer_id: string | null;
  source: 'interview' | 'form';
  fields: unknown;
  created_at: Date | string;
};

const toRow = (r: Raw): BriefRow => ({
  id: r.id,
  version: Number(r.version),
  offerId: r.offer_id,
  source: r.source,
  fields: BriefFields.parse(r.fields),
  createdAt: r.created_at instanceof Date ? r.created_at : new Date(r.created_at),
});

const COLS = sql`id, version, offer_id, source, fields, created_at`;

export const sqlRepo: BriefRepo = {
  async latest(tx) {
    const r = await tx.execute<Raw>(sql`select ${COLS} from tool_offer_audience_builder.brief order by version desc limit 1`);
    return r.rows[0] ? toRow(r.rows[0]) : null;
  },

  async byOfferId(tx, offerId) {
    const r = await tx.execute<Raw>(
      sql`select ${COLS} from tool_offer_audience_builder.brief where offer_id = ${offerId}::uuid order by version desc limit 1`,
    );
    return r.rows[0] ? toRow(r.rows[0]) : null;
  },

  async versions(tx, limit) {
    const r = await tx.execute<Raw>(sql`select ${COLS} from tool_offer_audience_builder.brief order by version desc limit ${limit}`);
    return r.rows.map(toRow);
  },

  async insertOffer(tx, summary) {
    const r = await tx.execute<{ id: string }>(sql`
      insert into public.offer (workspace_id, status, answers, summary)
      values (current_setting('app.workspace_id'), 'final', '[]'::jsonb, ${JSON.stringify(summary)}::jsonb)
      returning id`);
    return r.rows[0]!.id;
  },

  async latestFinalOfferId(tx) {
    const r = await tx.execute<{ id: string }>(sql`select id from public.offer where status = 'final' order by updated_at desc limit 1`);
    return r.rows[0]?.id ?? null;
  },

  async insertBrief(tx, b) {
    const r = await tx.execute<Raw>(sql`
      insert into tool_offer_audience_builder.brief (workspace_id, version, offer_id, source, fields)
      select current_setting('app.workspace_id'), coalesce(max(version), 0) + 1, ${b.offerId}::uuid, ${b.source},
             ${JSON.stringify(b.fields)}::jsonb
        from tool_offer_audience_builder.brief
      returning ${COLS}`);
    return toRow(r.rows[0]!);
  },

  async recordGrounding(tx, g) {
    await tx.execute(sql`
      insert into tool_offer_audience_builder.grounding (workspace_id, dispatch_id, brief_id, brief_version)
      values (current_setting('app.workspace_id'), ${g.dispatchId}, ${g.briefId}::uuid, ${g.briefVersion})
      on conflict (workspace_id, dispatch_id) do nothing`);
  },

  async groundings(tx, limit) {
    const r = await tx.execute<{ dispatch_id: string; brief_version: number; created_at: Date | string }>(sql`
      select dispatch_id, brief_version, created_at from tool_offer_audience_builder.grounding
       order by created_at desc, id limit ${limit}`);
    return r.rows.map((x) => ({
      dispatchId: x.dispatch_id,
      briefVersion: Number(x.brief_version),
      createdAt: x.created_at instanceof Date ? x.created_at : new Date(x.created_at),
    }));
  },
};
