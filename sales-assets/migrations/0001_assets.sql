-- Sales assets: one row per generated asset (the Marp markdown and the rendered PDF), and the
-- attachments that tie an asset to a journey step. The attachment references the asset by
-- (workspace_id, id), so a row can never point at another workspace's asset. A journey step has
-- no id of its own in core's journey view, so the attachment stores the journey id and the step
-- number; the attach action checks both through core (journeys.get, under RLS), not by a foreign key.
create table asset (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  kind text not null check (kind in ('one_pager', 'case_study', 'proposal')),
  title text not null check (length(title) between 1 and 200),
  brief text not null check (length(brief) <= 8000),
  markdown text not null check (length(markdown) <= 40000),
  pdf bytea not null,
  pdf_bytes integer not null check (pdf_bytes >= 0),
  pages integer not null check (pages >= 1),
  origin text not null check (origin in ('ai', 'edited')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index asset_ws_id_uq on asset (workspace_id, id);
create index asset_ws_created_idx on asset (workspace_id, created_at desc);
alter table asset enable row level security;
alter table asset force row level security;
create policy asset_tenant on asset as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table asset_attachment (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  asset_id uuid not null,
  journey_id uuid not null,
  step_position integer not null check (step_position >= 1),
  created_at timestamptz not null default now(),
  foreign key (workspace_id, asset_id) references asset (workspace_id, id) on delete cascade,
  unique (workspace_id, asset_id, journey_id, step_position)
);
create index asset_attachment_ws_journey_idx on asset_attachment (workspace_id, journey_id);
alter table asset_attachment enable row level security;
alter table asset_attachment force row level security;
create policy asset_attachment_tenant on asset_attachment as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
