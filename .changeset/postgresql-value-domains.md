---
"@uncutsql/postgresql": minor
---

- `character varying(n)` and `character(n)` columns have `maxLength` in their semantic type.
- `toDataFlow` models casts, `CASE`, assignment casts and common text functions, and states value domains, so a data statement writing a value that can never fit its column, such as an over-long string, is refused.
