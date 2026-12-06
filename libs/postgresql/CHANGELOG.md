# @uncutsql/postgresql

## 0.6.0

### Minor Changes

- d98b448: The language service's `analyze` returns the parse result as `ast`, so the editor parses each document once, and declared tables and columns carry a `subject`. Mapper hovers in the VS Code extension use both. Without them, the editor keeps its existing features and shows no mapper hovers.
- b1de51e: **Breaking:** Replace type conversion warnings with reviewed loss and failure decisions. Generated migrations can guard against rounding and other conversion losses, and use validated fallback literals for failed conversions where PostgreSQL allows them.

  The `TypeConversion` warning is no longer emitted for non-enum casts. Lowering reports `UnresolvedTypeChange` for a type change without its loss or failure answers: pass `dialect.typeChange` to `resolveMigrationDecisions`.

### Patch Changes

- Updated dependencies [150aefd]
- Updated dependencies [d98b448]
- Updated dependencies [b1de51e]
  - @uncutsql/codec@0.3.0
  - @uncutsql/core@0.9.0

## 0.5.2

### Patch Changes

- Updated dependencies [e6cb9c6]
  - @uncutsql/core@0.8.0

## 0.5.1

### Patch Changes

- Updated dependencies [589548c]
  - @uncutsql/core@0.7.0

## 0.5.0

### Minor Changes

- a2a0d82: Run on Node.js 22.19 or later instead of 24.11. The SQLite, Cloudflare D1 and libSQL drivers still need Node.js 24.11 or later: the SQLite and D1 drivers check migration scripts with `node:sqlite` features that Node.js 22 does not have, and the libSQL driver builds on the SQLite one.

### Patch Changes

- Updated dependencies [a2a0d82]
  - @uncutsql/codec@0.2.0
  - @uncutsql/core@0.6.0

## 0.4.0

### Minor Changes

- c6ee8c6: New optional `Dialect.editStatements` skips or retargets statements of a script and keeps the rest of the text; SQLite, D1, libSQL and PostgreSQL implement it. A refused edit fails with `StatementEditError`. `DiffDiagnostic.missing` names the missing object when `table` and `column` do not.
- 24f2a7e: `Dialect.toDatabaseSchema` accepts `options.onExternalUse`, which reports what references resolved against externals when `Dialect.supportsExternals` is true (PostgreSQL). `MigrationSource` and its down SQL accept `externals`, what that SQL relies on.
- 043ff3e: The language service reports statements that cannot apply in order at their position, and completion, go to definition and rename follow `ALTER TABLE`, `ALTER TYPE` and `DROP` inside a file.
- c6ee8c6: **Breaking:** Schema files accept the statements `uncutsql generate` writes, applied in order: `DROP` of tables, indexes, views, materialized views, triggers, types, sequences, functions, schemas and extensions; more `ALTER TABLE`, `ALTER TYPE`, `ALTER SEQUENCE` and `ALTER EXTENSION` actions; `COMMENT ON … IS NULL`; `BEGIN`, `COMMIT`, `LOCK TABLE`, `INSERT INTO … SELECT` and temporary tables. See the README for the forms and their limits.

  Breaking: `ALTER TABLE … SET DEFAULT` replaces an existing default and a second `COMMENT ON` replaces the first, instead of failing (`DuplicateDefault` and `DuplicateComment` are gone). Some error codes and messages changed. The `Statement` union and the grammar's member types gain members, and `AlterType` and `AlterSequence` are now unions.

- 74a41cc: `Dialect.toDatabaseSchema` accepts `options.externals`, which seeds the structure with externals declared elsewhere when `Dialect.supportsExternals` is true (PostgreSQL). `changedExternals` lists the externals that are new or changed between two sets.

### Patch Changes

- Updated dependencies [d933ebf]
- Updated dependencies [6d49b58]
- Updated dependencies [c6ee8c6]
- Updated dependencies [24f2a7e]
- Updated dependencies [74a41cc]
  - @uncutsql/core@0.5.0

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
