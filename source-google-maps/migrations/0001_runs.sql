create table run (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  external_id text not null,
  provider_id text,
  query text not null,
  location text,
  max_items integer not null,
  status text not null check (status in ('running', 'succeeded', 'failed', 'timed_out', 'cancelled', 'stopped_cost_cap')),
  cost_micros bigint not null default 0,
  cap_micros bigint,
  next_offset integer not null default 0,
  item_count integer not null default 0,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index run_ws_created_idx on run (workspace_id, created_at desc);
create unique index run_ws_external_idx on run (workspace_id, external_id);
alter table run enable row level security;
alter table run force row level security;
create policy run_tenant on run as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table place (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  run_id uuid not null references run(id) on delete cascade,
  external_id text not null,
  name text not null,
  website text,
  phone text,
  address text,
  country text,
  imported_person_id uuid,
  imported_at timestamptz,
  attestation jsonb,
  created_at timestamptz not null default now()
);
create unique index place_ws_run_external_idx on place (workspace_id, run_id, external_id);
create index place_ws_run_idx on place (workspace_id, run_id, created_at);
alter table place enable row level security;
alter table place force row level security;
create policy place_tenant on place as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
