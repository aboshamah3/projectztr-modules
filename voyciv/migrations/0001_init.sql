-- VoyCiv module tables (schema mod_voyciv). Every table carries workspace_id, forced RLS and the
-- standard tenant policy. Core ids (journey, person, enrolment, envelope) are plain uuids without
-- foreign keys: the module's schema is dropped on uninstall without touching core tables.

create table voyciv_campaign (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  journey_id uuid not null,
  upstream_id text,
  envelope_id uuid,
  name text not null default '',
  state text not null default 'draft' check (state in ('draft', 'running', 'paused', 'stopped', 'failed')),
  daily_cap int not null check (daily_cap > 0),
  sender_ids text[] not null default '{}',
  stats jsonb not null default '{}'::jsonb,
  auto_paused_reason text,
  synced_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index voyciv_campaign_ws_upstream_uq on voyciv_campaign (workspace_id, upstream_id);
-- One campaign per approved launch envelope (core's envelope hash does not bind the campaign id).
create unique index voyciv_campaign_ws_envelope_uq on voyciv_campaign (workspace_id, envelope_id);
create index voyciv_campaign_ws_journey_idx on voyciv_campaign (workspace_id, journey_id);
alter table voyciv_campaign enable row level security;
alter table voyciv_campaign force row level security;
create policy voyciv_campaign_tenant on voyciv_campaign as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table voyciv_prospect (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  campaign_id uuid not null references voyciv_campaign (id) on delete cascade,
  person_id uuid not null,
  enrolment_id uuid,
  upstream_id text,
  state text not null default 'pending'
    check (state in ('pending', 'handed_off', 'excluded', 'rejected', 'active', 'finished', 'bounced', 'unsubscribed', 'failed', 'removed')),
  reason text,
  removed_at timestamptz,
  remove_attempts int not null default 0,
  remove_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index voyciv_prospect_ws_campaign_person_uq on voyciv_prospect (workspace_id, campaign_id, person_id);
create index voyciv_prospect_ws_enrolment_idx on voyciv_prospect (workspace_id, enrolment_id);
create index voyciv_prospect_ws_person_idx on voyciv_prospect (workspace_id, person_id);
create index voyciv_prospect_ws_removing_idx on voyciv_prospect (workspace_id, campaign_id) where removed_at is null and remove_attempts > 0;
alter table voyciv_prospect enable row level security;
alter table voyciv_prospect force row level security;
create policy voyciv_prospect_tenant on voyciv_prospect as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table voyciv_sender (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  upstream_id text not null,
  address text not null,
  state text not null check (state in ('ok', 'warming', 'disconnected', 'paused', 'unknown')),
  daily_limit int not null default 0,
  dns jsonb,
  checked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index voyciv_sender_ws_upstream_uq on voyciv_sender (workspace_id, upstream_id);
alter table voyciv_sender enable row level security;
alter table voyciv_sender force row level security;
create policy voyciv_sender_tenant on voyciv_sender as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table voyciv_event (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  upstream_event_id text not null,
  type text not null check (type in ('sent', 'opened', 'clicked', 'replied', 'bounced', 'unsubscribed', 'failed')),
  at timestamptz not null,
  campaign_id uuid,
  enrolment_id uuid,
  step_index int,
  applied_at timestamptz not null default now()
);
create unique index voyciv_event_ws_upstream_uq on voyciv_event (workspace_id, upstream_event_id);
create index voyciv_event_ws_enrolment_idx on voyciv_event (workspace_id, enrolment_id, at);
alter table voyciv_event enable row level security;
alter table voyciv_event force row level security;
create policy voyciv_event_tenant on voyciv_event as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table voyciv_cursor (
  workspace_id text primary key,
  cursor text,
  updated_at timestamptz not null default now()
);
alter table voyciv_cursor enable row level security;
alter table voyciv_cursor force row level security;
create policy voyciv_cursor_tenant on voyciv_cursor as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
