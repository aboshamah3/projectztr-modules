-- Rename: Opportunity -> Deal (core migration 0021 renamed public.opportunity to public.deal).
-- Renames only; every value is kept.
--
-- Down / restore:
--   alter table payment_link rename column deal_id to opportunity_id;
--   alter table payment_link rename column won_deal_id to won_opportunity_id;
alter table payment_link rename column opportunity_id to deal_id;
alter table payment_link rename column won_opportunity_id to won_deal_id;
