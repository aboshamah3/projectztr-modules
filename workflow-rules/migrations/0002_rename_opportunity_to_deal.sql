-- Rename: Opportunity -> Deal. Core now emits deal.created, deal.moved and deal.won (migration
-- 0021 rewrote stored events the same way) and the actions are deals.*. Rules saved before the
-- rename are rewritten so they keep firing and running: the trigger, the action id, and the field
-- name in the saved action input and conditions (core 0021 renamed it in stored payloads too).
--
-- Down / restore:
--   update rule set trigger = replace(trigger, 'deal.', 'opportunity.') where trigger like 'deal.%';
--   update rule set action_id = replace(action_id, 'deals.', 'opportunities.') where action_id like 'deals.%';
--   update rule set action_input = replace(action_input::text, '"dealId"', '"opportunityId"')::jsonb where action_input::text like '%"dealId"%';
--   update rule set conditions = replace(conditions::text, 'dealId', 'opportunityId')::jsonb where conditions::text like '%dealId%';
update rule set trigger = replace(trigger, 'opportunity.', 'deal.') where trigger like 'opportunity.%';
update rule set action_id = replace(action_id, 'opportunities.', 'deals.') where action_id like 'opportunities.%';
update rule set action_input = replace(action_input::text, '"opportunityId"', '"dealId"')::jsonb where action_input::text like '%"opportunityId"%';
update rule set conditions = replace(conditions::text, 'opportunityId', 'dealId')::jsonb where conditions::text like '%opportunityId%';
