# @uncutsql/sqlite-driver — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Optional Node SQLite migration executor. Exports `executor`, `applyMigrations`
and `SqliteExecutionError`; implements the core `MigrationExecutor` contract. Driver packages
reuse its protocol through `sqliteExecutor(profile)` ([Profile seam](#profile-seam)).

This package owns `node:sqlite` access. It depends on `@uncutsql/sqlite` for schema
inspection; the dialect never imports this driver. Select it with the CLI's
`--driver @uncutsql/sqlite-driver` flag or `driver` configuration setting.

See the [workspace README](../../DEVELOPMENT.md) for execution constraints and history
semantics. Run `pnpm --filter @uncutsql/sqlite-driver check` to verify the driver.

## Conformance

`tests/conformance.test.ts` runs `migrationConformance` from the private `@uncutsql/conformance`
suite (a test-only devDependency) on every schema of `@uncutsql/sqlite/conformance`. Each schema
gets a database file in a fresh temporary directory (the executor refuses `:memory:`): it migrates
up from the empty baseline, tears down with every removal answered `drop`, re-applies as a no-op and
rolls back the teardown. SQLite needs no server, so no environment variable applies and the checks
are never skipped.

`tests/replay-native.test.ts` compares static replay of generated files (`Dialect.parse` and
`toDatabaseSchema`) with the model the driver reads back after replaying them in memory
(`adopt`), by `diffStructures` ([ADR 0036](../../docs/adr/0036-script-semantics.md)).

## Profile seam

`sqliteExecutor(profile)` (`src/index.ts`) holds the whole migration protocol: history,
`continuesRun`, verification, checkpoint, rollback, adopt, extract and compact. `executor`,
`applyMigrations` and `rollbackMigration` are `sqliteExecutor(nodeSqliteProfile)`. A
`SqliteProfile<C, Ast>` (`src/profile.ts`, ADR 0017 Decision 5) supplies the fields below. The
effects of `connector`, `runScriptBody` and `checkEngine` fail with a `SqliteExecutionError`.

| Field             | Contract                                                                                                                                                                                                                                                     | `nodeSqliteProfile`                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `connector`       | `(target, "read" \| "write") => Effect<C>`, a `SqliteConnection`: `exec`, `all`, `get`, `run` (one statement each, positional parameters), `close` and `inTransaction`. `:memory:` is used for replay. The protocol never writes on a `"read"` connection.   | `DatabaseSync`, 5 s busy timeout, `readOnly` for `"read"`                                              |
| `runScriptBody`   | `(connection, sql, historyName)`: run one script inside the driver's open transaction; accept the `PRAGMA foreign_keys` / `BEGIN` … `COMMIT` envelope without running it, refuse other statements outside it and any access to the history table, then fail. | the authorizer and `sourceSQL` splitter of `src/script.ts`                                             |
| `dialect`         | `name`, `parse` and `toDatabaseSchema` of a dialect record. `name` is written to and checked against history rows, and is `executor.dialect`.                                                                                                                | `@uncutsql/sqlite`'s `dialect` (`"sqlite"`)                                                            |
| `internalObjects` | `(object, { historyName, objects })` → true for objects left out of inspection (main and temp), extraction and compaction.                                                                                                                                   | `sqliteInternalObjects`: `sqlite_*` (case-sensitive) and a table named like the history (ASCII-nocase) |
| `checkEngine`     | optional, runs on every opened connection; failing closes it and fails the operation.                                                                                                                                                                        | none                                                                                                   |

Inside the body, the authorizer allows `SAVEPOINT`, `RELEASE` and `ROLLBACK TO` (the `SQLITE_SAVEPOINT` action, run through `statement.run()`); a full `ROLLBACK`, `ATTACH` and `DETACH` are refused. Outside the body, savepoints are refused like other statements.

Before running anything, `src/script.ts` refuses a top-level `VACUUM` ([ADR 0053 Decision 5.2](../../docs/adr/0053-full-grammar-and-statement-outcomes.md#decision-5--operational-statements)): `statement <n> cannot run inside the migration transaction: <excerpt>`, numbered from 1 over the whole script. `EXPLAIN VACUUM` is left to the engine. It finds the statements without preparing them with `splitScript` (`src/split.ts`, the states of `sqlite3_complete`), which the libSQL driver also uses. `ANALYZE` and `ANALYZE main` are authorized on the history table too, so the history rule refuses them; `ANALYZE <table-or-index>` and `REINDEX` run (`tests/operational.test.ts`).

`inTransaction` lets cleanup roll back only a transaction SQLite has not already ended; it is the one
member beyond ADR 0017's `exec`/`all`/`get`/`run`/`close`. The file-backed check reads
`pragma_database_list` instead of `DatabaseSync.location`. Compaction (`compactWithProfile`) reads
rows with `all` and positional `c<n>` aliases. `tests/profile.test.ts` proves the seam with a
test-local profile: `node:sqlite` behind the minimal connection, a splitter over `skipSqliteTrivia`
without `sourceSQL`, and a renamed dialect record.

Observable change: `extract` now opens with the 5 s busy timeout like the other read paths.

`compact` returns the baseline up SQL only, starting at `PRAGMA foreign_keys=OFF;`; the CLI writes
the chain header and the down file. This applies to libSQL too. Breaking: the result no longer
holds a down record.

## Supported engine

The engine is the SQLite library bundled with Node's `node:sqlite`. The package's `engines` field
(`node >= 24.11.0`, `package.json`) pins that library. The driver has no runtime version check, so
the Node version is the only control.

## Roadmap

- [x] Validate the reserved history table’s column constraints before using it.
- [x] Inspect views in live schemas and verify that migrations preserve them during table rebuilds.
- [x] Extend live schema inspection and rebuild verification to triggers.

See the [workspace roadmap](../../docs/roadmaps/workspace.md) for cross-project sequencing.
