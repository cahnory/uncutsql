---
"@uncutsql/sqlite": major
---

SQLite schemas parse every form of the syntax catalog (431 forms, 100% of the catalog, with rejection probes refused), and every statement gets a class and an effect:

- New statements: `ANALYZE`, `REINDEX`, `VACUUM`, `ATTACH`, `DETACH`, `EXPLAIN [QUERY PLAN]`, `SAVEPOINT`, `RELEASE`, `ROLLBACK TO`, `CREATE VIRTUAL TABLE` and the SQLite 3.53 `ALTER TABLE` constraint actions and `DROP COLUMN`. `ROLLBACK` and `ROLLBACK TO` restore the schema of their transaction or savepoint.
- `ATTACH`, `DETACH`, `CREATE VIRTUAL TABLE`, `CREATE TABLE … AS` and `PRAGMA legacy_alter_table = on` are refused with `NotModelledYet`; `PRAGMA writable_schema` with `OpaqueStatement`.
- Breaking: `PragmaForeignKeys` is replaced by `Pragma`, which reads any pragma name and prints names and values as written. `CREATE TABLE … AS` is refused with `NotModelledYet` instead of `UnsupportedSchemaStatement`.
