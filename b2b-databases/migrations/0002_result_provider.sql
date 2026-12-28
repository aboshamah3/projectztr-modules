-- The provider that found each result row (additive). A search already stores its provider
-- (`search.provider_id`); a row now carries it too, so results of searches at different providers
-- can be told apart. Rows written before this migration keep null: reads fall back to their search's
-- provider.
--
-- Down / restore:
--   alter table result drop column provider_id;
alter table result add column provider_id text;
