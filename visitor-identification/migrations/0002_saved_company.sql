-- The company in Contacts a visiting company was saved as (`visitor_identification.companies.save`).
-- An organization id only: still nothing here references a person.
alter table visiting_company add column saved_organization_id uuid;
