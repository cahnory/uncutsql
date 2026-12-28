---
"@uncutsql/d1": minor
"@uncutsql/d1-driver": patch
"@uncutsql/libsql": minor
"@uncutsql/libsql-driver": patch
---

Cloudflare D1 and libSQL take SQLite's virtual tables and check `ATTACH` and `DETACH`, which their drivers still refuse to run. Each README lists the modules the engine ships. The D1 driver applies, adopts, extracts and rolls back databases with FTS5 tables.
