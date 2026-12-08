---
"@uncutsql/sqlite": minor
---

Data flows model casts, `CASE`, the common text functions, `coalesce`, `nullif` and affinity conversions, and state value domains:

- `finalize` and `generate` refuse (`NeverFits`) a write of a value that can never fit its column, such as `'12abc'` into a `STRICT` `INTEGER` column.
- They refuse (`AlteredLiteral`) a text literal or default that a numeric column would store as a differently spelled number, such as `'0012'`.
- A hand-written table copy no longer asks about the columns it copies unchanged.
- Generated TypeScript types are unchanged: non-numeric text in a numeric column is only labelled.
