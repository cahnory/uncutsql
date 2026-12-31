# @uncutsql/sqlite-driver

## 0.7.0

### Minor Changes

- 6bc2cde: **Breaking:** The driver applies, adopts, extracts and compacts databases with virtual tables, and leaves their shadow tables out of the model.

  Breaking: a migration with `ATTACH` or `DETACH`, or with a virtual table module the connection lacks, is refused before any of its statements runs, with new messages: `statement <n>: UncutSQL checks the migration but does not run attached databases` and ``statement <n>: UncutSQL checks the migration but this connection has no module `<name>` ``.

### Patch Changes

- Updated dependencies [6bc2cde]
- Updated dependencies [6bc2cde]
  - @uncutsql/core@0.22.0
  - @uncutsql/sqlite@0.15.0

## 0.6.8

### Patch Changes

- Updated dependencies [2dc007d]
- Updated dependencies [2dc007d]
  - @uncutsql/sqlite@0.14.1
  - @uncutsql/core@0.21.0

## 0.6.7

### Patch Changes

- Updated dependencies [cee34b4]
- Updated dependencies [cee34b4]
  - @uncutsql/sqlite@0.14.0
  - @uncutsql/core@0.20.0

## 0.6.6

### Patch Changes

- Updated dependencies [5311ad9]
- Updated dependencies [5311ad9]
  - @uncutsql/sqlite@0.13.0
  - @uncutsql/core@0.19.0

## 0.6.5

### Patch Changes

- Updated dependencies [44e90a9]
  - @uncutsql/core@0.18.0
  - @uncutsql/sqlite@0.12.1

## 0.6.4

### Patch Changes

- Updated dependencies [0ca29e5]
- Updated dependencies [0ca29e5]
  - @uncutsql/core@0.17.0
  - @uncutsql/sqlite@0.12.0

## 0.6.3

### Patch Changes

- Updated dependencies [7cf7fc3]
- Updated dependencies [7cf7fc3]
  - @uncutsql/core@0.16.0
  - @uncutsql/sqlite@0.11.0

## 0.6.2

### Patch Changes

- Updated dependencies [235e9cd]
- Updated dependencies [ae6483c]
  - @uncutsql/sqlite@0.10.1
  - @uncutsql/core@0.15.0

## 0.6.1

### Patch Changes

- Updated dependencies [d2315ca]
- Updated dependencies [cd2c517]
- Updated dependencies [2eba7e4]
  - @uncutsql/core@0.14.0
  - @uncutsql/sqlite@0.10.0

## 0.6.0

### Minor Changes

- 1a94b2a: Migrations may use `SAVEPOINT`, `RELEASE` and `ROLLBACK TO` inside their transaction. A migration that contains `VACUUM` is refused before anything runs, since SQLite cannot run it inside a transaction. The script splitter is exported as `splitScript`.

### Patch Changes

- Updated dependencies [c526f6d]
- Updated dependencies [45a120c]
- Updated dependencies [1a94b2a]
- Updated dependencies [1a94b2a]
  - @uncutsql/sqlite@0.9.0
  - @uncutsql/core@0.13.0

## 0.5.1

### Patch Changes

- Updated dependencies [ed0de47]
- Updated dependencies [ed0de47]
- Updated dependencies [f62cf7a]
  - @uncutsql/core@0.12.0
  - @uncutsql/sqlite@0.8.0

## 0.5.0

### Minor Changes

- 738509c: **Breaking:** The `SqliteProfile` hooks `connector`, `checkEngine` and `runScriptBody` return an `Effect` failing with `SqliteExecutionError` instead of throwing. A profile refuses an engine by failing the `checkEngine` Effect.

### Patch Changes

- Updated dependencies [738509c]
  - @uncutsql/core@0.11.0
  - @uncutsql/sqlite@0.7.1

## 0.4.2

### Patch Changes

- 009b7e4: Applying a migration that adds a column to a `STRICT` table no longer fails with `Unsupported PRAGMA in migration script`.
- Updated dependencies [127884b]
- Updated dependencies [9d01889]
- Updated dependencies [57a876c]
- Updated dependencies [3580fee]
- Updated dependencies [bdf04a0]
- Updated dependencies [7d67169]
- Updated dependencies [7e609d0]
- Updated dependencies [e055891]
- Updated dependencies [98692a5]
- Updated dependencies [9d01889]
- Updated dependencies [870358a]
- Updated dependencies [57a876c]
- Updated dependencies [bdf04a0]
- Updated dependencies [9ca6274]
- Updated dependencies [d55e3b5]
  - @uncutsql/core@0.10.0
  - @uncutsql/sqlite@0.7.0

