# @uncutsql/postgresql

## 0.3.0

### Minor Changes

- 59160d5: **Breaking:** `COMMENT ON` is supported for schemas, tables, columns, views, materialized views, sequences, indexes, constraints, triggers, enum types, functions and extensions. Migrations write the comments of created and recreated objects, and a changed or removed comment on an object that stays is one `COMMENT ON` statement. Table and column comments reach code generation. The language service follows `COMMENT ON` target names.

  The migration script format now includes `COMMENT ON`: a driver older than this release refuses such a script, so upgrade `@uncutsql/postgresql-driver` together with this package.

- 974a3ff: **Breaking:** Schema files accept `CREATE [UNIQUE] INDEX CONCURRENTLY`, and migrations create and drop such indexes with `CONCURRENTLY` after their transaction.

  The script format gains statements after `COMMIT`, which older drivers refuse: upgrade `@uncutsql/postgresql-driver` together, to a release that applies them.

- e7dd32d: **Breaking:** PostgreSQL enum types are supported. `CREATE TYPE … AS ENUM` and user type names work on columns, arrays, defaults and casts; `ALTER TYPE … ADD VALUE` adds labels to the enum declared earlier; `DECLARE EXTERNAL TYPE … AS ENUM` declares an enum that UncutSQL does not manage. A label that is not in the enum is an `UnknownEnumValue` diagnostic, and `enum_ops` is accepted on enum columns. Enum migrations create, drop and rename enums, rename labels, add labels with a position, and retype columns to, from and between enums with `USING`. Removing or reordering labels is refused (`UnsupportedEnumValueRemoval`, `UnsupportedEnumValueOrder`). A label added in a migration can only be used in a later one (`NewEnumValueUsed`).

  Enum columns now resolve to their labels, so code generation emits a literal union for them. The migration script format now includes `CREATE TYPE`, `ALTER TYPE` and `DROP TYPE`: a driver older than this release refuses such a script, so upgrade `@uncutsql/postgresql-driver` together with this package.

- 2b1a582: **Breaking:** PostgreSQL extensions are supported. `CREATE EXTENSION [IF NOT EXISTS] name [SCHEMA s] [VERSION v]` declares a managed extension, and `DECLARE EXTERNAL EXTENSION` declares one that another tool installs. A declared extension makes its types, functions, index access methods and operator classes usable. The catalog covers the initial extensions only, and another name is `UnknownExtension`. Migrations create, update and drop managed extensions and never touch external ones. Diagnostics: `UnknownExtension`, `UndeclaredType`, `UndeclaredIndexMethod` and `UndeclaredOperatorClass`.

  Breaking: an index whose default operator class comes from an extension now needs that extension declared, otherwise it reports `UndeclaredOperatorClass`. The script format now includes `CREATE EXTENSION`, `ALTER EXTENSION` and `DROP EXTENSION`, so upgrade `@uncutsql/postgresql-driver` together.

- 019feb2: **Breaking:** Add `restoreDefinitions`, which parses PostgreSQL's deparsed definitions into a canonical database model, and `schemaParts`, which writes a model as schema files. Expressions accept `~~`, `~~*`, `!~~` and `!~~*`, the operator spellings of `LIKE` and `ILIKE`.
- 2b1a582: **Breaking:** PostgreSQL triggers are supported. `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER` on declared tables and views is parsed, checked, formatted and migrated, and `EXECUTE FUNCTION` calls a declared or external trigger function. Limits: there are no trigger renames, and `DROP TRIGGER`, `ALTER TRIGGER`, `ENABLE TRIGGER` and `DISABLE TRIGGER` are rejected. A changed trigger is dropped early in the migration and recreated late, never altered in place. The language service outlines triggers and supports navigation and rename through them.

  Breaking: the script format includes `CREATE TRIGGER` and `DROP TRIGGER`, so upgrade `@uncutsql/postgresql-driver` together.

### Patch Changes

- Updated dependencies [5a4c78e]
- Updated dependencies [59160d5]
- Updated dependencies [e7dd32d]
- Updated dependencies [2b1a582]
- Updated dependencies [9191bd6]
- Updated dependencies [520eed0]
- Updated dependencies [2b1a582]
- Updated dependencies [a6c0b55]
  - @uncutsql/core@0.4.0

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
