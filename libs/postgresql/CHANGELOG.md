# @uncutsql/postgresql

## 0.2.0

### Minor Changes

- 1feeaaf: **Breaking:** Accept much more real-world PostgreSQL in schema files:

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

- 6328dbe: Completion of table and column names in the editor at `REFERENCES`, key lists, `CREATE INDEX` and `ALTER TABLE`. Tables outside `public`, external ones included, are inserted schema-qualified (`app.orders`), and typing a schema name (`app.`) suggests only that schema's tables.

### Patch Changes

- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
  - @uncutsql/core@0.3.0

## 0.1.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/core@0.2.1
  - @uncutsql/codec@0.1.1

## 0.1.0

### Minor Changes

- 6b7b447: First release of PostgreSQL 18 support: `@uncutsql/postgresql` reads and formats PostgreSQL schemas, writes migrations, resolves schemas for code generation and provides editor support; `@uncutsql/postgresql-driver` applies and rolls back migrations on a PostgreSQL 18 server.

### Patch Changes

- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
