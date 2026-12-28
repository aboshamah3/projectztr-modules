-- Rename: Journey -> Campaign. Core now emits campaign.* events (migration 0024 rewrote stored
-- events the same way) and the actions are campaigns.* with `campaignId` / `campaignVersion`
-- fields. Rules saved before the rename are rewritten so they keep firing and running: the
-- trigger, the action id, and the two field names in the saved action input and conditions.
--
-- Down / restore:
--   update rule set trigger = replace(trigger, 'campaign.', 'journey.') where trigger like 'campaign.%';
--   update rule set action_id = replace(action_id, 'campaigns.', 'journeys.') where action_id like 'campaigns.%';
--   update rule set action_input = replace(replace(action_input::text, '"campaignId"', '"journeyId"'), '"campaignVersion"', '"journeyVersion"')::jsonb
--     where action_input::text like '%"campaign%';
--   update rule set conditions = replace(replace(conditions::text, 'campaignId', 'journeyId'), 'campaignVersion', 'journeyVersion')::jsonb
--     where conditions::text like '%campaign%';
-- (Before the rename no trigger or action id started with 'campaign.' / 'campaigns.'.)
update rule set trigger = replace(trigger, 'journey.', 'campaign.') where trigger like 'journey.%';
update rule set action_id = replace(action_id, 'journeys.', 'campaigns.') where action_id like 'journeys.%';
update rule set action_input = replace(replace(action_input::text, '"journeyId"', '"campaignId"'), '"journeyVersion"', '"campaignVersion"')::jsonb
  where action_input::text like '%"journey%';
update rule set conditions = replace(replace(conditions::text, 'journeyId', 'campaignId'), 'journeyVersion', 'campaignVersion')::jsonb
  where conditions::text like '%journey%';
