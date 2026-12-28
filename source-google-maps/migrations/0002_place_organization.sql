-- A place is saved as a company: remember the organization it was saved as, next to the person
-- (`imported_person_id`) core's people.create returned. Additive; existing rows keep null.
--
-- Down / restore:
--   alter table place drop column imported_organization_id;
alter table place add column imported_organization_id uuid;
