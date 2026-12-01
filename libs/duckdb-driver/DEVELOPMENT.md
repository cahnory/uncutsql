# @uncutsql/duckdb-driver — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

DuckDB 2.0.1 migration driver ([ADR 0014](../../docs/adr-0014-duckdb-migrations-and-driver.md)
Decision 7). This package owns `@duckdb/node-api` `2.0.1-r.1` as a runtime dependency; the
dialect keeps it as a dev dependency and never imports this driver. `tests/package.test.ts`
asserts that both pins are equal.

## Checklist

- [x] Slice 5: target, instance options, opening, locking and the script protocol (DIA-14-20).
- [x] Slice 6: catalog fingerprint and the live model (DIA-14-21,
      [record](../../docs/dialects-poc.md#dia-14-21-live-introspection-and-catalog-fingerprint)).
- [ ] History, the executor loop, `applyMigrations` and `rollbackMigration`.
- [ ] Migration conformance and the CLI entry.

## Exports

`"."` exports `parseTarget`, `splitScript`, `checkScript`, `DuckdbExecutionError`
(`{ message, migrationId?, appliedIds?, statementNumber? }`) and the `ScriptStatement` type.
`executor`, `applyMigrations` and `rollbackMigration` arrive with the executor. No exported type
mentions `@duckdb/node-api`.

## Connection (`src/connection.ts`)

- `parseTarget` returns the real path: of the file when it exists, else of its directory joined
  with the file name, else the resolved path, so that opening reports the missing directory.
- `instanceOptions` sets `autoinstall_known_extensions` and `autoload_known_extensions` to
  `false`, `enable_external_access` to `false` and `preserve_identifier_case` to `preserve_case`.
  `verifyEngine` reads them back from `duckdb_settings()` with `enable_legacy_parser` and
  `version()`; `checkEngine` fails with "@uncutsql/duckdb targets DuckDB 2.0.1 (<detail>)".
- `openInstance` uses `DuckDBInstance.create`, never `fromCache`. Only a "Could not set lock on
  file" error is retried, every 50 ms for `retryFor` ms (5000); other errors fail at once with
  "Cannot open the DuckDB database <path>: <engine message>". `withDatabase` opens, connects,
  verifies the engine, runs the body and closes both.
- `serialize(path, effect)` queues operations per real path in a module map that holds only
  promise tails and is emptied when a path's queue drains.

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
  `UNCUTSQL_DUCKDB=off`. The lock tests hold the file from a child process.
