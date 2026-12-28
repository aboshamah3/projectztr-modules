-- Fetch cache of the scraping module: the last fetched copy of each URL, per workspace.
create table page_cache (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  url_hash text not null,
  url text not null,
  host text not null,
  final_url text not null,
  provider text not null,
  status integer not null,
  title text not null default '',
  body_text text not null default '',
  links jsonb not null default '[]'::jsonb,
  fetched_at timestamptz not null default now()
);
create unique index page_cache_ws_url_uq on page_cache (workspace_id, url_hash);
create index page_cache_ws_host_idx on page_cache (workspace_id, host, fetched_at desc);
alter table page_cache enable row level security;
alter table page_cache force row level security;
create policy page_cache_tenant on page_cache as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
