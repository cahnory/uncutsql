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

- **Start from an empty database.** The first migration runs on a database that contains only
  the `public` schema. A database that already has tables but no UncutSQL history is refused:
  `adopt`, `extract` and `compact` are not available for PostgreSQL yet.
- **One transaction per migration.** If a statement fails, the error names the statement and
  includes PostgreSQL's details, and that migration is rolled back. Earlier migrations of the
  same run stay applied.
- **Functions.** `sql` and `plpgsql` functions are migrated and checked for drift. A live database
  with an aggregate, a procedure, a window function, a function outside the supported subset or a
  function owned by an extension is refused, and the error names it.
- **One run at a time.** Concurrent runs on the same database wait for each other through an
  advisory lock.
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
