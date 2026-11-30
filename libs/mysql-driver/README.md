# @uncutsql/mysql-driver

Optional MySQL 8.4 LTS migration driver ([ADR 0010](../../docs/adr-0010-mysql-migrations-and-driver.md)).
This package owns `mysql2` access. It depends on `@uncutsql/mysql`; the dialect never imports this
driver.

## Scope

This version holds the connection, script and introspection layers. The entry point exports
`MysqlExecutionError`, `parseTarget`, `redactTarget`, `redactMessage`, the session and version
checks, `checkNameCase`, `splitScript`, `checkScript`, `inspectDatabase`, `parseColumnType`,
`historyTables`, `catalogFingerprint` and `fingerprintDifferences`. `executor`,
`applyMigrations` and `rollbackMigration` come in a later slice, so the CLI cannot use the driver
yet.

## Live introspection

`inspectDatabase(session, databases)` reads the connection's database and the named databases
(those of the desired model and the history and progress snapshots) into the shape of
`canonicalDatabaseSchema(model, defaults)` from `@uncutsql/mysql`. It also returns the `defaults`
(`@@character_set_server`/`@@collation_server` and the connection database's `SCHEMATA` row).
Other databases and the tables `__uncutsql_migrations` and `__uncutsql_progress` are ignored.

It fails with "Unsupported live schema object <kind> <db.name>" for tables with another engine
than InnoDB, partitioned tables, triggers, procedures, functions, events, `FULLTEXT` and `SPATIAL`
indexes, invisible columns and indexes, `NOT ENFORCED` checks and a `COLUMN_TYPE` outside ADR
0009's closed list (`tinyint(1)` reads as `boolean`; display widths and `zerofill` are refused).

`catalogFingerprint(session, databases)` maps entries such as `check <default>.t.t_chk_1`,
`generated …`, `default …` (`COLUMN_DEFAULT` with `EXTRA`), `expression <db>.t.index#part` and
`view …` to the server's text, with the connection's database renamed `<default>`. It omits the
history tables and view `DEFINER`/`SECURITY_TYPE`. `fingerprintDifferences` lists the entries that
differ.

Both expect a session set up by the driver (string literals use backslash escapes).

## Targets

```text
mysql://user[:password]@host[:port]/database[?socket=/path&ssl=true]
```

- The path names the connection's database, which receives unqualified objects and the history
  tables. It is required and may not be `mysql`, `information_schema`, `performance_schema` or
  `sys`.
- `socket` selects a Unix socket. `ssl=true` enables TLS with certificate verification.
- Any other scheme or parameter is refused: "expected mysql://user@host/database".
- Leave the password out of the URL and supply it through `UNCUTSQL_MYSQL_PASSWORD`, so that it
  stays out of shell history. Every driver error masks it.

## Sessions

Each call opens one connection with `flags: ["-IGNORE_SPACE"]`, `multipleStatements: false` and
`charset: "utf8mb4_0900_ai_ci"`. Session setup sets ADR 0009's `sql_mode` (no `ANSI_QUOTES` or
`NO_BACKSLASH_ESCAPES`, whatever the server's global mode), `SET NAMES utf8mb4 COLLATE
utf8mb4_0900_ai_ci`, `foreign_key_checks = 1` and, when the server default of one year is in
effect, `lock_wait_timeout = 5`. It reads every value back and fails if one did not take effect.

With `lower_case_table_names = 1`, database, table and view names with an upper-case letter are
refused, because the server would store them in lower case.

## Supported engine

MySQL 8.4 LTS only. `VERSION()` must start with `8.4.` (any patch and suffix); otherwise the
driver fails with "@uncutsql/mysql targets MySQL 8.4 LTS" (`src/connection.ts`,
`checkServerVersion`).

## Script protocol

`checkScript` splits a script at semicolons outside `'…'` strings (backslash escapes and `''`),
`` `…` `` identifiers and `#`, `-- ` and `/* */` comments. `"`, `/*!`, `/*+` and unterminated
tokens are refused. Each statement must start with `CREATE DATABASE`, `ALTER DATABASE`,
`DROP DATABASE`, `CREATE TABLE` (no `TEMPORARY`, `LIKE` or `SELECT`), `DROP TABLE`,
`RENAME TABLE`, `ALTER TABLE`, `CREATE VIEW` or `DROP VIEW`, or be exactly a drop guard:
`ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_<n> CHECK (FALSE)` or `… CHECK (col IS NULL)`. No
statement may name `__uncutsql_migrations`, `__uncutsql_progress` or another `__uncutsql_`
identifier outside a guard. This protocol targets trusted, generated migrations; it is not a
sandbox.

## Tests

`pnpm --filter @uncutsql/mysql-driver check`. `tests/native.test.ts` runs against the dialect's
native harness (`@uncutsql/mysql/native-testing`): `UNCUTSQL_MYSQL=off` skips it, and
`UNCUTSQL_MYSQL_URL` selects an external server.