## 0.4.1

### Patch Changes

- Updated dependencies [d98b448]
- Updated dependencies [d98b448]
- Updated dependencies [b1de51e]
- Updated dependencies [b1de51e]
  - @uncutsql/core@0.9.0
  - @uncutsql/sqlite@0.6.0

## 0.4.0

### Minor Changes

- e6cb9c6: **Breaking:** Migrations are now two files: `NNNNNN.up.sql` holds the up SQL and `NNNNNN.down.sql` holds the down SQL, without the `-- | ` prefixes. A compacted baseline is a pair too: `baseline-NNNNNN.up.sql` and `baseline-NNNNNN.down.sql`. A migration with only one of its files, or a file with no migration, is an error. The down file of a migration that cannot be rolled back holds `-- uncutsql-down unavailable: <reason>`.

  Each migration has one checksum over both of its files, so editing a down file is detected like editing an up file. The lock file is `formatVersion` 3, and the migration chain header and the database history store the pair checksum. Single-file migrations are no longer read.

  `@uncutsql/core`: `MigrationSource.down` is required: `{ sql }` for executable down SQL, or `{ reason, text }`, where `text` is the complete unavailable down file. `migrationRun` no longer takes a digest function. It exports the pair checksum, `hashMigrationPair(up, down)`.

  Drivers: `compact` returns the baseline up SQL only, and the CLI writes the baseline down file.

  `@uncutsql/cli`: `check` skips standalone `.down.sql` files. `hashMigration` is removed; use `hashMigrationPair(up, down)`, re-exported from `@uncutsql/core`.

### Patch Changes

- Updated dependencies [e6cb9c6]
  - @uncutsql/core@0.8.0
  - @uncutsql/sqlite@0.5.2

## 0.3.3

### Patch Changes

- Updated dependencies [589548c]
  - @uncutsql/core@0.7.0
  - @uncutsql/sqlite@0.5.1

## 0.3.2

### Patch Changes

- Updated dependencies [a2a0d82]
  - @uncutsql/core@0.6.0
  - @uncutsql/sqlite@0.5.0

## 0.3.1

### Patch Changes

- Updated dependencies [d933ebf]
- Updated dependencies [6d49b58]
- Updated dependencies [c6ee8c6]
- Updated dependencies [24f2a7e]
- Updated dependencies [74a41cc]
- Updated dependencies [c55b0b8]
- Updated dependencies [c6ee8c6]
- Updated dependencies [ce61aaa]
  - @uncutsql/core@0.5.0
  - @uncutsql/sqlite@0.4.0

## 0.3.0

### Minor Changes

- 9191bd6: **Breaking:** `extract` returns `{ omitted: [], parts }` instead of the array of parts. The extracted SQL is unchanged. Upgrade the CLI with this package.

### Patch Changes

- Updated dependencies [5a4c78e]
- Updated dependencies [59160d5]
- Updated dependencies [e7dd32d]
- Updated dependencies [2b1a582]
- Updated dependencies [9191bd6]
- Updated dependencies [520eed0]
- Updated dependencies [2b1a582]
- Updated dependencies [59160d5]
- Updated dependencies [2b1a582]
- Updated dependencies [a6c0b55]
  - @uncutsql/core@0.4.0
  - @uncutsql/sqlite@0.3.1

## 0.2.2

### Patch Changes

- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
- Updated dependencies [6328dbe]
  - @uncutsql/core@0.3.0
  - @uncutsql/sqlite@0.3.0

## 0.2.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/sqlite@0.2.1
  - @uncutsql/core@0.2.1

## 0.2.0

### Minor Changes

- 6b7b447: `sqliteExecutor(profile)` runs the SQLite migration protocol (apply, rollback, checkpoint, adopt, extract and compact) over another SQLite-compatible library or engine; `executor` is `sqliteExecutor(nodeSqliteProfile)`. `extract` now waits up to 5 seconds for a locked database, like the other commands, instead of failing at once.

### Patch Changes

- Updated dependencies [6b7b447]
- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
  - @uncutsql/sqlite@0.2.0
