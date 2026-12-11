---
"uncutsql-vscode": minor
---

SQLite schemas now parse every form of the syntax catalog: transactions and savepoints, any `PRAGMA`, `ANALYZE`, `REINDEX`, `VACUUM`, `ATTACH`, `DETACH` and `EXPLAIN`, the new `INSERT`, `UPDATE` and `DELETE` clauses, `ALTER TABLE … DROP COLUMN` with the SQLite 3.53 constraint actions, and `CREATE VIRTUAL TABLE`. A statement that is parsed but not supported yet, an opaque statement, or an unmatched transaction statement is shown as a problem at its statement, and virtual tables appear in the outline.
