---
"@uncutsql/sqlite": patch
"@uncutsql/postgresql": patch
"@uncutsql/libsql": patch
---

Replay refuses a `CREATE INDEX` that names a column its table does not have (`UndeclaredColumn`), as the database does. It was accepted before, so `generate` and `check` now report such schema sources, and `rebase` asks about such a statement.

In libSQL, a vector index on a missing column is now `UndeclaredColumn` instead of `VectorIndexColumn`.
