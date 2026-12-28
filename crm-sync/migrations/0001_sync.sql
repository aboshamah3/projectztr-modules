-- CRM sync: field mappings (local field <-> CRM property, per provider), one sync cursor per provider
-- and entity, one link per CRM record (CRM id <-> local person) and one assertion row per linked
-- record and field: the last value both sides agreed on and when each side last asserted it. A
-- two-way edit conflict resolves by those times. A link whose CRM record was deleted keeps the
-- local person (remote_deleted_at is set; nothing local is deleted). Rows reference each other and
-- public.person by (workspace_id, id), so a row can never point at another workspace's row.
create table field_mapping (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  provider text not null,
  local_field text not null,
  remote_field text not null,
  direction text not null default 'both' check (direction in ('both', 'pull', 'push')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index field_mapping_ws_id_uq on field_mapping (workspace_id, id);
create unique index field_mapping_ws_provider_local_uq on field_mapping (workspace_id, provider, local_field);
alter table field_mapping enable row level security;
alter table field_mapping force row level security;
create policy field_mapping_tenant on field_mapping as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table sync_cursor (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  provider text not null,
  entity text not null default 'person' check (entity in ('person', 'company', 'deal')),
  cursor text,
  last_pull_at timestamptz,
  last_push_at timestamptz,
  pulled integer not null default 0,
  pushed integer not null default 0,
  rejected integer not null default 0,
  conflicts integer not null default 0,
  last_error text,
  updated_at timestamptz not null default now()
);
create unique index sync_cursor_ws_id_uq on sync_cursor (workspace_id, id);
create unique index sync_cursor_ws_provider_entity_uq on sync_cursor (workspace_id, provider, entity);
alter table sync_cursor enable row level security;
alter table sync_cursor force row level security;
create policy sync_cursor_tenant on sync_cursor as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table record_link (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  provider text not null,
  entity text not null default 'person' check (entity in ('person', 'company', 'deal')),
  external_id text not null,
  person_id uuid not null,
  remote_deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (workspace_id, person_id) references public.person (workspace_id, id) on delete cascade
);
create unique index record_link_ws_id_uq on record_link (workspace_id, id);
create unique index record_link_ws_external_uq on record_link (workspace_id, provider, entity, external_id);
create index record_link_ws_person_idx on record_link (workspace_id, person_id);
alter table record_link enable row level security;
alter table record_link force row level security;
create policy record_link_tenant on record_link as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table field_assertion (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  link_id uuid not null,
  field text not null,
  synced_value jsonb,
  local_at timestamptz,
  remote_at timestamptz,
  updated_at timestamptz not null default now(),
  foreign key (workspace_id, link_id) references record_link (workspace_id, id) on delete cascade
);
create unique index field_assertion_ws_link_field_uq on field_assertion (workspace_id, link_id, field);
alter table field_assertion enable row level security;
alter table field_assertion force row level security;
create policy field_assertion_tenant on field_assertion as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
