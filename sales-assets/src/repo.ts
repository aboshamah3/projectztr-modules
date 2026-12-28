// Database access of the sales-assets tool. Tool code runs in-process on the action's ztr_app
// transaction (`app.workspace_id` set), so RLS scopes every statement to the workspace.
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '@ztr/db';

export type AssetKind = 'one_pager' | 'case_study' | 'proposal';

export interface AssetRow {
  id: string;
  kind: AssetKind;
  title: string;
  brief: string;
  markdown: string;
  pdfBytes: number;
  pages: number;
  origin: 'ai' | 'edited';
  createdAt: Date;
  updatedAt: Date;
}

export interface AttachmentRow {
  id: string;
  assetId: string;
  assetTitle: string;
  campaignId: string;
  stepPosition: number;
  createdAt: Date;
}

export interface AssetRepo {
  insert(tx: Tx, a: { kind: AssetKind; title: string; brief: string; markdown: string; pdf: Buffer; pages: number; origin: 'ai' | 'edited' }): Promise<string>;
  update(tx: Tx, id: string, a: { title: string; markdown: string; pdf: Buffer; pages: number }): Promise<boolean>;
  get(tx: Tx, id: string): Promise<AssetRow | null>;
  pdf(tx: Tx, id: string): Promise<{ title: string; pdf: Buffer } | null>;
  list(tx: Tx, limit: number): Promise<AssetRow[]>;
  /** Idempotent: attaching the same asset to the same step twice keeps one row. */
  attach(tx: Tx, assetId: string, campaignId: string, stepPosition: number): Promise<string>;
  detach(tx: Tx, attachmentId: string): Promise<boolean>;
  attachments(tx: Tx, q: { campaignId?: string | undefined; assetId?: string | undefined }): Promise<AttachmentRow[]>;
}

type Rows<T> = { rows: T[]; rowCount?: number | null };
const exec = <T>(tx: Tx, text: SQL) => tx.execute(text) as unknown as Promise<Rows<T>>;

type AssetDb = {
  id: string;
  kind: AssetKind;
  title: string;
  brief: string;
  markdown: string;
  pdf_bytes: number;
  pages: number;
  origin: 'ai' | 'edited';
  created_at: Date | string;
  updated_at: Date | string;
};
const COLS = sql`id, kind, title, brief, markdown, pdf_bytes, pages, origin, created_at, updated_at`;
const toRow = (x: AssetDb): AssetRow => ({
  id: x.id,
  kind: x.kind,
  title: x.title,
  brief: x.brief,
  markdown: x.markdown,
  pdfBytes: x.pdf_bytes,
  pages: x.pages,
  origin: x.origin,
  createdAt: new Date(x.created_at),
  updatedAt: new Date(x.updated_at),
});

export const sqlRepo: AssetRepo = {
  async insert(tx, a) {
    const r = await exec<{ id: string }>(
      tx,
      sql`insert into tool_sales_assets.asset (workspace_id, kind, title, brief, markdown, pdf, pdf_bytes, pages, origin)
          values (current_setting('app.workspace_id'), ${a.kind}, ${a.title}, ${a.brief}, ${a.markdown}, ${a.pdf}, ${a.pdf.length}, ${a.pages}, ${a.origin})
          returning id`,
    );
    return r.rows[0]!.id;
  },

  async update(tx, id, a) {
    const r = await exec<{ id: string }>(
      tx,
      sql`update tool_sales_assets.asset
             set title = ${a.title}, markdown = ${a.markdown}, pdf = ${a.pdf}, pdf_bytes = ${a.pdf.length},
                 pages = ${a.pages}, origin = 'edited', updated_at = now()
           where id = ${id}::uuid returning id`,
    );
    return r.rows.length > 0;
  },

  async get(tx, id) {
    const r = await exec<AssetDb>(tx, sql`select ${COLS} from tool_sales_assets.asset where id = ${id}::uuid`);
    return r.rows[0] ? toRow(r.rows[0]) : null;
  },

  async pdf(tx, id) {
    const r = await exec<{ title: string; pdf: Buffer }>(tx, sql`select title, pdf from tool_sales_assets.asset where id = ${id}::uuid`);
    return r.rows[0] ? { title: r.rows[0].title, pdf: Buffer.from(r.rows[0].pdf) } : null;
  },

  async list(tx, limit) {
    const r = await exec<AssetDb>(tx, sql`select ${COLS} from tool_sales_assets.asset order by created_at desc, id limit ${limit}`);
    return r.rows.map(toRow);
  },

  async attach(tx, assetId, campaignId, stepPosition) {
    const r = await exec<{ id: string }>(
      tx,
      sql`insert into tool_sales_assets.asset_attachment (workspace_id, asset_id, campaign_id, step_position)
          values (current_setting('app.workspace_id'), ${assetId}::uuid, ${campaignId}::uuid, ${stepPosition})
          on conflict (workspace_id, asset_id, campaign_id, step_position) do update set workspace_id = excluded.workspace_id
          returning id`,
    );
    return r.rows[0]!.id;
  },

  async detach(tx, attachmentId) {
    const r = await exec<{ id: string }>(tx, sql`delete from tool_sales_assets.asset_attachment where id = ${attachmentId}::uuid returning id`);
    return r.rows.length > 0;
  },

  async attachments(tx, q) {
    const r = await exec<{ id: string; asset_id: string; title: string; campaign_id: string; step_position: number; created_at: Date | string }>(
      tx,
      sql`select t.id, t.asset_id, a.title, t.campaign_id, t.step_position, t.created_at
            from tool_sales_assets.asset_attachment t
            join tool_sales_assets.asset a on a.workspace_id = t.workspace_id and a.id = t.asset_id
           where (${q.campaignId ?? null}::uuid is null or t.campaign_id = ${q.campaignId ?? null}::uuid)
             and (${q.assetId ?? null}::uuid is null or t.asset_id = ${q.assetId ?? null}::uuid)
           order by t.campaign_id, t.step_position, t.created_at
           limit 500`,
    );
    return r.rows.map((x) => ({
      id: x.id,
      assetId: x.asset_id,
      assetTitle: x.title,
      campaignId: x.campaign_id,
      stepPosition: x.step_position,
      createdAt: new Date(x.created_at),
    }));
  },
};
