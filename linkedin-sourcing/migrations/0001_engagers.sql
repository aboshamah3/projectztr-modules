-- Post engagers (prospecting source `post-engagers`): one row per search and one per person found.
-- `jobs` holds the provider job(s) of a search: one per kind (comments, reactions); `both` is two.
create table engager_run (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  provider_id text,
  post_urls jsonb not null,
  kind text not null check (kind in ('comments', 'reactions', 'both')),
  max_items integer not null,
  profile_details boolean not null default false,
  status text not null check (status in ('running', 'succeeded', 'failed', 'timed_out', 'cancelled', 'stopped_cost_cap')),
  jobs jsonb not null default '[]'::jsonb,
  cost_micros bigint not null default 0,
  cap_micros bigint,
  item_count integer not null default 0,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index engager_run_ws_created_idx on engager_run (workspace_id, created_at desc);
alter table engager_run enable row level security;
alter table engager_run force row level security;
create policy engager_run_tenant on engager_run as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

-- One person and what they did on one post. `external_id` is profile URL + kind + post, so the same
-- person is listed once per comment kind and post within a search.
create table engager (
  id uuid primary key default gen_random_uuid(),
  -- Insertion order: rows added in one transaction share `created_at`, so lists order by this.
  seq bigint generated always as identity,
  workspace_id text not null,
  run_id uuid not null references engager_run(id) on delete cascade,
  external_id text not null,
  name text not null,
  title text,
  company text,
  linkedin_url text not null,
  engagement jsonb not null,
  imported_person_id uuid,
  imported_at timestamptz,
  attestation jsonb,
  created_at timestamptz not null default now()
);
create unique index engager_ws_run_external_idx on engager (workspace_id, run_id, external_id);
create index engager_ws_run_idx on engager (workspace_id, run_id, created_at, seq);
create index engager_ws_person_idx on engager (workspace_id, imported_person_id);
alter table engager enable row level security;
alter table engager force row level security;
create policy engager_tenant on engager as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
