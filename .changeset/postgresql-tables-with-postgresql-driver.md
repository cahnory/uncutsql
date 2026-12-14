---
"@uncutsql/postgresql-driver": major
---

Partitioned tables, partitions, partitioned indexes and their clones are read from a live database instead of refused, and migration scripts accept every table and index form the PostgreSQL dialect parses before `COMMIT`: `ALTER TABLE` and `ALTER INDEX` forms, temporary and unlogged `CREATE TABLE`.

- Breaking: `inspectDatabase` no longer refuses `partition`, `partitioned table`, `partitioned index` and `trigger on partition`; key and foreign key constraints of an inspected model can carry `inherited`.
- Breaking: `ExtractDefinitions` gains `partitionKeys`; `extract` places a partition in its parent's part and omits the children of an omitted table; `canonicalDatabaseSchema` reduces the terms of `postgresql:partitionBy` as it does index terms.
- Breaking: a migration with `DETACH PARTITION … CONCURRENTLY` or `… FINALIZE` is refused by the script check, as is a concurrent index form in the body.
- `extract` no longer lists the storage and statistics targets of table columns as unsupported; it writes them. Index and materialized-view column settings are still listed.
