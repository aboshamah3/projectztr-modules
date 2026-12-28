-- Enrichment cache (one row per lookup key: hashed name + domain + LinkedIn URL) and field
-- provenance (which provider gave which value, with its status, when).
create table cache (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  lookup_key text not null,
  person_id uuid references public.person(id) on delete set null,
  email text,
  title text,
  phone text,
  email_status text not null check (email_status in ('valid', 'invalid', 'risky', 'unknown', 'none')),
  provider text not null,
  confidence real not null default 0,
  cached_at timestamptz not null default now()
);
create unique index cache_ws_key_uq on cache (workspace_id, lookup_key);
create index cache_ws_person_idx on cache (workspace_id, person_id);
alter table cache enable row level security;
alter table cache force row level security;
create policy cache_tenant on cache as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table provenance (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  person_id uuid not null references public.person(id) on delete cascade,
  field text not null check (field in ('email', 'title', 'phone')),
  value text not null,
  provider text not null,
  status text not null check (status in ('valid', 'invalid', 'risky', 'unknown')),
  confidence real,
  at timestamptz not null default now()
);
create index provenance_ws_person_idx on provenance (workspace_id, person_id, at desc);
alter table provenance enable row level security;
alter table provenance force row level security;
create policy provenance_tenant on provenance as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
