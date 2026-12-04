---
"uncutsql-vscode": major
---

Statements in a file are read in order: one that cannot apply is reported in Problems, and completion, Go to Definition, hover and rename follow `ALTER TABLE` and `DROP`. SQLite schema files accept the new statements of `@uncutsql/sqlite`.

Breaking: in SQLite, the table of a `CREATE INDEX` and the table or view of a `CREATE TRIGGER` must be declared earlier.
