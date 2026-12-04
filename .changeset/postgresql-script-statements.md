---
"@uncutsql/postgresql": major
---

Schema files accept the statements `uncutsql generate` writes, applied in order: `DROP` of tables, indexes, views, materialized views, triggers, types, sequences, functions, schemas and extensions; more `ALTER TABLE`, `ALTER TYPE`, `ALTER SEQUENCE` and `ALTER EXTENSION` actions; `COMMENT ON … IS NULL`; `BEGIN`, `COMMIT`, `LOCK TABLE`, `INSERT INTO … SELECT` and temporary tables. See the README for the forms and their limits.

Breaking: `ALTER TABLE … SET DEFAULT` replaces an existing default and a second `COMMENT ON` replaces the first, instead of failing (`DuplicateDefault` and `DuplicateComment` are gone). Some error codes and messages changed. The `Statement` union and the grammar's member types gain members, and `AlterType` and `AlterSequence` are now unions.
