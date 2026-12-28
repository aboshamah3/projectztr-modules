-- LinkedIn task queue: one row per thing a person does on LinkedIn by hand (send an invite, a
-- message, a follow-up, visit a profile). task references public.person by (workspace_id, id), so a
-- task can never point at another workspace's person, and goes with the person when it is deleted.
-- Tasks enqueued through the task.queue@1 capability keep the id the capability returned.
create table task (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  person_id uuid not null,
  kind text not null check (kind ~ '^[a-z][a-z_]{0,39}$'),
  status text not null default 'open' check (status in ('open', 'done', 'skipped')),
  due_at timestamptz not null default now(),
  note text check (note is null or length(note) <= 1000),
  source text not null default 'manual' check (source in ('manual', 'capability')),
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((status = 'open') = (completed_at is null)),
  foreign key (workspace_id, person_id) references public.person (workspace_id, id) on delete cascade
);
create unique index task_ws_id_uq on task (workspace_id, id);
create index task_ws_status_due_idx on task (workspace_id, status, due_at);
create index task_ws_person_idx on task (workspace_id, person_id, created_at desc);
create index task_ws_completed_idx on task (workspace_id, kind, completed_at) where status = 'done';
alter table task enable row level security;
alter table task force row level security;
create policy task_tenant on task as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
