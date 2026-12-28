-- Meeting booking: one row per booked meeting (unique per workspace, provider and the provider's
-- booking id, so a webhook delivered twice books once) and its history (booked, cancelled,
-- rescheduled). booking_event references booking by (workspace_id, id), so a row can never point
-- at another workspace's booking; booking references public.person by (workspace_id, id) for the
-- same reason, and keeps the meeting (person unlinked) when the person is deleted.
create table booking (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  provider text not null check (provider ~ '^[a-z][a-z0-9-]{0,40}$'),
  external_id text not null check (length(external_id) between 1 and 300),
  person_id uuid,
  status text not null default 'booked' check (status in ('booked', 'cancelled')),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  attendee_email text check (attendee_email is null or length(attendee_email) <= 320),
  attendee_name text check (attendee_name is null or length(attendee_name) <= 200),
  title text check (title is null or length(title) <= 300),
  journeys_ended integer not null default 0,
  stage_moved boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at >= starts_at),
  foreign key (workspace_id, person_id) references public.person (workspace_id, id) on delete set null (person_id)
);
create unique index booking_ws_id_uq on booking (workspace_id, id);
create unique index booking_ws_provider_external_uq on booking (workspace_id, provider, external_id);
create index booking_ws_person_idx on booking (workspace_id, person_id, starts_at desc);
create index booking_ws_starts_idx on booking (workspace_id, starts_at desc);
alter table booking enable row level security;
alter table booking force row level security;
create policy booking_tenant on booking as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table booking_event (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  booking_id uuid not null,
  kind text not null check (kind in ('booked', 'cancelled', 'rescheduled')),
  at timestamptz not null default now(),
  foreign key (workspace_id, booking_id) references booking (workspace_id, id) on delete cascade
);
create index booking_event_ws_booking_idx on booking_event (workspace_id, booking_id, at desc);
alter table booking_event enable row level security;
alter table booking_event force row level security;
create policy booking_event_tenant on booking_event as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
