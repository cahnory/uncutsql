# @uncutsql/cli

## 0.4.0

### Minor Changes

- 9191bd6: **Breaking:** `extract` accepts `--allow-omissions`. When a driver cannot extract some objects, it lists them and exits with status 1 without writing, unless the flag is set. `managedSchemas` is passed to the driver, and the success message no longer suggests `adopt` for drivers that lack it. This release needs drivers that implement the new `extract` result of `@uncutsql/core`, so upgrade them together.
- 520eed0: `adopt` and `compact` accept `--replay-database <url>` and pass it, with the external declarations of the lock, to the driver.
- a6c0b55: **Breaking:** Migration decisions ask about renamed enum types and values. `MigrationDecision` is now a union of table and enum decisions, and older CLIs refuse a decision file that holds an enum decision.

### Patch Changes

- 59160d5: PostgreSQL comments are supported: the CLI names the commented object when `apply` finds a changed comment, and in the editor go to definition, find references and rename follow `COMMENT ON` targets.
- Updated dependencies [5a4c78e]
- Updated dependencies [59160d5]
- Updated dependencies [e7dd32d]
- Updated dependencies [2b1a582]
- Updated dependencies [9191bd6]
- Updated dependencies [520eed0]
- Updated dependencies [2b1a582]
- Updated dependencies [a6c0b55]
  - @uncutsql/core@0.4.0

## 0.3.0

### Minor Changes

- 1feeaaf: Add the `managedSchemas` configuration key (PostgreSQL): the schemas UncutSQL manages. Without it, UncutSQL manages `public` and every schema your files create. With it, `generate`, `diff` and `codegen` check your schema files against the list.

### Patch Changes

- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
  - @uncutsql/core@0.3.0

## 0.2.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/core@0.2.1
  - @uncutsql/codec@0.1.1

## 0.2.0

### Minor Changes

- 6b7b447: `uncutsql init` and the official plugin list now offer DuckDB (`@uncutsql/duckdb`, `@uncutsql/duckdb-driver`), Cloudflare D1 (`@uncutsql/d1`, `@uncutsql/d1-driver`) and libSQL (`@uncutsql/libsql`, `@uncutsql/libsql-driver`).

### Patch Changes

- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
