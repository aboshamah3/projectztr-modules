-- WhatsApp: message templates (with their review status at Meta), the last inbound message per
-- contact (the start of the 24-hour customer-service window) and inbound messages, threaded per
-- contact. Every table is tenant-scoped (forced RLS, standard policy); references to
-- public.person go by (workspace_id, id), so a row can never point at another workspace's person,
-- and the message keeps (person unlinked) when the person is deleted.
create table whatsapp_template (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  name text not null check (length(name) between 1 and 512 and name ~ '^[a-z0-9_]+$'),
  language text not null check (language ~ '^[a-z]{2,3}(_[A-Za-z]{2,4})?$'),
  category text not null default 'utility' check (category in ('marketing', 'utility', 'authentication')),
  body text not null default '' check (length(body) <= 1024),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'paused', 'disabled')),
  status_reason text check (status_reason is null or length(status_reason) <= 300),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index whatsapp_template_ws_id_uq on whatsapp_template (workspace_id, id);
create unique index whatsapp_template_ws_name_lang_uq on whatsapp_template (workspace_id, name, language);
alter table whatsapp_template enable row level security;
alter table whatsapp_template force row level security;
create policy whatsapp_template_tenant on whatsapp_template as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table whatsapp_contact (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  phone text not null check (phone ~ '^\+[1-9][0-9]{6,14}$'),
  person_id uuid,
  last_inbound_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (workspace_id, person_id) references public.person (workspace_id, id) on delete set null (person_id)
);
create unique index whatsapp_contact_ws_id_uq on whatsapp_contact (workspace_id, id);
create unique index whatsapp_contact_ws_phone_uq on whatsapp_contact (workspace_id, phone);
create index whatsapp_contact_ws_person_idx on whatsapp_contact (workspace_id, person_id);
create index whatsapp_contact_ws_last_idx on whatsapp_contact (workspace_id, last_inbound_at desc);
alter table whatsapp_contact enable row level security;
alter table whatsapp_contact force row level security;
create policy whatsapp_contact_tenant on whatsapp_contact as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table whatsapp_message (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  contact_id uuid not null,
  person_id uuid,
  provider text not null check (provider ~ '^[a-z][a-z0-9-]{0,40}$'),
  external_id text not null check (length(external_id) between 1 and 300),
  direction text not null default 'in' check (direction in ('in')),
  body text not null default '' check (length(body) <= 10000),
  received_at timestamptz not null,
  created_at timestamptz not null default now(),
  foreign key (workspace_id, contact_id) references whatsapp_contact (workspace_id, id) on delete cascade,
  foreign key (workspace_id, person_id) references public.person (workspace_id, id) on delete set null (person_id)
);
create unique index whatsapp_message_ws_provider_external_uq on whatsapp_message (workspace_id, provider, external_id);
create index whatsapp_message_ws_contact_idx on whatsapp_message (workspace_id, contact_id, received_at desc);
create index whatsapp_message_ws_person_idx on whatsapp_message (workspace_id, person_id, received_at desc);
alter table whatsapp_message enable row level security;
alter table whatsapp_message force row level security;
create policy whatsapp_message_tenant on whatsapp_message as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
