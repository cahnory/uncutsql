# @uncutsql/sqlite-driver — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Optional Node SQLite migration executor. Exports `executor`, `applyMigrations`
and `SqliteExecutionError`; implements the core `MigrationExecutor` contract.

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

## Supported engine

The engine is the SQLite library bundled with Node's `node:sqlite`. The package's `engines` field
(`node >= 24.11.0`, `package.json`) pins that library. The driver has no runtime version check, so
the Node version is the only control.

## Roadmap

- [x] Validate the reserved history table’s column constraints before using it.
- [x] Inspect views in live schemas and verify that migrations preserve them during table rebuilds.
- [x] Extend live schema inspection and rebuild verification to triggers.

See the [workspace roadmap](../../ROADMAP.md) for cross-project sequencing.
