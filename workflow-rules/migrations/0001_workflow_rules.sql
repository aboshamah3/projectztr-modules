-- Workflow rules: outgoing webhook endpoints, event rules, and the deliveries rules queue.
-- Every table has workspace_id, forced RLS and the standard tenant policy. Child rows reference
-- their parents by (workspace_id, id), so a rule or delivery can never point at another
-- workspace's endpoint or rule. The endpoint's signing secret is never stored here: it is a
-- credential (`workflow-rules.out.<endpoint id>`) a human enters through a secure link.
create table endpoint (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  name text not null check (length(name) between 1 and 200),
  url text not null check (url ~ '^https://' and length(url) <= 2000),
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index endpoint_ws_id_uq on endpoint (workspace_id, id);
create index endpoint_ws_created_idx on endpoint (workspace_id, created_at desc);
alter table endpoint enable row level security;
alter table endpoint force row level security;
create policy endpoint_tenant on endpoint as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table rule (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  name text not null check (length(name) between 1 and 200),
  enabled boolean not null default true,
  trigger text not null check (trigger ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  conditions jsonb not null default '[]'::jsonb check (jsonb_typeof(conditions) = 'array'),
  action_type text not null check (action_type in ('webhook', 'run_action')),
  endpoint_id uuid,
  action_id text check (action_id is null or length(action_id) <= 200),
  action_input jsonb,
  max_runs_per_hour integer not null default 60 check (max_runs_per_hour between 1 and 1000),
  window_start timestamptz,
  window_count integer not null default 0,
  last_fired_at timestamptz,
  last_result jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((action_type = 'webhook' and action_id is null) or (action_type = 'run_action' and action_id is not null and endpoint_id is null)),
  foreign key (workspace_id, endpoint_id) references endpoint (workspace_id, id) on delete set null (endpoint_id)
);
create unique index rule_ws_id_uq on rule (workspace_id, id);
create index rule_ws_trigger_idx on rule (workspace_id, trigger) where enabled;
alter table rule enable row level security;
alter table rule force row level security;
create policy rule_tenant on rule as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table delivery (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  endpoint_id uuid not null,
  rule_id uuid,
  event_type text not null check (length(event_type) between 1 and 200),
  person_id uuid,
  payload jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'delivered', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default now(),
  last_status integer,
  last_error text check (last_error is null or length(last_error) <= 300),
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (workspace_id, endpoint_id) references endpoint (workspace_id, id) on delete cascade,
  foreign key (workspace_id, rule_id) references rule (workspace_id, id) on delete set null (rule_id)
);
create index delivery_ws_due_idx on delivery (workspace_id, next_attempt_at) where status = 'pending';
create index delivery_ws_endpoint_idx on delivery (workspace_id, endpoint_id, created_at desc);
create index delivery_ws_person_idx on delivery (workspace_id, person_id) where person_id is not null;
alter table delivery enable row level security;
alter table delivery force row level security;
create policy delivery_tenant on delivery as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
