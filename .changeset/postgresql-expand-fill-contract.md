---
"@uncutsql/postgresql": minor
"@uncutsql/postgresql-driver": minor
---

A PostgreSQL migration that answers `migrate` is laid out as expand, fill and contract, and so is its down:

- A removed table or column, a retyped column and a removed enum label answered `migrate` are split into expand, fill and contract. A removed label rebuilds its enum type; PostgreSQL still refuses a removed label answered otherwise.
- The old object is renamed to `__uncutsql_old_<name>` when the new schema reuses its name. `generate` refuses a temporary name that already exists, or one longer than 63 bytes.
- A retyped column keeps its declared position. When it is not the last column, up and down re-create the table's tail, which rewrites the table under an exclusive lock held until the migration commits. A table that reaches 1400 column numbers gets a `ColumnNumberLimit` warning.
- The driver accepts the temporary `__uncutsql_old_` names.
