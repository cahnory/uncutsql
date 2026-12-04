---
"@uncutsql/sqlite": major
"@uncutsql/d1": major
"@uncutsql/libsql": major
---

SQLite, D1 and libSQL apply schema statements in the order they are written: the table of a `CREATE INDEX` and the table or view of a `CREATE TRIGGER` must be declared earlier (in a schema directory, in the same file or one that sorts before it). Diagnostics locate the failing statement. `BEGIN`, `BEGIN IMMEDIATE`, `COMMIT` and `PRAGMA foreign_keys=ON|OFF` are accepted and have no effect; other statements are reported as not supported yet.
