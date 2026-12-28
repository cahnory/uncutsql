---
"@uncutsql/postgresql": patch
"@uncutsql/mysql": patch
"@uncutsql/duckdb": patch
---

`fromDatabaseSchema`, lowering and canonical models refuse the core list `virtualTables` by name with `EncodeError`.
