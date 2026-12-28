-- Visitor identification: companies that visited the website, and each visit. Company level only:
-- nothing here references a person, and no IP address is stored.
-- visit references visiting_company by (workspace_id, id), so a visit can never point at another workspace's company.
create table visiting_company (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  domain text not null,
  visit_count integer not null default 0,
  first_seen_at timestamptz not null,
  last_seen_at timestamptz not null,
  created_at timestamptz not null default now()
);
create unique index visiting_company_ws_id_uq on visiting_company (workspace_id, id);
create unique index visiting_company_ws_domain_uq on visiting_company (workspace_id, domain);
create index visiting_company_ws_last_idx on visiting_company (workspace_id, last_seen_at desc);
alter table visiting_company enable row level security;
alter table visiting_company force row level security;
create policy visiting_company_tenant on visiting_company as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table visit (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  company_id uuid not null,
  provider text not null,
  pages text[] not null default '{}',
  visited_at timestamptz not null,
  created_at timestamptz not null default now(),
  foreign key (workspace_id, company_id) references visiting_company (workspace_id, id) on delete cascade
);
create unique index visit_ws_company_provider_at_uq on visit (workspace_id, company_id, provider, visited_at);
create index visit_ws_at_idx on visit (workspace_id, visited_at desc);
alter table visit enable row level security;
alter table visit force row level security;
create policy visit_tenant on visit as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
