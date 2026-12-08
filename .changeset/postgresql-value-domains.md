---
"@uncutsql/postgresql": minor
---

- `character varying(n)` and `character(n)` columns have `maxLength` in their semantic type.
- `toDataFlow` models casts, `CASE`, assignment casts and common text functions, and states value domains, so a data statement writing a value that can never fit its column, such as an over-long string, is refused.
- Value domains tell apart `time`, `timestamp` and `interval` precisions, types with and without time zone, `json` and `jsonb`, and `uuid`.
- A float written as text, and a float literal with more digits than `extra_float_digits = 0` prints, are no longer taken to be kept as written.
- A bare `character` is `character(1)`, so an explicit cast to it, which truncates silently, is no longer taken to keep the value; neither is `json` into `jsonb`, which drops duplicate keys.
