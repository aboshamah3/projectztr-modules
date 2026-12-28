create table result (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  contact_point_id uuid not null references public.contact_point(id) on delete cascade,
  provider text not null,
  status text not null check (status in ('valid', 'invalid', 'risky', 'unknown')),
  reason text,
  checked_at timestamptz not null default now()
);
create index result_ws_cp_idx on result (workspace_id, contact_point_id, checked_at desc);
alter table result enable row level security;
alter table result force row level security;
create policy result_tenant on result as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
