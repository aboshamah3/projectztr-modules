-- Intent signals: one watch is one provider run over keywords for one source (hiring, technology or
-- news); every item it finds is a signal. A signal may belong to a person (the watch named one, or a
-- human attached it); only those feed the intent score. Signals reference watch and person by
-- (workspace_id, id), so a row can never point at another workspace's row.
create table watch (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  name text not null,
  source text not null check (source in ('hiring', 'technology', 'news')),
  keywords text[] not null,
  person_id uuid,
  external_id text not null,
  provider_id text,
  max_items integer not null check (max_items >= 1),
  status text not null check (status in ('running', 'succeeded', 'failed', 'timed_out', 'cancelled', 'stopped_cost_cap')),
  cost_micros bigint not null default 0,
  cap_micros bigint,
  next_offset integer not null default 0,
  signal_count integer not null default 0,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (workspace_id, person_id) references public.person (workspace_id, id) on delete cascade
);
create unique index watch_ws_id_uq on watch (workspace_id, id);
create unique index watch_ws_external_uq on watch (workspace_id, external_id);
create index watch_ws_created_idx on watch (workspace_id, created_at desc);
alter table watch enable row level security;
alter table watch force row level security;
create policy watch_tenant on watch as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table signal (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  watch_id uuid not null,
  kind text not null,
  url text not null,
  author text,
  body text not null,
  observed_at timestamptz not null,
  person_id uuid,
  created_at timestamptz not null default now(),
  foreign key (workspace_id, watch_id) references watch (workspace_id, id) on delete cascade,
  foreign key (workspace_id, person_id) references public.person (workspace_id, id) on delete cascade
);
create unique index signal_ws_watch_url_uq on signal (workspace_id, watch_id, url);
create index signal_ws_person_idx on signal (workspace_id, person_id, observed_at desc);
create index signal_ws_observed_idx on signal (workspace_id, observed_at desc);
alter table signal enable row level security;
alter table signal force row level security;
create policy signal_tenant on signal as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
