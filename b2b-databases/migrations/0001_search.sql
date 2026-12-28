-- Searches (one row per audience count and, once confirmed, the paid fetch that follows it) and the
-- result rows waiting to be imported as people.
create table search (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  source text not null default 'b2b-database',
  provider_id text,
  filters jsonb not null,
  count integer not null check (count >= 0),
  count_exact boolean not null default true,
  count_cost_micros bigint not null default 0,
  status text not null check (status in ('counted', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled', 'stopped_cost_cap')),
  external_id text,
  max_items integer,
  confirmed_count integer,
  confirmed_at timestamptz,
  cost_micros bigint not null default 0,
  cap_micros bigint,
  next_offset integer not null default 0,
  item_count integer not null default 0,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index search_ws_id_uq on search (workspace_id, id);
create index search_ws_created_idx on search (workspace_id, created_at desc);
create unique index search_ws_external_idx on search (workspace_id, external_id) where external_id is not null;
alter table search enable row level security;
alter table search force row level security;
create policy search_tenant on search as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table result (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  search_id uuid not null,
  dedupe_key text not null,
  name text not null,
  title text,
  company text,
  domain text,
  linkedin_url text,
  country text,
  imported_person_id uuid,
  imported_at timestamptz,
  attestation jsonb,
  revealed_at timestamptz,
  created_at timestamptz not null default now(),
  -- the search must belong to the same workspace (a plain foreign key would ignore RLS)
  foreign key (workspace_id, search_id) references search (workspace_id, id) on delete cascade
);
create unique index result_ws_search_key_idx on result (workspace_id, search_id, dedupe_key);
create index result_ws_search_idx on result (workspace_id, search_id, created_at);
alter table result enable row level security;
alter table result force row level security;
create policy result_tenant on result as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
