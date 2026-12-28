-- The offer brief, one immutable row per version (the highest version is the current brief), and the
-- record of which brief version each AI draft was grounded in.
create table brief (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  version integer not null check (version >= 1),
  -- The core `offer` row (public.offer) written for this version; drafts cite it as `offer:<id>`.
  offer_id uuid references public.offer(id) on delete set null,
  source text not null check (source in ('interview', 'form')),
  fields jsonb not null,
  created_at timestamptz not null default now(),
  unique (workspace_id, version)
);
create index brief_offer_idx on brief (workspace_id, offer_id);
alter table brief enable row level security;
alter table brief force row level security;
create policy brief_tenant on brief as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table grounding (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  dispatch_id text not null,
  brief_id uuid not null references brief(id) on delete cascade,
  brief_version integer not null,
  created_at timestamptz not null default now(),
  unique (workspace_id, dispatch_id)
);
create index grounding_brief_idx on grounding (workspace_id, brief_version);
alter table grounding enable row level security;
alter table grounding force row level security;
create policy grounding_tenant on grounding as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
