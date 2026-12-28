-- Inbox: replies sent from the Inbox are stored in the thread as outbound messages (direction
-- 'out', tied to the core dispatch that carries them: provider 'dispatch', external_id = the
-- dispatch id, so a repeated reply stores once), and a thread linked by hand remembers the contact
-- point it wrote on the person, so unlinking removes only what the link created.
--
-- Down / restore:
--   delete from whatsapp_message where direction = 'out';
--   alter table whatsapp_message drop column dispatch_id;
--   alter table whatsapp_message drop constraint whatsapp_message_direction_check;
--   alter table whatsapp_message add constraint whatsapp_message_direction_check check (direction in ('in'));
--   alter table whatsapp_contact drop column link_contact_point_id;
--   alter table whatsapp_contact drop column link_created_contact_point;
alter table whatsapp_message drop constraint whatsapp_message_direction_check;
alter table whatsapp_message add constraint whatsapp_message_direction_check check (direction in ('in', 'out'));
alter table whatsapp_message add column dispatch_id uuid;
alter table whatsapp_message add constraint whatsapp_message_out_dispatch_check
  check ((direction = 'in' and dispatch_id is null) or (direction = 'out' and dispatch_id is not null));

alter table whatsapp_contact add column link_contact_point_id uuid;
alter table whatsapp_contact add column link_created_contact_point boolean not null default false;
