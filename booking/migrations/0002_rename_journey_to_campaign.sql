-- Rename: Journey -> Campaign. The count of campaign enrollments a booking ended is renamed the
-- same way as core's `journey` -> `campaign` (core migration 0024). Renames only: every value is
-- kept.
--
-- Down / restore:
--   alter table booking rename column campaigns_ended to journeys_ended;
alter table booking rename column journeys_ended to campaigns_ended;
