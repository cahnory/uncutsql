---
"@uncutsql/postgresql": major
---

Add `restoreDefinitions`, which parses PostgreSQL's deparsed definitions into a canonical database model, and `schemaParts`, which writes a model as schema files. Expressions accept `~~`, `~~*`, `!~~` and `!~~*`, the operator spellings of `LIKE` and `ILIKE`.
