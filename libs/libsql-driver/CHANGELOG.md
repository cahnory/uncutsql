# @uncutsql/libsql-driver

## 0.3.0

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
  - @uncutsql/libsql@0.4.0
  - @uncutsql/core@0.7.0
  - @uncutsql/sqlite@0.5.1
  - @uncutsql/sqlite-driver@0.3.3

## 0.2.2

### Patch Changes

- daae698: Mark the package as experimental in its README. MySQL, MariaDB, DuckDB, Cloudflare D1 and libSQL support is a proof of concept that is not actively developed. UncutSQL focuses on SQLite and PostgreSQL. No code changes.
- Updated dependencies [daae698]
- Updated dependencies [a2a0d82]
  - @uncutsql/libsql@0.3.0
  - @uncutsql/core@0.6.0
  - @uncutsql/sqlite@0.5.0
  - @uncutsql/sqlite-driver@0.3.2

## 0.2.1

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
  - @uncutsql/libsql@0.2.0
  - @uncutsql/sqlite-driver@0.3.1

## 0.2.0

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
- Updated dependencies [9191bd6]
  - @uncutsql/core@0.4.0
  - @uncutsql/sqlite@0.3.1
  - @uncutsql/libsql@0.1.3
  - @uncutsql/sqlite-driver@0.3.0

## 0.1.2

### Patch Changes

- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
- Updated dependencies [6328dbe]
  - @uncutsql/core@0.3.0
  - @uncutsql/sqlite@0.3.0
  - @uncutsql/libsql@0.1.2
  - @uncutsql/sqlite-driver@0.2.2

## 0.1.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/sqlite-driver@0.2.1
  - @uncutsql/sqlite@0.2.1
  - @uncutsql/libsql@0.1.1
  - @uncutsql/core@0.2.1

## 0.1.0

### Minor Changes

- 6b7b447: First release of libSQL 0.9 support: `@uncutsql/libsql` reads SQLite schemas with libSQL's additions (`RANDOM ROWID`, vector columns and indexes) and writes migrations; `@uncutsql/libsql-driver` applies, rolls back, extracts, adopts and compacts on a local libSQL database file.

### Patch Changes

- Updated dependencies [6b7b447]
- Updated dependencies [6b7b447]
- Updated dependencies [6b7b447]
- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
  - @uncutsql/libsql@0.1.0
  - @uncutsql/sqlite-driver@0.2.0
  - @uncutsql/sqlite@0.2.0
