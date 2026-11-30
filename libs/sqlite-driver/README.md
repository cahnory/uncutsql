# @uncutsql/sqlite-driver

Optional Node SQLite migration executor. Exports `executor`, `applyMigrations`
and `SqliteExecutionError`; implements the core `MigrationExecutor` contract.

This package owns `node:sqlite` access. It depends on `@uncutsql/sqlite` for schema
inspection; the dialect never imports this driver. Select it with the CLI's
`--driver @uncutsql/sqlite-driver` flag or `driver` configuration setting.

See the [workspace README](../../README.md) for execution constraints and history
semantics. Run `pnpm --filter @uncutsql/sqlite-driver check` to verify the driver.

## Supported engine

The engine is the SQLite library bundled with Node's `node:sqlite`. The package's `engines` field
(`node >= 24.11.0`, `package.json`) pins that library. The driver has no runtime version check, so
the Node version is the only control.

## Roadmap

- [x] Validate the reserved history table’s column constraints before using it.
- [x] Inspect views in live schemas and verify that migrations preserve them during table rebuilds.
- [x] Extend live schema inspection and rebuild verification to triggers.

See the [workspace roadmap](../../ROADMAP.md) for cross-project sequencing.
