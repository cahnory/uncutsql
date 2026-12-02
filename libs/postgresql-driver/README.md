# @uncutsql/postgresql-driver

The PostgreSQL driver for [UncutSQL](../../README.md). It applies and rolls back migrations on a
**PostgreSQL 18** server, using [pg](https://node-postgres.com).

## Setup

```json
{
  "dialect": "@uncutsql/postgresql",
  "driver": "@uncutsql/postgresql-driver"
}
```

## Usage

The database target is a `postgresql://` (or `postgres://`) URI. Leave the password out of it
and provide it through `PGPASSWORD` or `~/.pgpass`, so it stays out of your shell history:

```sh
PGPASSWORD=… npx uncutsql apply "postgresql://app@db.example.com/app?sslmode=verify-full"
npx uncutsql down "postgresql://app@db.example.com/app"
```

The URI accepts the usual connection options, such as `sslmode`, `?host=/var/run/postgresql`
for a Unix socket, or libpq `options`. Error messages never show the password.

## What to expect

- **Managed schemas only.** The driver reads `public` and the schemas your migrations create.
  Other schemas, and objects that belong to extensions, are ignored: they are never compared or
  reported as drift. In a managed schema, an object UncutSQL does not support (such as an
  operator, a text search configuration or extended statistics) is refused by name.
- **Enum types.** Enum types of managed schemas are migrated and checked for drift: a label added,
  renamed or reordered by hand, and a type created, renamed or dropped outside UncutSQL, are
  reported. Columns and function signatures may use them, and external enums of other schemas.
  A live database with an enum owned by an extension in a managed schema is refused, with the type
  named. Domains, composite and range types are still refused.
- **Comments.** Comments on the objects of managed schemas are read and checked for drift: one
  added, changed or removed outside UncutSQL is reported, including one set before your driver
  read comments. Declare it with `COMMENT ON` in your schema files or remove it. The default
  comments of `public` and of extensions count as no comment. A live database is refused, with the
  object named, for a comment on a `NOT NULL` constraint, a constraint trigger's constraint, the
  index of a primary key or unique constraint, or an identity column's sequence. Comments on
  extension-owned objects, unmanaged schemas and external objects are ignored.
- **Extensions.** Columns, function arguments and results and indexes may use the types, index
  methods and operator classes of the
  [supported extensions](../postgresql/README.md#extensions), wherever they are installed; those
  of other extensions are refused by name. `pgvector` support is not yet tested against a server.
  Migrations create, update and drop the extensions declared with `CREATE EXTENSION`. A version
  changed outside UncutSQL is reported as drift; without a pinned `VERSION`, any installed
  version matches your schema files. An extension installed by hand in a managed schema such as
  `public` makes `apply` fail: drop it, or move it to a schema UncutSQL does not manage and
  declare it with `DECLARE EXTERNAL EXTENSION`.
- **Extensions are checked first.** Before running a script, `apply` fails with "Extensions are
  not available on the server: …", listing every problem, when an extension of your schema files
  is not on the server (or not at the pinned `VERSION`), is installed in another schema, has no
  update path to the pinned version, or must be created by a role that may not: an untrusted
  extension needs a superuser, a trusted one needs `CREATE` on the database. Extensions that only
  intermediate migrations create are not checked. The check also runs when nothing is pending, but
  not on `down`.
- **External objects are checked.** `apply` fails, listing every mismatch, when a declared
  external type, table, function or extension is missing or incompatible: enums need exactly the
  declared labels, in order (a label added by the type's owner fails until you declare it); columns
  need the declared types (modifiers included), `NOT NULL` and keys; functions need the declared
  argument types, result and any declared volatility; extensions need the declared schema and any
  pinned version. Extra columns and keys are accepted. The check also runs when nothing is pending, but not on `down`.
  Privileges on external objects are not checked.
- **Start from an empty `public` schema.** Objects in other schemas do not count, but extensions
  installed in `public` do. A `public` schema that already has tables, views, enum types or
  extensions but no UncutSQL history is refused: `adopt`, `extract` and `compact` are not available for PostgreSQL
  yet.
- **One transaction per migration.** If a statement fails, the error names the statement and
  includes PostgreSQL's details, and that migration is rolled back. Earlier migrations of the
  same run stay applied.
- **Functions.** `sql` and `plpgsql` functions are migrated and checked for drift. A live database
  with an aggregate, a procedure, a window function or a function outside the supported subset is
  refused, and the error names it.
- **Triggers.** Triggers on tables and views of managed schemas are migrated and checked for drift,
  `WHEN` conditions and arguments included. Their function may live in an unmanaged schema, which
  is not touched. A live database is refused, with the trigger named, when a trigger is disabled
  (`DISABLE TRIGGER`), set to `ENABLE REPLICA` or `ENABLE ALWAYS`, is a constraint trigger with
  `FROM`, is cloned on a partition, or calls a function owned by an extension (such as
  `moddatetime`).
- **One run at a time.** Concurrent runs on the same database wait for each other through an
  advisory lock, for your `lock_timeout` or five seconds, then fail: retry when the other run has
  finished.
- **Invalid indexes are refused.** An index of a managed schema left invalid by a failed or
  interrupted `CREATE`, `DROP` or `REINDEX INDEX CONCURRENTLY`, or still being built, makes `apply`
  and `down` fail with its name. Drop it with `DROP INDEX CONCURRENTLY`, or rebuild it with
  `REINDEX INDEX CONCURRENTLY`.
- **Concurrent index migrations are not applied yet.** A migration with statements after
  `COMMIT` (indexes declared `CONCURRENTLY`) is refused.
- **Drift detection.** Before running anything, the driver checks that the live schema still
  matches the last applied migration, and reports any difference instead of overwriting it.
- **Session settings.** Migrations run with `search_path = public`, UTF-8 and, unless you set
  your own, a five-second `lock_timeout`, so a migration waiting on a busy table fails quickly
  instead of blocking your application. Function bodies are not checked when a migration creates
  them (`check_function_bodies = off`, as with pg_dump): a body error appears at the function's
  first call.
- **PostgreSQL 18 only.** Other server versions are refused.

Applied migrations are recorded in `public.__uncutsql_migrations`. Leave it in place.

## Use as a library

The package exports `executor`, the object the CLI loads, along with `applyMigrations`,
`rollbackMigration` and `PostgresExecutionError`. See [DEVELOPMENT.md](DEVELOPMENT.md).
