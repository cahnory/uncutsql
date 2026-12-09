---
"@uncutsql/sqlite": major
---

- Schema files and migrations accept `DELETE`, `INSERT … VALUES | DEFAULT VALUES`, `INSERT OR <verb>`, `ON CONFLICT` and `UPDATE … FROM`, and report each data statement's read and write sets. In the parsed AST, `Insert.or` replaces `orRollback` and `Insert.query` is absent for `DEFAULT VALUES`.
- In a script with `BEGIN … COMMIT`, `PRAGMA foreign_keys` inside the transaction and a data statement outside it are errors.
- An empty migration plan encodes to `BEGIN;` and `COMMIT;`.
- The language service can analyze and complete a script that follows other scripts.
- `sqlite_sequence` resolves in a schema that has ever held an `AUTOINCREMENT` table, as in SQLite, so compacted baselines replay in full.
