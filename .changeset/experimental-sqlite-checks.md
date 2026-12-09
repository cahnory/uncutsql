---
"@uncutsql/d1": patch
"@uncutsql/libsql": patch
---

Through the shared SQLite analysis, `generate` and `finalize` print a cost preview, and refuse a migration that would write a value its column cannot hold or would store altered, such as a table rebuild with `INTEGER DEFAULT '0012'`.
