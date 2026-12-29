---
"@uncutsql/mysql-driver": minor
---

Migrations may hold a type-change guard, `ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_<n> CHECK (<any expression>)`, and `ALTER TABLE t` may drop guards with `DROP CHECK __uncutsql_guard_<n>` among its actions. A failed type-change guard that leads a script drops the earlier guards, deletes the progress row and fails with a "type change" message, recording nothing. MariaDB's protocol is unchanged.
