-- One current score row per person (fit, optional AI rubric, intent) with its breakdown, plus the
-- intent signals that feed the intent score (recorded by `scoring.signals.record` or `signal.recorded`).
create table score (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  person_id uuid not null references public.person(id) on delete cascade,
  fit integer not null check (fit between 0 and 100),
  rules_fit integer not null check (rules_fit between 0 and 100),
  rubric_score integer check (rubric_score between 0 and 100),
  rubric_hash text,
  intent integer not null default 0 check (intent between 0 and 100),
  breakdown jsonb not null default '[]'::jsonb,
  computed_at timestamptz not null default now(),
  unique (workspace_id, person_id)
);
alter table score enable row level security;
alter table score force row level security;
create policy score_tenant on score as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table signal (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  person_id uuid not null references public.person(id) on delete cascade,
  kind text not null,
  weight integer not null check (weight between 1 and 100),
  detail jsonb,
  observed_at timestamptz not null default now()
);
create index signal_ws_person_idx on signal (workspace_id, person_id, observed_at desc);
alter table signal enable row level security;
alter table signal force row level security;
create policy signal_tenant on signal as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
