---
"@uncutsql/postgresql": minor
---

Schema files accept `CREATE [UNIQUE] INDEX CONCURRENTLY`. Migrations that create, change or drop such an index are refused until concurrent builds are supported.
