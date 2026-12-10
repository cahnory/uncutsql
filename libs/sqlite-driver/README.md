# @uncutsql/sqlite-driver

The SQLite driver for [UncutSQL](../../README.md). It applies and rolls back migrations on a
SQLite database file, and can bring an existing database under UncutSQL.

It uses the SQLite built into Node.js (`node:sqlite`), so there is no native module to compile.

## Install

```sh
npm install --save-dev @uncutsql/cli @uncutsql/sqlite @uncutsql/sqlite-driver
```

```json
{
  "dialect": "@uncutsql/sqlite",
  "driver": "@uncutsql/sqlite-driver"
}
```

Requires Node.js 24.11 or later, unlike the CLI and the dialect (22.19): the driver checks
migration scripts with `node:sqlite` features that Node.js 22 does not have. The SQLite version is
the one bundled with your Node.js version.

## Usage

The database target is the path of the database file:

```sh
npx uncutsql apply app.sqlite      # apply pending migrations (the file is created if needed)
npx uncutsql down app.sqlite       # roll back the last applied migration
npx uncutsql extract app.sqlite schema/
npx uncutsql adopt app.sqlite 1
npx uncutsql compact 800
```

See the [CLI guide](../cli/README.md) for each command. Only a persistent database file is
supported: not `:memory:`, and not an attached database.

## What it guarantees

- **One transaction per migration.** A migration and its history record are committed together.
  If a migration fails, it is rolled back and stays pending; the ones before it stay applied.
  Fix the cause and run `apply` again.
- **Checks before running.** Before the first migration runs, the driver checks the whole
  pending chain against the lock, and checks that the live schema still matches the last
  applied migration. A table, index, view or trigger changed by hand is reported as drift
  instead of being overwritten.
- **Foreign keys stay consistent.** Table rebuilds turn foreign keys off for the copy, check
  them before committing and turn them back on, also after a failure.
- **Safe with concurrent runs.** Two `apply` runs on the same file wait for each other (up to
  five seconds) instead of interleaving.

Applied migrations are recorded in the `__uncutsql_migrations` table of the database. Leave
it in place.

## Good to know

- A first `apply` that fails can leave an empty database file behind. Delete it before trying
  again if you do not need it.
- Migrations must come from `uncutsql generate` or `uncutsql finalize`: the driver runs the
  statements between the script's single `BEGIN` and `COMMIT`, and refuses those it does not
  expect, such as `ATTACH`, a `ROLLBACK` of the whole transaction, a `PRAGMA` other than the
  foreign-key ones, or a statement on the `__uncutsql_migrations` table. Savepoints
  (`SAVEPOINT`, `RELEASE`, `ROLLBACK TO`) are allowed inside the body.
- `VACUUM` cannot run inside a transaction: a migration holding it is refused before any of its
  statements runs, with the statement's number. `REINDEX` runs, and so does `ANALYZE` on a table
  or index; `ANALYZE` of the whole database also covers the history table and is refused.
- `adopt` checks structure only. It refuses migrations 1 to N when they hold data statements you
  wrote (a seed `INSERT`, a `migrate` fill), unless you pass `--confirm-data`: make sure the
  database already reflects those changes first.

## Use as a library

The package exports `executor`, the object the CLI loads, along with `applyMigrations` and
`SqliteExecutionError`. See [DEVELOPMENT.md](DEVELOPMENT.md).
