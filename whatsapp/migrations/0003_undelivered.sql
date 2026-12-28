-- A message WhatsApp accepted but could not deliver (Meta's webhook, `statuses[]` with status
-- `failed`): one row per message, so a webhook that arrives twice is recorded once, and the thread
-- shows the reply as failed with the reason. No phone number and no message text.
--
-- Down / restore:
--   drop table whatsapp_undelivered;
create table whatsapp_undelivered (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  provider text not null check (provider ~ '^[a-z][a-z0-9-]{0,40}$'),
  external_id text not null check (length(external_id) between 1 and 300),
  person_id uuid,
  dispatch_id uuid,
  code integer,
  reason text not null check (length(reason) between 1 and 300),
  created_at timestamptz not null default now(),
  foreign key (workspace_id, person_id) references public.person (workspace_id, id) on delete set null (person_id)
);
create unique index whatsapp_undelivered_ws_provider_external_uq on whatsapp_undelivered (workspace_id, provider, external_id);
create index whatsapp_undelivered_ws_dispatch_idx on whatsapp_undelivered (workspace_id, dispatch_id);
create index whatsapp_undelivered_ws_person_idx on whatsapp_undelivered (workspace_id, person_id);
alter table whatsapp_undelivered enable row level security;
alter table whatsapp_undelivered force row level security;
create policy whatsapp_undelivered_tenant on whatsapp_undelivered as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
