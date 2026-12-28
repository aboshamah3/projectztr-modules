-- The outcome of the last push of each linked record (crm_sync.links, the Contacts CRM column):
-- when it was last sent and accepted, and the reason the CRM gave when it refused the last push
-- (null after an accepted push). Additive; existing links read as never pushed.
alter table record_link add column last_push_at timestamptz;
alter table record_link add column last_push_error text;
