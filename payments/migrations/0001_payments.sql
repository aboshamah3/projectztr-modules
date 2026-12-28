-- Payments and invoices: one row per payment link the module created (unique per workspace,
-- provider and the provider's link id) and one invoice row per payment made through a link (unique
-- per workspace, provider and the provider's payment id, so a webhook delivered twice, or delivered
-- out of order, records the payment once). invoice references payment_link by (workspace_id, id), so an
-- invoice can never point at another workspace's link; payment_link references public.person by
-- (workspace_id, id) for the same reason, and keeps the link (person unlinked) when the person is
-- deleted. opportunity_id is a plain id: public.opportunity has no (workspace_id, id) key to
-- reference, and RLS scopes every read of it.
create table payment_link (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  provider text not null check (provider ~ '^[a-z][a-z0-9-]{0,40}$'),
  external_id text not null check (length(external_id) between 1 and 300),
  person_id uuid,
  opportunity_id uuid,
  amount_minor bigint not null check (amount_minor > 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  description text not null check (length(description) between 1 and 500),
  url text not null check (length(url) between 1 and 2000),
  status text not null default 'open' check (status in ('open', 'paid')),
  sent_at timestamptz,
  dispatch_id text check (dispatch_id is null or length(dispatch_id) <= 200),
  paid_at timestamptz,
  won_opportunity_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (workspace_id, person_id) references public.person (workspace_id, id) on delete set null (person_id)
);
create unique index payment_link_ws_id_uq on payment_link (workspace_id, id);
create unique index payment_link_ws_provider_external_uq on payment_link (workspace_id, provider, external_id);
create index payment_link_ws_person_idx on payment_link (workspace_id, person_id, created_at desc);
create index payment_link_ws_created_idx on payment_link (workspace_id, created_at desc);
alter table payment_link enable row level security;
alter table payment_link force row level security;
create policy payment_link_tenant on payment_link as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table invoice (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  link_id uuid not null,
  provider text not null check (provider ~ '^[a-z][a-z0-9-]{0,40}$'),
  external_id text not null check (length(external_id) between 1 and 300),
  status text not null check (status in ('pending', 'failed', 'paid')),
  amount_minor bigint check (amount_minor is null or amount_minor >= 0),
  currency text check (currency is null or currency ~ '^[A-Z]{3}$'),
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (workspace_id, link_id) references payment_link (workspace_id, id) on delete cascade
);
create unique index invoice_ws_provider_external_uq on invoice (workspace_id, provider, external_id);
create index invoice_ws_link_idx on invoice (workspace_id, link_id, created_at desc);
alter table invoice enable row level security;
alter table invoice force row level security;
create policy invoice_tenant on invoice as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
