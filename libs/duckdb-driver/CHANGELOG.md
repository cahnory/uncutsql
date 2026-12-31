# @uncutsql/duckdb-driver

## 0.5.14

### Patch Changes

- Updated dependencies [6bc2cde]
- Updated dependencies [6bc2cde]
  - @uncutsql/core@0.22.0
  - @uncutsql/duckdb@0.8.2

## 0.5.13

### Patch Changes

- Updated dependencies [2dc007d]
- Updated dependencies [2dc007d]
  - @uncutsql/duckdb@0.8.1
  - @uncutsql/core@0.21.0

## 0.5.12

### Patch Changes

- Updated dependencies [cee34b4]
- Updated dependencies [cee34b4]
  - @uncutsql/duckdb@0.8.0
  - @uncutsql/core@0.20.0

## 0.5.11

### Patch Changes

- Updated dependencies [5311ad9]
- Updated dependencies [5311ad9]
  - @uncutsql/duckdb@0.7.0
  - @uncutsql/core@0.19.0

## 0.5.10

### Patch Changes

- Updated dependencies [44e90a9]
  - @uncutsql/core@0.18.0
  - @uncutsql/duckdb@0.6.2

## 0.5.9

### Patch Changes

- Updated dependencies [0ca29e5]
  - @uncutsql/core@0.17.0
  - @uncutsql/duckdb@0.6.1

## 0.5.8

### Patch Changes

- Updated dependencies [7cf7fc3]
- Updated dependencies [7cf7fc3]
  - @uncutsql/core@0.16.0
  - @uncutsql/duckdb@0.6.0

## 0.5.7

### Patch Changes

- Updated dependencies [eaa656e]
- Updated dependencies [ae6483c]
  - @uncutsql/duckdb@0.5.8
  - @uncutsql/core@0.15.0

## 0.5.6

### Patch Changes

- Updated dependencies [d2315ca]
- Updated dependencies [2eba7e4]
  - @uncutsql/core@0.14.0
  - @uncutsql/duckdb@0.5.7

## 0.5.5

### Patch Changes

- Updated dependencies [c526f6d]
- Updated dependencies [1a94b2a]
  - @uncutsql/duckdb@0.5.6
  - @uncutsql/core@0.13.0

## 0.5.4

### Patch Changes

- Updated dependencies [ed0de47]
- Updated dependencies [f62cf7a]
  - @uncutsql/core@0.12.0
  - @uncutsql/duckdb@0.5.5

## 0.5.3

### Patch Changes

- Updated dependencies [738509c]
  - @uncutsql/core@0.11.0
  - @uncutsql/duckdb@0.5.4

## 0.5.2

### Patch Changes

- Updated dependencies [127884b]
- Updated dependencies [9d01889]
- Updated dependencies [57a876c]
- Updated dependencies [3580fee]
- Updated dependencies [bdf04a0]
- Updated dependencies [7d67169]
- Updated dependencies [7e609d0]
- Updated dependencies [57a876c]
- Updated dependencies [e055891]
  - @uncutsql/core@0.10.0
  - @uncutsql/duckdb@0.5.3

## 0.5.1

### Patch Changes

- Updated dependencies [d98b448]
- Updated dependencies [b1de51e]
  - @uncutsql/core@0.9.0
  - @uncutsql/duckdb@0.5.2

## 0.5.0

### Minor Changes

- e6cb9c6: **Breaking:** Migrations are now two files: `NNNNNN.up.sql` holds the up SQL and `NNNNNN.down.sql` holds the down SQL, without the `-- | ` prefixes. A compacted baseline is a pair too: `baseline-NNNNNN.up.sql` and `baseline-NNNNNN.down.sql`. A migration with only one of its files, or a file with no migration, is an error. The down file of a migration that cannot be rolled back holds `-- uncutsql-down unavailable: <reason>`.

  Each migration has one checksum over both of its files, so editing a down file is detected like editing an up file. The lock file is `formatVersion` 3, and the migration chain header and the database history store the pair checksum. Single-file migrations are no longer read.

  `@uncutsql/core`: `MigrationSource.down` is required: `{ sql }` for executable down SQL, or `{ reason, text }`, where `text` is the complete unavailable down file. `migrationRun` no longer takes a digest function. It exports the pair checksum, `hashMigrationPair(up, down)`.

  Drivers: `compact` returns the baseline up SQL only, and the CLI writes the baseline down file.

  `@uncutsql/cli`: `check` skips standalone `.down.sql` files. `hashMigration` is removed; use `hashMigrationPair(up, down)`, re-exported from `@uncutsql/core`.

