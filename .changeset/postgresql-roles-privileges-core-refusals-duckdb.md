---
"@uncutsql/duckdb": patch
---

`fromDatabaseSchema` and lowering refuse the core lists that DuckDB does not model, privileges and default privileges, with `EncodeError`.
