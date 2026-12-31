# @uncutsql/libsql

## 0.8.0

### Minor Changes

- 6bc2cde: Cloudflare D1 and libSQL take SQLite's virtual tables and check `ATTACH` and `DETACH`, which their drivers still refuse to run. Each README lists the modules the engine ships. The D1 driver applies, adopts, extracts and rolls back databases with FTS5 tables.

### Patch Changes

- Updated dependencies [6bc2cde]
- Updated dependencies [6bc2cde]
  - @uncutsql/core@0.22.0
  - @uncutsql/sqlite@0.15.0

## 0.7.5

### Patch Changes

- Updated dependencies [2dc007d]
- Updated dependencies [2dc007d]
  - @uncutsql/sqlite@0.14.1
  - @uncutsql/core@0.21.0

## 0.7.4

### Patch Changes

- Updated dependencies [cee34b4]
- Updated dependencies [cee34b4]
  - @uncutsql/sqlite@0.14.0
  - @uncutsql/core@0.20.0

## 0.7.3

### Patch Changes

- Updated dependencies [5311ad9]
- Updated dependencies [5311ad9]
  - @uncutsql/sqlite@0.13.0
  - @uncutsql/core@0.19.0

## 0.7.2

### Patch Changes

- Updated dependencies [44e90a9]
  - @uncutsql/core@0.18.0
  - @uncutsql/sqlite@0.12.1

## 0.7.1

### Patch Changes

- Updated dependencies [0ca29e5]
- Updated dependencies [0ca29e5]
  - @uncutsql/core@0.17.0
  - @uncutsql/sqlite@0.12.0

## 0.7.0

### Minor Changes

- 7cf7fc3: The semantic schema says which dialect resolved it (`"sqlite"`, `"postgresql"`, `"mysql"`, `"duckdb"`, `"libsql"`; D1 resolves as SQLite), and a foreign key carries its constraint's name when the SQL declares one (`CONSTRAINT author FOREIGN KEY ...`).

### Patch Changes

- Updated dependencies [7cf7fc3]
- Updated dependencies [7cf7fc3]
  - @uncutsql/core@0.16.0
  - @uncutsql/sqlite@0.11.0

## 0.6.5

### Patch Changes

- Updated dependencies [235e9cd]
- Updated dependencies [ae6483c]
  - @uncutsql/sqlite@0.10.1
  - @uncutsql/core@0.15.0

## 0.6.4

### Patch Changes

- Updated dependencies [d2315ca]
- Updated dependencies [cd2c517]
- Updated dependencies [2eba7e4]
  - @uncutsql/core@0.14.0
  - @uncutsql/sqlite@0.10.0

## 0.6.3

### Patch Changes

- Updated dependencies [c526f6d]
- Updated dependencies [45a120c]
- Updated dependencies [1a94b2a]
- Updated dependencies [1a94b2a]
  - @uncutsql/codec@0.4.0
  - @uncutsql/sqlite@0.9.0
  - @uncutsql/core@0.13.0

## 0.6.2

### Patch Changes

- Updated dependencies [ed0de47]
- Updated dependencies [ed0de47]
- Updated dependencies [f62cf7a]
  - @uncutsql/core@0.12.0
  - @uncutsql/sqlite@0.8.0

## 0.6.1

### Patch Changes

- Updated dependencies [738509c]
  - @uncutsql/core@0.11.0
  - @uncutsql/sqlite@0.7.1

## 0.6.0

### Minor Changes

- e055891: Authored writes are checked to fit their columns on PostgreSQL, SQLite, libSQL and D1:

  - `finalize`, `generate` and `rebase` refuse a value that can never fit its column, a SQLite literal the column would store altered, and a value the engine may alter without a trace. Write the conversion with `CAST` to accept the last one.
  - Dialects answer through a new `fitGuard` hook. No guard is written into migrations: a dialect that answers `Guard` is refused.

### Patch Changes

- 57a876c: Data statements in migrations are not supported yet for this dialect: `finalize` refuses a draft that holds one, `generate --draft` needs a schema change, and `generate` refuses a `migrate` answer.
- 9d01889: Through the shared SQLite analysis, `generate` and `finalize` print a cost preview, and refuse a migration that would write a value its column cannot hold or would store altered, such as a table rebuild with `INTEGER DEFAULT '0012'`.
- 98692a5: Replay refuses a `CREATE INDEX` that names a column its table does not have (`UndeclaredColumn`), as the database does. It was accepted before, so `generate` and `check` now report such schema sources, and `rebase` asks about such a statement.

  In libSQL, a vector index on a missing column is now `UndeclaredColumn` instead of `VectorIndexColumn`.

- 9ca6274: Schema files and migrations accept `ALTER TABLE [schema.]t RENAME [COLUMN] a TO b`. References follow the new name as in SQLite; renames whose result cannot be predicted are refused.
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

