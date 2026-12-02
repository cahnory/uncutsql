---
"@uncutsql/postgresql": major
---

Accept much more real-world PostgreSQL in schema files:

- `CREATE SEQUENCE`, `nextval(…)` defaults, `smallserial`/`serial`/`bigserial` columns, and `ALTER SEQUENCE … OWNED BY`, with migrations that switch between `serial` and identity columns.
- `CREATE FUNCTION` with dollar-quoted bodies (bodies are kept as opaque text). Function calls in defaults, `CHECK` constraints, generated columns, indexes and views resolve against built-in functions and your declarations.
- `DECLARE EXTERNAL TABLE` and `DECLARE EXTERNAL FUNCTION`, for objects another tool owns (for example Supabase's `auth.users`): foreign keys, views and calls can reference them, and migrations never create, alter or drop them.
- Out-of-line `ALTER TABLE … ADD [CONSTRAINT …]` and `ALTER TABLE … ALTER COLUMN … SET DEFAULT`, as `pg_dump` writes them.
- `CREATE MATERIALIZED VIEW`, index access methods (`USING gin`, …), operator classes and `INCLUDE (…)` columns.
- In expressions and views: `ANY`/`SOME`/`ALL` comparisons, JSON (`->`, `->>`, `@>`, `<@`) and regex operators, subqueries, non-recursive `WITH`, and parenthesized joins.
- Editor: functions appear in Outline, foreign keys to external tables navigate to their declarations, and rename also edits the names used in `ALTER TABLE`.

Breaking:

- A foreign key or view target that is neither declared nor external is now an `UndeclaredTable` or `UndeclaredColumn` diagnostic. Declare the object, or declare it with `DECLARE EXTERNAL` when another tool owns it.
- A call to an unknown function, a `nextval` on an undeclared sequence, and `currval`, `setval` or `lastval` in schema expressions are now diagnostics.
- Migration scripts can contain `CREATE [OR REPLACE] FUNCTION` and `DROP FUNCTION`: upgrade `@uncutsql/postgresql-driver` together with this package.
