---
"@uncutsql/cli": minor
"@uncutsql/core": minor
"@uncutsql/d1": minor
"@uncutsql/libsql": minor
"@uncutsql/postgresql": minor
"@uncutsql/sqlite": minor
---

Authored writes are checked to fit their columns on PostgreSQL, SQLite, libSQL and D1:

- `finalize`, `generate` and `rebase` refuse a value that can never fit its column, a SQLite literal the column would store altered, and a value the engine may alter without a trace. Write the conversion with `CAST` to accept the last one.
- Dialects answer through a new `fitGuard` hook. No guard is written into migrations: a dialect that answers `Guard` is refused.
