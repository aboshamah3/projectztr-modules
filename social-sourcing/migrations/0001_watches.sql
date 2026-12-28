-- Social sourcing: one watch is one provider run over keywords and sources; every post it finds is a
-- match (a signal). A match is never a person: it becomes one only when a human imports it.
-- match references watch by (workspace_id, id), so a row can never point at another workspace's watch.
create table watch (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  name text not null,
  keywords text[] not null,
  sources text[] not null,
  external_id text not null,
  provider_id text,
  max_items integer not null check (max_items >= 1),
  status text not null check (status in ('running', 'succeeded', 'failed', 'timed_out', 'cancelled', 'stopped_cost_cap')),
  cost_micros bigint not null default 0,
  cap_micros bigint,
  next_offset integer not null default 0,
  match_count integer not null default 0,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index watch_ws_id_uq on watch (workspace_id, id);
create unique index watch_ws_external_uq on watch (workspace_id, external_id);
create index watch_ws_created_idx on watch (workspace_id, created_at desc);
alter table watch enable row level security;
alter table watch force row level security;
create policy watch_tenant on watch as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table match (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  watch_id uuid not null,
  url text not null,
  author text,
  body text not null,
  matched_at timestamptz not null,
  status text not null default 'new' check (status in ('new', 'imported', 'dismissed')),
  imported_person_id uuid,
  imported_at timestamptz,
  attestation jsonb,
  created_at timestamptz not null default now(),
  foreign key (workspace_id, watch_id) references watch (workspace_id, id) on delete cascade
);
create unique index match_ws_watch_url_uq on match (workspace_id, watch_id, url);
create index match_ws_status_idx on match (workspace_id, status, matched_at desc);
alter table match enable row level security;
alter table match force row level security;
create policy match_tenant on match as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
