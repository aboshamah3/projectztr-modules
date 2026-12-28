-- Personalized pages: templates (Puck-compatible JSON data), one page per person and template
-- (served at /p/pages.<workspace>.<key>; the key is 128 random bits), and views (one row per page
-- and browser session, so `page.viewed` is emitted once per session).
create table template (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  name text not null check (length(name) between 1 and 120),
  data jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index template_ws_updated_idx on template (workspace_id, updated_at desc);
alter table template enable row level security;
alter table template force row level security;
create policy template_tenant on template as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

-- person_id becomes null when the person is deleted: the page then answers 410, not 404.
create table page (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  key text not null check (key ~ '^[A-Za-z0-9_-]{22,128}$'),
  person_id uuid references public.person(id) on delete set null,
  template_id uuid not null references template(id) on delete restrict,
  vars jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  archived_at timestamptz
);
create unique index page_ws_key_uq on page (workspace_id, key);
create index page_ws_person_idx on page (workspace_id, person_id, created_at desc);
create index page_ws_template_idx on page (workspace_id, template_id);
alter table page enable row level security;
alter table page force row level security;
create policy page_tenant on page as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

-- view_id is the random per-browser-session id core puts in the `ztr_pv` cookie (not a person id).
create table page_view (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  page_id uuid not null references page(id) on delete cascade,
  view_id text not null check (length(view_id) between 1 and 128),
  viewed_at timestamptz not null default now()
);
create unique index page_view_ws_page_session_uq on page_view (workspace_id, page_id, view_id);
create index page_view_ws_viewed_idx on page_view (workspace_id, viewed_at desc);
alter table page_view enable row level security;
alter table page_view force row level security;
create policy page_view_tenant on page_view as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
