# @uncutsql/sqlite-driver

## 0.2.0

### Minor Changes

- 6b7b447: `sqliteExecutor(profile)` runs the SQLite migration protocol (apply, rollback, checkpoint, adopt, extract and compact) over another SQLite-compatible library or engine; `executor` is `sqliteExecutor(nodeSqliteProfile)`. `extract` now waits up to 5 seconds for a locked database, like the other commands, instead of failing at once.

### Patch Changes

- Updated dependencies [6b7b447]
- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
  - @uncutsql/sqlite@0.2.0