## 0.5.0

### Minor Changes

- b1de51e: **Breaking:** Apply reviewed type-change guards and fallback literals when rebuilding tables. Retyping a column that can hold BLOB values to TEXT affinity is refused.

  Lowering reports `UnresolvedTypeChange` when a retype is missing a required answer. It reports `UnsupportedTypeChange` for a retype to TEXT affinity from a column that can hold BLOB values, including columns of non-STRICT tables.

### Patch Changes

- Updated dependencies [150aefd]
- Updated dependencies [d98b448]
- Updated dependencies [d98b448]
- Updated dependencies [b1de51e]
- Updated dependencies [b1de51e]
  - @uncutsql/codec@0.3.0
  - @uncutsql/core@0.9.0
  - @uncutsql/sqlite@0.6.0

## 0.4.1

### Patch Changes

- Updated dependencies [e6cb9c6]
  - @uncutsql/core@0.8.0
  - @uncutsql/sqlite@0.5.2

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
  - @uncutsql/core@0.7.0
  - @uncutsql/sqlite@0.5.1

## 0.3.0

### Minor Changes

- a2a0d82: Run on Node.js 22.19 or later instead of 24.11. The SQLite, Cloudflare D1 and libSQL drivers still need Node.js 24.11 or later: the SQLite and D1 drivers check migration scripts with `node:sqlite` features that Node.js 22 does not have, and the libSQL driver builds on the SQLite one.

### Patch Changes

- daae698: Mark the package as experimental in its README. MySQL, MariaDB, DuckDB, Cloudflare D1 and libSQL support is a proof of concept that is not actively developed. UncutSQL focuses on SQLite and PostgreSQL. No code changes.
- Updated dependencies [a2a0d82]
  - @uncutsql/codec@0.2.0
  - @uncutsql/core@0.6.0
  - @uncutsql/sqlite@0.5.0

## 0.2.0

### Minor Changes

- c6ee8c6: New optional `Dialect.editStatements` skips or retargets statements of a script and keeps the rest of the text; SQLite, D1, libSQL and PostgreSQL implement it. A refused edit fails with `StatementEditError`. `DiffDiagnostic.missing` names the missing object when `table` and `column` do not.
- c55b0b8: The language service reports statements that cannot apply in order at their position, and completion, go to definition and rename follow `ALTER TABLE` and `DROP` inside a file.
- c6ee8c6: **Breaking:** Schema files accept `DROP TABLE | INDEX | VIEW | TRIGGER`, `ALTER TABLE … RENAME TO` and `ADD [COLUMN]`, and `INSERT [OR ROLLBACK] INTO … SELECT`, `UPDATE` and `SELECT`, whose names are checked and which change nothing. This covers what `uncutsql generate` writes. `IF NOT EXISTS` has no effect over an equal object and is refused over a different one.

  Breaking: the `Statement` union gains members. In `@uncutsql/libsql`, each schema rule applies to the schema as it stands after the statement, and `libsqlDiagnostics` is now a `SqliteStatementRule`.

- ce61aaa: **Breaking:** SQLite, D1 and libSQL apply schema statements in the order they are written: the table of a `CREATE INDEX` and the table or view of a `CREATE TRIGGER` must be declared earlier (in a schema directory, in the same file or one that sorts before it). Diagnostics locate the failing statement. `BEGIN`, `BEGIN IMMEDIATE`, `COMMIT` and `PRAGMA foreign_keys=ON|OFF` are accepted and have no effect; other statements are reported as not supported yet.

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

## 0.1.3

### Patch Changes

- 59160d5: A schema model that holds comments is refused with `UnsupportedComment`, naming each commented object, instead of being written without them. Comments are not supported in this dialect yet.
- 2b1a582: A schema model that holds extensions is refused with `UnsupportedExtension`, naming each extension, instead of being written without them. Extensions are not supported in this dialect yet.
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

## 0.1.2

### Patch Changes

- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
- Updated dependencies [6328dbe]
  - @uncutsql/core@0.3.0
  - @uncutsql/sqlite@0.3.0

## 0.1.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/sqlite@0.2.1
  - @uncutsql/core@0.2.1
  - @uncutsql/codec@0.1.1

## 0.1.0

### Minor Changes

- 6b7b447: First release of libSQL 0.9 support: `@uncutsql/libsql` reads SQLite schemas with libSQL's additions (`RANDOM ROWID`, vector columns and indexes) and writes migrations; `@uncutsql/libsql-driver` applies, rolls back, extracts, adopts and compacts on a local libSQL database file.

### Patch Changes

- Updated dependencies [6b7b447]
- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
  - @uncutsql/sqlite@0.2.0
