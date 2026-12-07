---
"@uncutsql/sqlite": patch
"@uncutsql/libsql": patch
"@uncutsql/d1": patch
---

Schema files and migrations accept `ALTER TABLE [schema.]t RENAME [COLUMN] a TO b`. References follow the new name as in SQLite; renames whose result cannot be predicted are refused.
