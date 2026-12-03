---
"@uncutsql/postgresql": major
---

`COMMENT ON` is supported for schemas, tables, columns, views, materialized views, sequences, indexes, constraints, triggers, enum types, functions and extensions. Migrations write the comments of created and recreated objects, and a changed or removed comment on an object that stays is one `COMMENT ON` statement. Table and column comments reach code generation. The language service follows `COMMENT ON` target names.

The migration script format now includes `COMMENT ON`: a driver older than this release refuses such a script, so upgrade `@uncutsql/postgresql-driver` together with this package.
