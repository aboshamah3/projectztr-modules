-- Deals on bookings. `booking.deal_id` is the deal a booking moved (or was assigned to by hand with
-- booking.assign_deal); `needs_deal` marks a booking whose deal could not be told apart (the person
-- has several open deals and no link named one) until someone picks it. `booking_link` keeps every
-- booking link handed out: (person, deal, created_at, expires_at), so an incoming booking is matched
-- by invitee email to the most recent unexpired link for that person. deal_id is a plain id, as in
-- the payments tool: public.deal has no (workspace_id, id) key to reference, and RLS scopes reads.
--
-- Down / restore:
--   drop table booking_link;
--   alter table booking drop column needs_deal;
--   alter table booking drop column deal_id;
alter table booking add column deal_id uuid;
alter table booking add column needs_deal boolean not null default false;
create index booking_ws_deal_idx on booking (workspace_id, deal_id);

create table booking_link (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  person_id uuid not null,
  deal_id uuid,
  provider text not null check (provider ~ '^[a-z][a-z0-9-]{0,40}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  check (expires_at > created_at),
  foreign key (workspace_id, person_id) references public.person (workspace_id, id) on delete cascade
);
create index booking_link_ws_person_idx on booking_link (workspace_id, person_id, created_at desc);
alter table booking_link enable row level security;
alter table booking_link force row level security;
create policy booking_link_tenant on booking_link as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
