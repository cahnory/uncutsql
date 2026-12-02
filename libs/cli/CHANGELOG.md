# @uncutsql/cli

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
