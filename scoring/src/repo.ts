// Database access of the scoring tool. Tool code runs on the action's ztr_app transaction,
// so every statement is scoped by RLS to the workspace.
import { sql } from 'drizzle-orm';
import type { Tx } from '@ztr/db';
import type { Component, OfferLite, SignalLite } from './rules.js';

export interface ScoreRow {
  personId: string;
  fit: number;
  rulesFit: number;
  rubricScore: number | null;
  rubricHash: string | null;
  intent: number;
  breakdown: Component[];
  computedAt: Date;
}

export interface Settings {
  targetTitles: string;
  excludeKeywords: string;
  targetCountries: string;
  aiRubric: boolean;
  intentHalfLifeDays: number;
}

export const DEFAULT_SETTINGS: Settings = { targetTitles: '', excludeKeywords: '', targetCountries: '', aiRubric: false, intentHalfLifeDays: 30 };

/** A place in the list of people. `createdAt` is ISO text with microseconds: a `Date` would cut them off. */
export interface PersonPlace {
  createdAt: string;
  id: string;
}

export interface ScoringRepo {
  install(tx: Tx): Promise<{ providerId: string | null; settings: Settings }>;
  offer(tx: Tx): Promise<OfferLite | null>;
  get(tx: Tx, personId: string): Promise<ScoreRow | null>;
  upsert(tx: Tx, r: Omit<ScoreRow, 'computedAt'>, at: Date): Promise<void>;
  listForPeople(tx: Tx, personIds: string[]): Promise<ScoreRow[]>;
  signals(tx: Tx, personId: string): Promise<SignalLite[]>;
  addSignal(tx: Tx, s: { personId: string; kind: string; weight: number; detail: unknown; observedAt: Date }): Promise<string>;
  purgePerson(tx: Tx, personId: string): Promise<number>;
  /** People with no score yet (not erased, not merged away), oldest first, from after `after` on (null: from the start). */
  unscored(tx: Tx, after: PersonPlace | null, limit: number): Promise<PersonPlace[]>;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

export const sqlRepo: ScoringRepo = {
  async install(tx) {
    const r = await tx.execute<{ provider_id: string | null; settings: { values?: Record<string, unknown> | null } | null }>(
      sql`select provider_id, settings from public.tool_install where tool_id = 'scoring' limit 1`,
    );
    const v = (r.rows[0]?.settings?.values ?? {}) as Record<string, unknown>;
    const half = typeof v.intentHalfLifeDays === 'number' && v.intentHalfLifeDays >= 1 ? Math.floor(v.intentHalfLifeDays) : 30;
    return {
      providerId: r.rows[0]?.provider_id ?? null,
      settings: { targetTitles: str(v.targetTitles), excludeKeywords: str(v.excludeKeywords), targetCountries: str(v.targetCountries), aiRubric: v.aiRubric === true, intentHalfLifeDays: half },
    };
  },

  async offer(tx) {
    const r = await tx.execute<{ summary: { whoWeHelp?: unknown; exclusions?: unknown } | null }>(
      sql`select summary from public.offer where status = 'final' order by updated_at desc limit 1`,
    );
    const s = r.rows[0]?.summary;
    if (!s) return null;
    return {
      whoWeHelp: str(s.whoWeHelp),
      exclusions: Array.isArray(s.exclusions) ? s.exclusions.filter((x): x is string => typeof x === 'string') : [],
    };
  },

  async get(tx, personId) {
    const rows = await sqlRepo.listForPeople(tx, [personId]);
    return rows[0] ?? null;
  },

  async upsert(tx, r, at) {
    await tx.execute(sql`
      insert into tool_scoring.score (workspace_id, person_id, fit, rules_fit, rubric_score, rubric_hash, intent, breakdown, computed_at)
      values (current_setting('app.workspace_id'), ${r.personId}::uuid, ${r.fit}, ${r.rulesFit}, ${r.rubricScore}, ${r.rubricHash},
              ${r.intent}, ${JSON.stringify(r.breakdown)}::jsonb, ${at})
      on conflict (workspace_id, person_id) do update
        set fit = excluded.fit, rules_fit = excluded.rules_fit, rubric_score = excluded.rubric_score,
            rubric_hash = excluded.rubric_hash, intent = excluded.intent, breakdown = excluded.breakdown,
            computed_at = excluded.computed_at`);
  },

  async listForPeople(tx, personIds) {
    if (personIds.length === 0) return [];
    const r = await tx.execute<{
      person_id: string; fit: number; rules_fit: number; rubric_score: number | null; rubric_hash: string | null;
      intent: number; breakdown: Component[]; computed_at: Date | string;
    }>(sql`
      select person_id, fit, rules_fit, rubric_score, rubric_hash, intent, breakdown, computed_at
        from tool_scoring.score
       where person_id in (${sql.join(personIds.map((i) => sql`${i}::uuid`), sql`, `)})`);
    return r.rows.map((x) => ({
      personId: x.person_id, fit: x.fit, rulesFit: x.rules_fit, rubricScore: x.rubric_score, rubricHash: x.rubric_hash,
      intent: x.intent, breakdown: x.breakdown, computedAt: new Date(x.computed_at),
    }));
  },

  async signals(tx, personId) {
    const r = await tx.execute<{ kind: string; weight: number; observed_at: Date | string }>(
      sql`select kind, weight, observed_at from tool_scoring.signal where person_id = ${personId}::uuid order by observed_at desc, id limit 500`,
    );
    return r.rows.map((x) => ({ kind: x.kind, weight: x.weight, observedAt: new Date(x.observed_at) }));
  },

  async addSignal(tx, s) {
    const r = await tx.execute<{ id: string }>(sql`
      insert into tool_scoring.signal (workspace_id, person_id, kind, weight, detail, observed_at)
      values (current_setting('app.workspace_id'), ${s.personId}::uuid, ${s.kind}, ${s.weight}, ${JSON.stringify(s.detail ?? null)}::jsonb, ${s.observedAt})
      returning id`);
    return r.rows[0]!.id;
  },

  async unscored(tx, after, limit) {
    const r = await tx.execute<{ id: string; created_at: string }>(sql`
      select p.id, to_char(p.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at
        from public.person p
       where p.erased_at is null
         ${after ? sql`and (p.created_at, p.id) > (${after.createdAt}::timestamptz, ${after.id}::uuid)` : sql``}
         and not exists (select 1 from tool_scoring.score s where s.person_id = p.id)
         and not exists (select 1 from public.entity_redirect e where e.entity_type = 'person' and e.from_id = p.id and e.undone_at is null)
       order by p.created_at, p.id limit ${limit}`);
    return r.rows.map((x) => ({ id: x.id, createdAt: x.created_at }));
  },

  async purgePerson(tx, personId) {
    const a = await tx.execute(sql`delete from tool_scoring.score where person_id = ${personId}::uuid`);
    const b = await tx.execute(sql`delete from tool_scoring.signal where person_id = ${personId}::uuid`);
    return (a.rowCount ?? 0) + (b.rowCount ?? 0);
  },
};
