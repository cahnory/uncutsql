---
"@uncutsql/mysql": major
"@uncutsql/mariadb": major
---

`canonicalDatabaseSchema` returns an `Effect<DatabaseSchema, EncodeError>` instead of throwing for a model it cannot write (an unsupported enum or comment), like the PostgreSQL and DuckDB functions of the same name.
