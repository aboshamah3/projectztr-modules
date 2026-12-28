-- Rename: Journey -> Campaign. Core renamed its `journey` table to `campaign` (core migration
-- 0024); an attachment's reference to the campaign step is renamed the same way. Renames only:
-- every attachment is kept, and the unique (workspace_id, asset_id, campaign_id, step_position)
-- constraint follows the column.
--
-- Down / restore:
--   alter index asset_attachment_ws_campaign_idx rename to asset_attachment_ws_journey_idx;
--   alter table asset_attachment rename column campaign_id to journey_id;
alter table asset_attachment rename column journey_id to campaign_id;
alter index asset_attachment_ws_journey_idx rename to asset_attachment_ws_campaign_idx;
