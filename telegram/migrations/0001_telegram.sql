-- Telegram: the private chats that wrote to the bot first (a bot can only message those) and their
-- inbound messages, threaded per chat. Every table is tenant-scoped (forced RLS, standard policy);
-- references to public.person go by (workspace_id, id), so a row can never point at another
-- workspace's person, and a chat or message keeps (person unlinked) when the person is deleted.
create table telegram_chat (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  chat_id text not null check (chat_id ~ '^[1-9][0-9]{0,15}$'),
  name text not null default '' check (length(name) <= 300),
  username text check (username is null or username ~ '^[A-Za-z0-9_]{1,64}$'),
  person_id uuid,
  first_inbound_at timestamptz not null,
  last_inbound_at timestamptz not null,
  blocked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (workspace_id, person_id) references public.person (workspace_id, id) on delete set null (person_id)
);
create unique index telegram_chat_ws_id_uq on telegram_chat (workspace_id, id);
create unique index telegram_chat_ws_chat_uq on telegram_chat (workspace_id, chat_id);
create index telegram_chat_ws_person_idx on telegram_chat (workspace_id, person_id);
create index telegram_chat_ws_last_idx on telegram_chat (workspace_id, last_inbound_at desc);
alter table telegram_chat enable row level security;
alter table telegram_chat force row level security;
create policy telegram_chat_tenant on telegram_chat as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));

create table telegram_message (
  id uuid primary key default gen_random_uuid(),
  workspace_id text not null,
  chat_ref uuid not null,
  person_id uuid,
  message_id bigint not null check (message_id > 0),
  direction text not null default 'in' check (direction in ('in')),
  body text not null default '' check (length(body) <= 10000),
  received_at timestamptz not null,
  created_at timestamptz not null default now(),
  foreign key (workspace_id, chat_ref) references telegram_chat (workspace_id, id) on delete cascade,
  foreign key (workspace_id, person_id) references public.person (workspace_id, id) on delete set null (person_id)
);
create unique index telegram_message_ws_chat_msg_uq on telegram_message (workspace_id, chat_ref, message_id);
create index telegram_message_ws_chat_idx on telegram_message (workspace_id, chat_ref, received_at desc);
create index telegram_message_ws_person_idx on telegram_message (workspace_id, person_id, received_at desc);
alter table telegram_message enable row level security;
alter table telegram_message force row level security;
create policy telegram_message_tenant on telegram_message as permissive for all to ztr_app
  using (workspace_id = nullif(current_setting('app.workspace_id', true), ''))
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), ''));
