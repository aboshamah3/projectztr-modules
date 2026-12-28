-- A started search moves on the server, one provider page per step, through the
-- tool's refresh job (additive).
--
-- - status `stopped_at_budget`: the run's confirmed maximum or a workspace spend cap refused the next page.
-- - fetching_at / fetching_offset: set and committed before a page whose vendor call bills again when it is
--   repeated; cleared when the page's rows and cursor are committed. A mark older than five minutes means
--   the page may have been billed and lost: it is counted as spent and fetched again.
-- - retry_micros: what was counted for such lost pages (the search's cost may then be higher than the
--   provider's bill; never lower).
--
-- Down / restore:
--   alter table search drop column retry_micros, drop column fetching_offset, drop column fetching_at;
--   update search set status = 'stopped_cost_cap' where status = 'stopped_at_budget';
--   alter table search drop constraint search_status_check;
--   alter table search add constraint search_status_check
--     check (status in ('counted', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled', 'stopped_cost_cap'));
alter table search drop constraint search_status_check;
alter table search add constraint search_status_check
  check (status in ('counted', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled', 'stopped_cost_cap', 'stopped_at_budget'));
alter table search add column fetching_at timestamptz;
alter table search add column fetching_offset integer;
alter table search add column retry_micros bigint not null default 0;
create index search_ws_running_idx on search (workspace_id, updated_at) where status = 'running';
