---
"@uncutsql/postgresql": major
---

PostgreSQL triggers are supported. `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER` on declared tables and views is parsed, checked, formatted and migrated, and `EXECUTE FUNCTION` calls a declared or external trigger function. Limits: there are no trigger renames, and `DROP TRIGGER`, `ALTER TRIGGER`, `ENABLE TRIGGER` and `DISABLE TRIGGER` are rejected. A changed trigger is dropped early in the migration and recreated late, never altered in place. The language service outlines triggers and supports navigation and rename through them.

Breaking: the script format includes `CREATE TRIGGER` and `DROP TRIGGER`, so upgrade `@uncutsql/postgresql-driver` together.
