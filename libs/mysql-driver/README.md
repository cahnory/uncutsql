# @uncutsql/mysql-driver

> [!CAUTION]
> **Experimental.** MySQL support is a proof of concept, not actively developed.
> UncutSQL focuses on SQLite and PostgreSQL; this package exists to check that the
> architecture holds beyond them. Its coverage is partial, it can lag behind or break between
> releases, and gaps are not prioritized. Do not rely on it for production databases. See
> [Experimental dialects](../../README.md#experimental-dialects).
>
> The CLI loads it only once your configuration accepts it with `"experimentalDriver": "mysql"`. See
> [Experimental plugins](../../README.md#experimental-plugins).

The MySQL driver for [UncutSQL](../../README.md). It applies and rolls back migrations on a
**MySQL 8.4 LTS** server, using [mysql2](https://sidorares.github.io/node-mysql2/docs).

## Setup

```json
{
  "dialect": "@uncutsql/mysql",
  "driver": "@uncutsql/mysql-driver",
  "experimentalDialect": "mysql",
  "experimentalDriver": "mysql"
}
```

## Usage

The database target is a URL:

```text
mysql://user@host[:port]/database[?socket=/path/to/mysqld.sock&ssl=true]
```

- `database` is the database you connect to. It receives unqualified tables and views, and
  the UncutSQL history tables. It is required, and cannot be a system database.
- `socket` connects through a Unix socket. `ssl=true` enables TLS with certificate
  verification. No other parameter is accepted.
- Leave the password out of the URL and provide it through `UNCUTSQL_MYSQL_PASSWORD`, so it
  stays out of your shell history. Error messages never show it.

```sh
UNCUTSQL_MYSQL_PASSWORD=… npx uncutsql apply "mysql://app@db.example.com/app?ssl=true"
npx uncutsql down "mysql://app@db.example.com/app?ssl=true"
```

## What to expect

- **Start from an empty database.** The first migration runs on a database with no tables or
  views; for an existing database, [extract its schema](#extract-an-existing-database) or
  [adopt it](#adopt-an-existing-database).
- **One run at a time.** A run holds a named lock on the database. `apply` and `down` wait
  until it is released, without a time limit, then continue: a second `apply` finds the first
  one's migrations applied. A waiting run says once, on stderr: "Waiting for the migration lock of
  database app: another uncutsql run, or a statement of an interrupted run, holds it." Press
  Ctrl-C to stop it: nothing is applied while it waits. Neither `lock_wait_timeout` nor a server
  statement time limit bounds this wait; to bound a run, use your CI job's timeout.
- **Drift detection.** Before each migration, the driver checks that the live schema still
  matches the last recorded state, and reports any difference instead of overwriting it.
- **Predictable session.** The driver sets a strict `sql_mode`, `utf8mb4`, foreign key checks
  and a five-second wait for table locks (unless the server sets another value), and checks they
  took effect, whatever the server defaults.
  Configure your application's connections the same way, or it may store values that the
  schema forbids, such as zero dates.
- **Name case.** On servers with `lower_case_table_names = 1` (the Windows
  default), database, table and view names containing upper-case letters are refused.
- **MySQL 8.4 only.** Other server versions are refused.

Applied migrations are recorded in `__uncutsql_migrations`, and a migration in progress in
`__uncutsql_progress`. Leave both in place.

## Extract an existing database

```sh
UNCUTSQL_MYSQL_PASSWORD=… npx uncutsql extract "mysql://app@db.example.com/app?ssl=true" schema/
```

`extract` writes one file per table and view, from one read-only snapshot. A table of another
database that a foreign key or a view reads is written as `DECLARE EXTERNAL TABLE`, with the
columns and keys that are read; the first `generate` then needs `--confirm-externals`. By default it reads
the database of the URL alone; [`managedSchemas`](../cli/README.md#managed-schemas) adds others,
which must exist. The other databases are named in a note.

Connect with an account that can see every object of those databases: `INFORMATION_SCHEMA` hides
what an account may not read, and `extract` cannot report what it does not see.

What it cannot write is reported, and nothing is written unless you pass `--allow-omissions`:

- tables with another engine than InnoDB, partitioned tables, unsupported column types and
  invisible columns, `NOT ENFORCED` checks, triggers, procedures, functions and events;
- `FULLTEXT`, `SPATIAL` and invisible indexes (the table is kept unless a foreign key needs the
  index);
- expressions and view queries it cannot read, such as those holding a string literal in a check,
  a view with a join or a view with a charset introducer (`_latin1'…'`, `_binary'…'`);
- comments and table options (the table is kept without them);
- foreign keys between tables that reference each other, with their tables;
- views and functions of other databases that yours read, and tables of other databases that
  cannot be declared: system databases, other engines than InnoDB, partitioned tables,
  unsupported column types, or no primary or unique key on exactly the referenced columns;
- everything that depends on an omitted object.

`DEFINER`, `AUTO_INCREMENT` counters, data and the history tables are ignored. A foreign key from a
listed database to a table of the URL's database makes `extract` fail.

## Adopt an existing database

```sh
UNCUTSQL_MYSQL_PASSWORD=… npx uncutsql adopt "mysql://app@db.example.com/app?ssl=true" 2
```

Use `adopt` when a database already has the schema of your migrations 1 to N but no UncutSQL
history. It replays those migrations in a temporary database on the same server (or in
[one you supply](#replay-in-your-own-database)), compares the
result with your database and, when they match, records the history; `apply` then continues from
migration N + 1. Your tables and rows are not changed. A table or view that differs is named; a
difference that only the server's catalog shows is listed entry by entry.

The account needs `CREATE` and `DROP` on the temporary database, named `__uncutsql_replay_…`
(the error gives the full name), and there the privileges that your migrations need.

`adopt` refuses migrations that:

- change a database that they do not create, other than the one in the URL;
- create databases, unless you pass `--replay-database`;
- use a statement that UncutSQL cannot read, such as `ALTER TABLE … AUTO_INCREMENT`.

It also refuses a database that holds routines, triggers or other objects UncutSQL cannot manage.

### Replay in your own database

```sh
npx uncutsql adopt "mysql://app@db.example.com/app" 2 \
  --replay-database "mysql://app@scratch.example.com/scratch"
```

Use it when the account cannot create a database on your server, or when your migrations create
databases (the replay then needs another server).

- It is a database of a MySQL 8.4 server that holds no table, view, routine or event, and is not
  the target. Its server has none of the databases that your migrations create.
- Use a database kept for this: `adopt` empties it afterwards and drops the databases your
  migrations created there. The database itself stays.
- An external database that the server lacks is created with empty tables for the run, then
  dropped. One that exists is only read, and its tables must match your declarations.
- The account needs `CREATE` and `DROP` on that database, on the databases your migrations create
  and on the missing external databases, plus the privileges your migrations need there.
- Give it the default charset and collation of your database, or the comparison can fail.

If a run is killed, empty that database yourself before the next one, and drop the databases that
your migrations create and the external databases the run had created there.

## Compact old migrations

```sh
UNCUTSQL_MYSQL_PASSWORD=… npx uncutsql compact 12 \
  --replay-database "mysql://app@scratch.example.com/scratch"
```

`compact` replaces migrations 1 to N with one baseline that holds their schema and their rows. It
replays them in a database you supply, writes the baseline, replays it in the same database and
writes nothing unless the schema and the rows come back identical; each difference is listed. Your
own database is not touched.

`--replay-database` is required, with the conditions of
[Replay in your own database](#replay-in-your-own-database). An empty one on any MySQL 8.4 server
will do.

It refuses, naming each case:

- an `AUTO_INCREMENT` column that holds 0, which MySQL would replace by a new number;
- migrations that write an external table, whose rows a baseline cannot hold.

Limits:

- `AUTO_INCREMENT` counters are not kept: a database built from the baseline numbers new rows
  after the highest one it holds.
- `JSON` values are compared by their text, so a `DECIMAL` or date cast to JSON can come back as a
  plain number or string.
- The rows of one table are written as one `INSERT`, which must fit the server's
  `max_allowed_packet`.

## When a migration fails

MySQL commits every DDL statement immediately, so a failing migration leaves the statements
before it applied. The driver records its progress, and the error tells you where it stopped:

```text
Migration 3 stopped at statement 4 of 9 (…): <server message>. Statements 1–3 are committed,
because MySQL commits each DDL statement. Fix the cause, then run apply again to resume at
statement 4.
```

A migration may also hold data statements: `INSERT INTO … VALUES`, single-table `UPDATE` and
`DELETE FROM` (without `ORDER BY` or `LIMIT`), and `TRUNCATE`. Consecutive `INSERT`, `UPDATE` and
`DELETE` statements form a group, which runs in one transaction with the progress record: if one
fails, the whole group is rolled back and the next run repeats it, so `SET x = x + 1` applies
once. Their tables must use InnoDB. `TRUNCATE` commits on its own, like DDL.

A [`migrate`](../cli/README.md#migrate-expand-fill-and-contract) migration that stops at a contract
statement, such as on a row the fill left `NULL`, has committed expand and the fill. Fix the rows by
hand and run the same command again: it resumes at that statement, and the fill does not run again.

```text
Migration 3 stopped at statement 6 of 9 (…): <server message>. Statements 5–6 were rolled back
with their group; statements 1–4 are committed. Fix the cause, then run apply again to resume at
statement 5.
```

If the connection is lost while a group runs, commits or rolls back, the message says its outcome
is unknown: run again, and the recorded progress tells whether it was committed.

Fix the cause (data that violates a new constraint, missing privileges, …) and run `apply`
again with the same files: it resumes at the failed statement, or at the start of its group. The
same goes for `down`: a rollback that stopped half-way is completed by running `down` again.

A migration is always completed in the direction it started: run `apply` to finish a partial
migration before rolling it back. There is no command to discard a partial migration; if it
cannot be completed, restore the database from a backup.

An interrupted run (crash, Ctrl-C, lost connection) needs nothing special: the next run
compares the database with the recorded progress and continues. If someone changed the
database in the meantime, it lists the differences and asks you to undo them first. If the
server is still running a statement of the interrupted run, the next run waits for it.

A removal answered `drop_if_empty` is checked before anything runs: if the table or column
still holds data, nothing is applied. So is a column type change that may fail or lose
information:

```text
type change: `t` has values that the conversion refuses or would alter (…). Nothing was applied
```

Fix the rows and run `apply` again.

## Use as a library

The package exports `executor`, the object the CLI loads, along with `applyMigrations`,
`rollbackMigration` and `MysqlExecutionError`. See [DEVELOPMENT.md](DEVELOPMENT.md).
