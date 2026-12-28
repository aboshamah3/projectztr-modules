-- Rename: Journey -> Campaign. Core renamed its `journey` table to `campaign` (core migration
-- 0024); a VoyCiv campaign's reference to the core campaign it runs is renamed the same way, and
-- the stored auto-pause reason that named the old noun reads the new one. Renames only: every
-- value is kept. (`voyciv_prospect.campaign_id` and `voyciv_event.campaign_id` are unchanged:
-- they point at `voyciv_campaign`.)
--
-- The exclusion reasons core returned before the rename and VoyCiv stored on its prospects (shown
-- in a launch's tallies next to the new ones) read the new codes too; VoyCiv has no list migration
-- of its own, so the list reason is rewritten here with the other two.
--
-- Down / restore:
--   update voyciv_prospect set reason = case reason when 'wrong_campaign' then 'wrong_journey' when 'not_in_list' then 'not_in_segment'
--     when 'auto_send_limit_exhausted' then 'envelope_exhausted' end where reason in ('wrong_campaign', 'not_in_list', 'auto_send_limit_exhausted');
--   update voyciv_campaign set auto_paused_reason = 'journey_paused' where auto_paused_reason = 'campaign_paused';
--   alter index voyciv_campaign_ws_campaign_idx rename to voyciv_campaign_ws_journey_idx;
--   alter table voyciv_campaign rename column campaign_id to journey_id;
alter table voyciv_campaign rename column journey_id to campaign_id;
alter index voyciv_campaign_ws_journey_idx rename to voyciv_campaign_ws_campaign_idx;
update voyciv_campaign set auto_paused_reason = 'campaign_paused' where auto_paused_reason = 'journey_paused';
update voyciv_prospect set reason = case reason when 'wrong_journey' then 'wrong_campaign' when 'not_in_segment' then 'not_in_list'
  when 'envelope_exhausted' then 'auto_send_limit_exhausted' end where reason in ('wrong_journey', 'not_in_segment', 'envelope_exhausted');
