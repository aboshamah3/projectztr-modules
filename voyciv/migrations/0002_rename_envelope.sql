-- Rename: Envelope -> Auto-send limit. Core renamed its `envelope` table to `auto_send_limit`
-- (core migration 0022); the campaign's reference to it is renamed the same way. Renames only:
-- every value is kept.
--
-- Down / restore:
--   alter index voyciv_campaign_ws_auto_send_limit_uq rename to voyciv_campaign_ws_envelope_uq;
--   alter table voyciv_campaign rename column auto_send_limit_id to envelope_id;
alter table voyciv_campaign rename column envelope_id to auto_send_limit_id;
alter index voyciv_campaign_ws_envelope_uq rename to voyciv_campaign_ws_auto_send_limit_uq;
