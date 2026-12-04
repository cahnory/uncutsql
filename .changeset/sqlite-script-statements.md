---
"@uncutsql/sqlite": major
"@uncutsql/d1": major
"@uncutsql/libsql": major
---

Schema files accept `DROP TABLE | INDEX | VIEW | TRIGGER`, `ALTER TABLE … RENAME TO` and `ADD [COLUMN]`, and `INSERT [OR ROLLBACK] INTO … SELECT`, `UPDATE` and `SELECT`, whose names are checked and which change nothing. This covers what `uncutsql generate` writes. `IF NOT EXISTS` has no effect over an equal object and is refused over a different one.

Breaking: the `Statement` union gains members. In `@uncutsql/libsql`, each schema rule applies to the schema as it stands after the statement, and `libsqlDiagnostics` is now a `SqliteStatementRule`.
