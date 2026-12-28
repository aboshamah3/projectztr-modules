-- Launch link. Core now keeps one `campaign_launch` per run of a campaign (core
-- migration 0029); a VoyCiv campaign records the launch it sends for, so a launch's pause, resume
-- and cancel reach it. A plain uuid without a foreign key, like every core id here: the tool's
-- schema is dropped on uninstall without touching core tables.
--
-- Backfill: the launch of the campaign's auto-send limit (core 0029 gave every limit one), else the
-- launch core 0029 created for a VoyCiv campaign without a limit (its id is the VoyCiv campaign id).
-- When core's launch tables do not exist yet the column stays null and VoyCiv links it on the next
-- launch event (it matches by auto-send limit). Only fills null values, so re-running is safe.
--
-- Down / restore:
--   drop index if exists voyciv_campaign_ws_launch_idx;
--   alter table voyciv_campaign drop column launch_id;
alter table voyciv_campaign add column launch_id uuid;
create index voyciv_campaign_ws_launch_idx on voyciv_campaign (workspace_id, launch_id);
do $$
begin
  if to_regclass('public.campaign_launch') is not null then
    update voyciv_campaign v
       set launch_id = coalesce(
         (select l.launch_id from public.auto_send_limit l where l.id = v.auto_send_limit_id),
         (select cl.id from public.campaign_launch cl where cl.id = v.id))
     where v.launch_id is null;
  end if;
end
$$;