### Patch Changes

- Updated dependencies [e6cb9c6]
  - @uncutsql/core@0.8.0
  - @uncutsql/duckdb@0.5.1

## 0.4.0

### Minor Changes

- 589548c: **Breaking:** The CLI now loads an experimental dialect or driver only once your configuration accepts it by name. The MySQL, MariaDB, DuckDB, Cloudflare D1 and libSQL dialects and drivers are experimental: a project using one of them fails with a message until you add, for example:

  ```json
  "experimentalDialect": "mysql",
  "experimentalDriver": "mysql"
  ```

  The names are `mysql`, `mariadb`, `duckdb`, `d1` and `libsql`. A project that only generates code needs `experimentalDialect` alone. On the command line, `--experimental-dialect <name>` and `--experimental-driver <name>` do the same for one command. `uncutsql init` labels these packages and writes the keys after you confirm. SQLite and PostgreSQL projects are unaffected.

### Patch Changes

- Updated dependencies [589548c]
- Updated dependencies [589548c]
  - @uncutsql/duckdb@0.5.0
  - @uncutsql/core@0.7.0

## 0.3.0

### Minor Changes

- a2a0d82: Run on Node.js 22.19 or later instead of 24.11. The SQLite, Cloudflare D1 and libSQL drivers still need Node.js 24.11 or later: the SQLite and D1 drivers check migration scripts with `node:sqlite` features that Node.js 22 does not have, and the libSQL driver builds on the SQLite one.

### Patch Changes

- daae698: Mark the package as experimental in its README. MySQL, MariaDB, DuckDB, Cloudflare D1 and libSQL support is a proof of concept that is not actively developed. UncutSQL focuses on SQLite and PostgreSQL. No code changes.
- Updated dependencies [daae698]
- Updated dependencies [a2a0d82]
  - @uncutsql/duckdb@0.4.0
  - @uncutsql/core@0.6.0

## 0.2.0

### Minor Changes

- db1f61a: `checkpoint`, `apply` and `rollback` now wait for the database file lock with no deadline, instead of failing after 5 s with "retry when it has finished". They report the wait once, on stderr or through `ExecutionOptions.onLockWait` when it is given. Any other failure to open the file still fails at once.

### Patch Changes

- Updated dependencies [d933ebf]
- Updated dependencies [6d49b58]
- Updated dependencies [c6ee8c6]
- Updated dependencies [c6ee8c6]
- Updated dependencies [24f2a7e]
- Updated dependencies [74a41cc]
  - @uncutsql/core@0.5.0
  - @uncutsql/duckdb@0.3.0

## 0.1.3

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
  - @uncutsql/duckdb@0.2.0

## 0.1.2

### Patch Changes

- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
  - @uncutsql/core@0.3.0
  - @uncutsql/duckdb@0.1.2

## 0.1.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/duckdb@0.1.1
  - @uncutsql/core@0.2.1

## 0.1.0

### Minor Changes

- 6b7b447: First release of DuckDB 2.0 support: `@uncutsql/duckdb` reads and formats DuckDB schemas, including the nested types `LIST`, `ARRAY`, `STRUCT` and `MAP`, writes migrations and resolves schemas for code generation; `@uncutsql/duckdb-driver` applies and rolls back migrations on a DuckDB database file.

### Patch Changes

- Updated dependencies [6b7b447]
- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
  - @uncutsql/duckdb@0.1.0
