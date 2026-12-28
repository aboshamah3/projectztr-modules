-- Per-mailbox daily deliverability stats and the cap guard. channel_account has no (workspace_id, id)
-- key to reference, so mailbox_id is a plain uuid; the guard history references guard by
-- (workspace_id, id) so a row can never point at another workspace's guard.
create table mailbox_day (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  mailbox_id uuid not null,
  day date not null,
  sent integer not null default 0 check (sent >= 0),
  bounced integer not null default 0 check (bounced >= 0),
  complained integer not null default 0 check (complained >= 0),
  updated_at timestamptz not null default now()
);
create unique index mailbox_day_ws_mailbox_day_uq on mailbox_day (workspace_id, mailbox_id, day);
alter table mailbox_day enable row level security;
alter table mailbox_day force row level security;
create policy mailbox_day_tenant on mailbox_day as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table guard (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  mailbox_id uuid not null,
  reason text not null check (reason in ('bounce', 'complaint', 'both')),
  original_cap integer not null check (original_cap >= 1),
  halved_cap integer not null check (halved_cap >= 1),
  sends integer not null,
  bounce_rate numeric not null,
  complaint_rate numeric not null,
  opened_at timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index guard_ws_id_uq on guard (workspace_id, id);
create unique index guard_ws_mailbox_open_uq on guard (workspace_id, mailbox_id) where resolved_at is null;
alter table guard enable row level security;
alter table guard force row level security;
create policy guard_tenant on guard as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table guard_event (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  guard_id uuid not null,
  kind text not null check (kind in ('halved', 'resolved')),
  at timestamptz not null default now(),
  foreign key (workspace_id, guard_id) references guard (workspace_id, id) on delete cascade
);
create index guard_event_ws_guard_idx on guard_event (workspace_id, guard_id, at desc);
alter table guard_event enable row level security;
alter table guard_event force row level security;
create policy guard_event_tenant on guard_event as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
