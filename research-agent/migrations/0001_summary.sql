-- One research summary per company domain and workspace, reused for 30 days. `claims` is a list of
-- { text, sourceUrl }; `sources` is the list of pages the summary was read from (url, title).
create table summary (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  domain text not null,
  claims jsonb not null default '[]'::jsonb,
  sources jsonb not null default '[]'::jsonb,
  provider text not null,
  generated_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create unique index summary_ws_domain_uq on summary (workspace_id, domain);
create index summary_ws_expires_idx on summary (workspace_id, expires_at);
alter table summary enable row level security;
alter table summary force row level security;
create policy summary_tenant on summary as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
