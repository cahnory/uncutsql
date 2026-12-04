---
"@uncutsql/core": minor
"@uncutsql/sqlite": minor
"@uncutsql/d1": minor
"@uncutsql/libsql": minor
"@uncutsql/postgresql": minor
---

New optional `Dialect.editStatements` skips or retargets statements of a script and keeps the rest of the text; SQLite, D1, libSQL and PostgreSQL implement it. A refused edit fails with `StatementEditError`. `DiffDiagnostic.missing` names the missing object when `table` and `column` do not.
