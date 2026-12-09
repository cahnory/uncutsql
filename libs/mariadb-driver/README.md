# @uncutsql/mariadb-driver

> [!CAUTION]
> **Experimental.** MariaDB support is a proof of concept, not actively developed.
> UncutSQL focuses on SQLite and PostgreSQL; this package exists to check that the
> architecture holds beyond them. Its coverage is partial, it can lag behind or break between
> releases, and gaps are not prioritized. Do not rely on it for production databases. See
> [Experimental dialects](../../README.md#experimental-dialects).
>
> The CLI loads it only once your configuration accepts it with `"experimentalDriver": "mariadb"`. See
> [Experimental plugins](../../README.md#experimental-plugins).

The MariaDB driver for [UncutSQL](../../README.md). It connects to a **MariaDB 12.3 LTS** server
through `@uncutsql/mysql-driver`, which it shares with the MySQL driver.

## Install

```sh
npm install --save-dev @uncutsql/mariadb @uncutsql/mariadb-driver
```

## Setup

```json
{
  "dialect": "@uncutsql/mariadb",
  "driver": "@uncutsql/mariadb-driver",
  "experimentalDialect": "mariadb",
  "experimentalDriver": "mariadb"
}
```

`npx uncutsql init` offers both packages. `generate`, `apply`, `down` and `up` work as
with MySQL, and a failed `apply` resumes the same way: see
[@uncutsql/mysql-driver](../mysql-driver/README.md#when-a-migration-fails). `extract`, `adopt`
and `compact` are not supported yet: they stop with "Driver does not support …".

## Target

The database target is a URL:

```text
mariadb://user[:password]@host[:port]/database[?socket=/path/to/mariadbd.sock&ssl=true]
```

- `database` is the database you connect to. It receives unqualified tables and views, and the
  UncutSQL history tables. It is required, and cannot be a system database (`mysql`,
  `information_schema`, `performance_schema` or `sys`).
- `socket` connects through a Unix socket. `ssl=true` enables TLS with certificate verification.
  No other parameter is accepted.
- Leave the password out of the URL and provide it through `UNCUTSQL_MARIADB_PASSWORD`, so it
  stays out of your shell history. Error messages never show it. `UNCUTSQL_MYSQL_PASSWORD` is not
  read.

## What to expect

- **MariaDB 12.3 only.** Other server versions, and MySQL servers, are refused.
- **One run at a time.** A run holds a named lock on the database. `apply` and `down` wait
  until it is released, without a time limit, then continue: a second `apply` finds the first
  one's migrations applied. A waiting run says once, on stderr: "Waiting for the migration lock of
  database app: another uncutsql run, or a statement of an interrupted run, holds it." Press
  Ctrl-C to stop it: nothing is applied while it waits. Neither `lock_wait_timeout` nor a server
  `max_statement_time` bounds this wait; to bound a run, use your CI job's timeout.
  If the server is still running a statement of an interrupted run, the next run waits for it. A
  statement that was only waiting for a table lock is dropped by the server with its client.
- **Predictable session.** The driver sets a strict `sql_mode`, `utf8mb4` with the
  `utf8mb4_uca1400_ai_ci` collation, foreign key checks and a five-second wait for table locks
  (when the server keeps its one-day default), and checks they took effect.
- **Unsupported objects are reported.** Triggers, routines, events, sequences, system-versioned
  and partitioned tables, non-InnoDB tables, `FULLTEXT` and `SPATIAL` indexes, `HASH` primary
  keys, ignored indexes, invisible columns and types outside the supported list stop a run with
  "Unsupported live schema object …".
