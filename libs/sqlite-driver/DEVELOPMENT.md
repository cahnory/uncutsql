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
(`adopt`), by `diffStructures` ([ADR 0036](../../docs/adr/0036-script-semantics.md)). Virtual tables
have generated transitions, and hand-written scripts for what a schema change does not write (`temp`
tables, rows and FTS commands).

## Virtual tables

[ADR 0077 Decision 11](../../docs/adr/0077-sqlite-attached-and-virtual-tables.md#decision-11--driver).

**Unknown modules** (Decision 8.4): before running anything, `src/script.ts` refuses a
`CREATE VIRTUAL TABLE` whose module `pragma_module_list` does not list, compared without ASCII case:
``statement <n>: UncutSQL checks the migration but this connection has no module `<name>`: <excerpt>``.
The pragma is read only when the script creates a virtual table. The module is the token after
`USING`, from `splitScript`. The libSQL driver has its own runner and does not make this check.
Tests: `tests/operational.test.ts`.

**Inspection** (`withoutShadows` in `src/inspection.ts`, used by `listObjects` and compaction, so
every profile has it): a table is left out when
`pragma_table_list` calls it `shadow` and `createdShadowTables` of `@uncutsql/sqlite` names it for a
virtual table of the same schema. The virtual tables are first read with the other tables, without
any `shadow` one. Ordinary tables are read before virtual tables (in creation order), so that a user
table holding a reserved name the module does not create stays accepted; views, indexes and triggers
follow. An index on a shadow table is read and fails with replay's `NotModelledYet`.

Known limit: `_stat` of an `fts3` table exists only after an `automerge` command, which
`createdShadowTables` does not list, so it is inspected as a user table and the migration that runs
the command fails verification. `fts4` is not affected.

**Compaction** (`src/compact.ts`) writes, in order: ordinary tables, virtual tables, rows of
ordinary tables, rows of virtual tables, `'rebuild'` commands, settings, then the other objects. No
shadow table is created or copied. Tests: `tests/compact-virtual.test.ts` (SQLite 3.54.1).

| Virtual table             | Rows in the baseline                                                               |
| ------------------------- | ---------------------------------------------------------------------------------- |
| `dbstat`, `fts3tokenize`, |                                                                                    |
| `fts4aux`, `fts5vocab`    | none                                                                               |
| ordinary `fts3/4/5`       | rowid and visible columns; `fts4` also its `languageid` column                     |
| `fts5` with `locale=1`    | as above, with `fts5_locale(…)` read from `_content`, which alone holds the locale |
| external content          | none; `'rebuild'`                                                                  |
| contentless               | refused if it holds rows                                                           |
| `rtree`, `rtree_i32`      | every column, the first being the rowid                                            |
| `geopoly`                 | rowid, `_shape` and every auxiliary column, `HIDDEN` ones included                 |

A view that is an external content is needed by `'rebuild'`: the views are then created before the
rows, with the virtual tables, in `sqlite_schema` order. Virtual rows are read `ORDER BY` rowid,
since a module's scan order can change when its index is rebuilt.

A contentless table holds rows when: `fts5`, a rowid scan returns one; with `columnsize=0` (no
scan), the row count that starts `_data` record 1 is not zero; `fts4`, the count that starts `_stat`
row 0 is not zero.

**Stored settings** (planner decision, SQV-06-2): compaction promises the same database, and its
restore check compares only what the dump reads, so settings stored through FTS commands are
written back with those commands after the rows: the `fts5` `_config` rows other than `version`,
and the `fts4` `automerge` value (`_stat` row 2). A setting with no command that writes it (only
possible through a write to a shadow table, which `node:sqlite` refuses) fails the compaction,
naming the table and the setting.

Known limit: an `fts4` table without declared columns whose external content is a view is refused
by inspection and compaction (`no such table`), because views are not read with the tables.

**Apply**: the modules run their own statements under the authorizer. On SQLite 3.54.1, creating,
writing, searching, renaming and dropping a table of each of the ten modules needs two pragmas
beyond the script's own, allowed as reads without a value inside the body:

| Pragma         | Read by                                         |
| -------------- | ----------------------------------------------- |
| `page_size`    | `fts3`, `fts4`, `rtree`, `rtree_i32`, `geopoly` |
| `data_version` | `fts5`, `fts5vocab`                             |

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

Inside the body, the authorizer allows `SAVEPOINT`, `RELEASE` and `ROLLBACK TO` (the `SQLITE_SAVEPOINT` action, run through `statement.run()`); a full `ROLLBACK`, `ATTACH`, `DETACH` and any namespace other than `main` and `temp` (`Only the main database may be migrated`) are refused. Outside the body, savepoints are refused like other statements.

Before running anything, `src/script.ts` refuses a top-level `VACUUM` ([ADR 0053 Decision 5.2](../../docs/adr/0053-full-grammar-and-statement-outcomes.md#decision-5--operational-statements)): `statement <n> cannot run inside the migration transaction: <excerpt>`, numbered from 1 over the whole script. `EXPLAIN VACUUM` is left to the engine. The same check refuses `ATTACH` and `DETACH` ([ADR 0077 Decision 11.1](../../docs/adr/0077-sqlite-attached-and-virtual-tables.md#decision-11--driver)): `statement <n>: UncutSQL checks the migration but does not run attached databases: <excerpt>`. `EXPLAIN ATTACH` attaches nothing and reaches the authorizer, whose `SQLITE_ATTACH` and `SQLITE_DETACH` denial, with the same wording, is the second barrier. It finds the statements without preparing them with `splitScript` (`src/split.ts`, the states of `sqlite3_complete`), which the libSQL driver also uses. `ANALYZE` and `ANALYZE main` are authorized on the history table too, so the history rule refuses them; `ANALYZE <table-or-index>` and `REINDEX` run (`tests/operational.test.ts`).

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
