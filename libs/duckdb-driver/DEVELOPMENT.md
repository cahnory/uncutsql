# @uncutsql/duckdb-driver — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

DuckDB 2.0.1 migration driver ([ADR 0014](../../docs/adr/0014-duckdb-migrations-and-driver.md)
Decision 7). This package owns `@duckdb/node-api` `2.0.1-r.1` as a runtime dependency; the
dialect keeps it as a dev dependency and never imports this driver. `tests/package.test.ts`
asserts that both pins are equal.

## Checklist

- [x] Slice 5: target, instance options, opening, locking and the script protocol (DIA-14-20).
- [x] Slice 6: catalog fingerprint and the live model (DIA-14-21,
      [record](../../docs/dialects-poc.md#dia-14-21-live-introspection-and-catalog-fingerprint)).
- [x] Slice 7: history, the executor loop, `applyMigrations`, `rollbackMigration` and migration
      conformance (DIA-14-22,
      [record](../../docs/dialects-poc.md#dia-14-22-history-apply-checkpoint-and-rollback)).
- [ ] The CLI entry.

## Exports

`"."` exports `executor` (`apply`, `checkpoint`, `rollback`, `dialect: "duckdb"`),
`applyMigrations`, `rollbackMigration`, `parseTarget`, `splitScript`, `checkScript`,
`DuckdbExecutionError` (`{ message, migrationId?, appliedIds?, statementNumber? }`) and the
`ScriptStatement` type. `adopt`, `compact` and `extract` are not exported (ADR 0014 Decision 7).
No exported type mentions `@duckdb/node-api`.

## History (`src/history.ts`)

`main."__uncutsql_migrations"` has the exact DDL of ADR 0014 and is created in the first
migration's transaction. `readHistory` fails with "The reserved applied-history name is not a
table" for a view, "Unrecognized applied-history table format" when a column's name, order, type,
`NOT NULL`, default or generation differs or the primary key on `id` is missing, and "Applied
migration history is not a matching prefix of the supplied files (…)" for bad IDs, checksums,
`dialect` or `format_version`. Rows store `version()` as `engine_version` and `now()`.

## Execution (`src/execute.ts`)

Internal; `src/index.ts` wraps it. `runMigrations(direction, …, options)` follows the PostgreSQL
loop: reserved names and IDs are checked before opening, then `serialize(path)` and
`withDatabase`, and per file `BEGIN TRANSACTION`, history, checkpoint recheck, inspect, the
untracked-nonempty refusal, `applied` verification (`verifySchema` then exact fingerprint
equality), the checked script statement by statement, inspect, `desired` (last file) or the
previous snapshot (rollback), the history row, `COMMIT` and a read-back of the tip.

- On any failure only `ROLLBACK` is sent; the error adds the earlier committed IDs,
  `migrationId` and `statementNumber`. Statement errors read "Execute migration <id>, statement
  <n> (<excerpt>): <engine message>"; script check errors read "Migration <id>: Invalid
  migration script: …".
- A script with no statements (an empty plan encodes to `""`) executes nothing. A table left in
  `temp` fails with "Migration left temporary tables behind".
- `readCheckpoint` waits for the path's turn, returns `{ id: 0, sha256: null }` for a missing
  file without opening it, and otherwise opens read-only and never creates the table.
- The executor sets only `RunOptions.open.onLockWait`. `retryFor` and `trace` (every sent
  statement) are for tests.

## Connection (`src/connection.ts`)

- `parseTarget` returns the real path: of the file when it exists, else of its directory joined
  with the file name, else the resolved path, so that opening reports the missing directory.
- `instanceOptions` sets `autoinstall_known_extensions` and `autoload_known_extensions` to
  `false`, `enable_external_access` to `false` and `preserve_identifier_case` to `preserve_case`.
  `verifyEngine` reads them back from `duckdb_settings()` with `enable_legacy_parser` and
  `version()`; `checkEngine` fails with "@uncutsql/duckdb targets DuckDB 2.0.1 (<detail>)".
- `openInstance` uses `DuckDBInstance.create`, never `fromCache`. `withDatabase` opens,
  connects, verifies the engine, runs the body and closes both.
- `serialize(path, effect)` queues operations per real path in a module map that holds only
  promise tails and is emptied when a path's queue drains. An operation interrupted before its
  turn does not release the earlier ones' entry.

### Waiting for the file (ADR 0014 "One writer per file", amended by ADR 0039)

- The file lock is the migration lock. Only a "Could not set lock on file" error is retried, every
  50 ms without a deadline, for `checkpoint` (a read-only open) and for a run; other errors fail
  at once with "Cannot open the DuckDB database <path>: <engine message>".
- Each attempt is uninterruptible, so an opened instance is never lost; the report and the pause
  are interruptible. `withDatabase` therefore does not open through `acquireUseRelease`.
- The first refused attempt calls `ExecutionOptions.onLockWait`, or `Console.error`, with
  "Waiting for the DuckDB database <path>: another process holds it (DuckDB allows one writing
  process): <engine message>". A call queued by `serialize` reports only if the file is still
  locked at its turn.
- `OpenOptions.retryFor` is for tests, unbounded by default; reaching it fails with "Another
  process holds the DuckDB database <path> (DuckDB allows one writing process): <engine
  message>".
- Changed behavior: runs no longer fail after 5 s with "…; retry when it has finished: …".

## Script protocol (`src/script.ts`)

ADR 0014 Decision 3. The scanner skips trivia with `skipDuckdbTrivia` and recognizes `'…'`,
`"…"` and `` `…` `` with doubled quotes. Errors: unterminated tokens, nested or unclosed block
comments, `e'…'` strings and dollar quotes. `checkScript` then requires exactly `BEGIN` first and
`COMMIT` last, checks the allowlist and the reserved names, and returns the body statements,
numbered over the whole script. Copy forms require a quoted `"__uncutsql_copy_<n>"`; the guard
form is `SELECT error('<string>') FROM … LIMIT 1`. `CREATE TABLE` must open its element list
after the name, which refuses `AS`.

## Live model and fingerprint (`src/inspect.ts`, `src/catalog.ts`)

ADR 0014 Decision 7. Both read only `database_name = current_database()`, which excludes `temp`,
and skip `main.__uncutsql_migrations` with its constraints and indexes. Neither is exported yet.

- `inspectDatabase` returns the shape of `canonicalDatabaseSchema`. It first refuses sequences,
  user types and non-internal macros, then each column type `liveDataType` refuses: "Unsupported
  live schema object <kind> <schema.name>", where a column is `column <schema.table.column>
  (data type <text>)`. Index terms come from DuckDB's rendering of the `expressions` list, where
  an item in parentheses is an expression. The driver parses no SQL.
- `catalogFingerprint` returns the rows of the dialect's native `catalog.ts` queries, sorted by
  JSON text. Columns add `is_generated` and `generation_expression`, constraints drop
  `constraint_index`, indexes add `sql`, and tables drop `sql`.

## Testing

- `tests/script.test.ts` and `tests/connection.test.ts` run without the engine.
- `tests/inspect.test.ts` (native) compares the live model with the canonical model of every valid
  fixture of `@uncutsql/duckdb/conformance`, and checks refusals, exclusions and fingerprint
  stability.
- `tests/measure.ts` is run by hand: `node tests/measure.ts inspect [runs]` and
  `node tests/measure.ts spill <rows> <memory_limit> [threads]`.
- `tests/native.test.ts` uses `withTarget` from `@uncutsql/duckdb/native-testing` and skips under
  `UNCUTSQL_DUCKDB=off`. The lock tests hold the file from a child process, three of them for
  6 s (beyond the former bound), including two applies from two processes. It runs
  `migrationConformance("DuckDB", …)` and the ADR 0014 Decision 8 driver list: history creation
  and validation, apply, no-op, rollback, drift, the untracked refusal, a failing statement (with
  the `trace` of sent statements), the drop guard, a child holding the file, concurrent applies,
  a child exiting inside a migration, and `ATTACH`.
