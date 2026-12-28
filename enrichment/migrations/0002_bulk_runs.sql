-- Bulk "find and verify" runs (enrichment.enrich_bulk v2): one row per run with its target, its
-- spending limit and what it spent, and one outcome row per person it finished. A person is
-- recorded right after they are done, so a run that stops (budget, outage, restart) keeps its
-- results and a re-run skips them.
create table bulk_run (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  state text not null default 'queued'
    check (state in ('queued', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled')),
  target jsonb not null,
  verify boolean not null,
  max_micros bigint not null check (max_micros >= 0),
  spent_micros bigint not null default 0,
  selected integer not null default 0,
  stopped_at_budget boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index bulk_run_ws_created_idx on bulk_run (workspace_id, created_at desc);
alter table bulk_run enable row level security;
alter table bulk_run force row level security;
create policy bulk_run_tenant on bulk_run as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table bulk_outcome (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  run_id uuid not null references bulk_run(id) on delete cascade,
  person_id uuid not null references public.person(id) on delete cascade,
  address text not null check (address in ('found', 'had', 'not_found', 'failed')),
  verification text not null check (verification in ('valid', 'risky', 'invalid', 'unknown', 'skipped')),
  -- Already done before this run (counted as skipped, nothing spent).
  skipped boolean not null default false,
  at timestamptz not null default now()
);
create unique index bulk_outcome_run_person_uq on bulk_outcome (workspace_id, run_id, person_id);
create index bulk_outcome_ws_person_idx on bulk_outcome (workspace_id, person_id);
alter table bulk_outcome enable row level security;
alter table bulk_outcome force row level security;
create policy bulk_outcome_tenant on bulk_outcome as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
