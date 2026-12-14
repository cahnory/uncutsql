---
"@uncutsql/duckdb": patch
---

`generate` refuses a table rename to another schema with `UnsupportedNamespaceChange`, because DuckDB cannot move a table between schemas.
