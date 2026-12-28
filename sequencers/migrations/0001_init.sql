-- Sequencers tool tables (schema tool_sequencers). Every table carries workspace_id, forced RLS and
-- the standard tenant policy. Core ids are plain text without foreign keys: the tool's schema is
-- dropped on uninstall without touching core tables.

-- Where the event sync stopped, per provider (`instantly`, `smartlead`, `lemlist`).
create table sequencers_sync (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  provider_id text not null,
  cursor text,
  synced_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index sequencers_sync_ws_provider_uq on sequencers_sync (workspace_id, provider_id);
alter table sequencers_sync enable row level security;
alter table sequencers_sync force row level security;
create policy sequencers_sync_tenant on sequencers_sync as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

-- Every vendor event applied once: a replayed event (same provider and upstream id) is skipped.
create table sequencers_event (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  provider_id text not null,
  upstream_event_id text not null,
  type text not null,
  at timestamptz not null,
  campaign_id text not null,
  enrolment_id text not null,
  step_index int,
  created_at timestamptz not null default now()
);
create unique index sequencers_event_ws_upstream_uq on sequencers_event (workspace_id, provider_id, upstream_event_id);
create index sequencers_event_ws_enrolment_idx on sequencers_event (workspace_id, enrolment_id);
alter table sequencers_event enable row level security;
alter table sequencers_event force row level security;
create policy sequencers_event_tenant on sequencers_event as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
