---
"@uncutsql/postgresql-driver": major
---

The driver reads and applies the schema objects of `@uncutsql/postgresql`: materialized views with their indexes, options and access method, routines (procedures, window functions, SQL-standard bodies, support functions) and extended statistics, with their comments. `inspect` no longer refuses an index on a materialized view or extended statistics. The migration allowlist accepts `ALTER MATERIALIZED VIEW`, `REFRESH MATERIALIZED VIEW [CONCURRENTLY]`, `CREATE STATISTICS`, `ALTER STATISTICS`, `DROP STATISTICS`, `CREATE [OR REPLACE] PROCEDURE`, `ALTER FUNCTION | PROCEDURE | ROUTINE`, `DROP PROCEDURE | ROUTINE`, aggregates, event triggers, rules, policies, `CREATE OR REPLACE [CONSTRAINT] TRIGGER` and temporary sequences, in the migration transaction. `CALL`, `DO` and `EXECUTE` stay refused.

Breaking: older drivers refuse the scripts that use the new allowlist entries.

Breaking: the catalog fingerprint has new keys: the `views` entry (access method, tablespace, clustered index, role, extensions, column properties and TOAST options), the `functions` entry (object file, SQL body, support function and role) and a `statistics` entry, with a `statistics` row in `comments`. History rows written before them lack these keys and differ from the new fingerprint where the keys apply. `canonicalDatabaseSchema` keeps `statistics`.
