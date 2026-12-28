-- Inbox: replies sent from the Inbox are stored in the chat as outbound messages (direction 'out',
-- no Telegram message id until sent, tied to the core dispatch that carries them; one row per
-- dispatch), and a chat linked by hand remembers the contact point it wrote on the person, so
-- unlinking removes only what the link created.
--
-- Down / restore:
--   delete from telegram_message where direction = 'out';
--   drop index telegram_message_ws_dispatch_uq;
--   alter table telegram_message drop constraint telegram_message_out_dispatch_check;
--   alter table telegram_message drop column dispatch_id;
--   alter table telegram_message alter column message_id set not null;
--   alter table telegram_message drop constraint telegram_message_direction_check;
--   alter table telegram_message add constraint telegram_message_direction_check check (direction in ('in'));
--   alter table telegram_chat drop column link_contact_point_id;
--   alter table telegram_chat drop column link_created_contact_point;
alter table telegram_message drop constraint telegram_message_direction_check;
alter table telegram_message add constraint telegram_message_direction_check check (direction in ('in', 'out'));
alter table telegram_message alter column message_id drop not null;
alter table telegram_message add column dispatch_id uuid;
alter table telegram_message add constraint telegram_message_out_dispatch_check
  check ((direction = 'in' and dispatch_id is null and message_id is not null) or (direction = 'out' and dispatch_id is not null));
create unique index telegram_message_ws_dispatch_uq on telegram_message (workspace_id, dispatch_id);

alter table telegram_chat add column link_contact_point_id uuid;
alter table telegram_chat add column link_created_contact_point boolean not null default false;
