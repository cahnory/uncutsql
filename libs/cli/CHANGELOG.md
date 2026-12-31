# @uncutsql/cli

## 0.15.0

### Minor Changes

- 58fc062: New `uncutsql ci` command: runs `check`, `verify`, `drift` (schema changes without a migration), `codegen` and `rebase` checks and prints one report as text, markdown or JSON. With `--base <revision>` it lists the migrations the branch adds and their risks (removed tables and columns, type changes that may lose data or fail, data statements written by hand), classified with the decisions each migration recorded. `--fail-on` sets when it exits with 1. See [docs/ci.md](https://github.com/cahnory/uncutsql/blob/main/docs/ci.md).
- 6bc2cde: `generate`, `rebase` and the other migration commands handle SQLite virtual tables: the data question of a dropped or recreated one may be answered `copy` or `rebuild` where the module allows it. `decisions.schema.json` accepts these files.

### Patch Changes

- Updated dependencies [6bc2cde]
  - @uncutsql/core@0.22.0

## 0.14.3

### Patch Changes

- 2dc007d: Schema files that change a role, a database, a tablespace or a server setting are refused with `UnmanagedClusterObject`, also without `managedSchemas`. External roles, databases and tablespaces are passed to `apply`, and the `generate` confirmation names them, for example `new role app_owner`.
- Updated dependencies [2dc007d]
  - @uncutsql/core@0.21.0

## 0.14.2

### Patch Changes

- 007b80f: `generate` confirmation names the external kinds `publication`, `foreign data wrapper` and `server`, for example `new publication supabase_realtime`.
- Updated dependencies [cee34b4]
  - @uncutsql/core@0.20.0

## 0.14.1

### Patch Changes

- Updated dependencies [5311ad9]
  - @uncutsql/core@0.19.0

## 0.14.0

### Minor Changes

- 44e90a9: A schema directory loads in dependency order: a file comes after the files that declare what its statements need, and path order decides among the others. Migrations are never reordered, and SQLite keeps path order. Two files that need each other are refused with the statement and file of each step, and every command that reads the directory refuses it the same way. `combineSchemaParts` takes an optional `paths` parameter to name the files in that message.

### Patch Changes

- Updated dependencies [44e90a9]
  - @uncutsql/core@0.18.0

## 0.13.0

### Minor Changes

- 0ca29e5: `generate` asks about removed composite, range, base and shell types and their removed attributes (drop or rename), in the terminal and in the decision file.

### Patch Changes

- Updated dependencies [0ca29e5]
  - @uncutsql/core@0.17.0

## 0.12.1

### Patch Changes

- Updated dependencies [7cf7fc3]
  - @uncutsql/core@0.16.0

## 0.12.0

### Minor Changes

- a1f0a3a: JSON files the CLI reads may contain comments and trailing commas (JSONC): the configuration, `package.json`, plugin manifests and decision files. `.uncutsqlrc.jsonc` and `uncutsql.config.jsonc` are discovered. `init` keeps comments and layout when it updates a JSON configuration, and `--merge-decisions` keeps the comments of a decision file next to the questions they are written beside. Parse errors now name a line and column.

## 0.11.2

### Patch Changes

- Updated dependencies [ae6483c]
  - @uncutsql/core@0.15.0

## 0.11.1

### Patch Changes

- 2eba7e4: A statement whose `WITH` modifies data counts as a data statement, and finalize asks about each destructive part. The `UnwrittenFitGuard` diagnostic names a table only when the statement writes one table.
- Updated dependencies [d2315ca]
- Updated dependencies [2eba7e4]
  - @uncutsql/core@0.14.0

## 0.11.0

### Minor Changes

- 1a94b2a: `verify` warns about a statement that is not modelled yet, naming its file and statement number, with the reason, and checks the structure only up to that statement (as it does for a file that does not parse). `check` reports the statement outcomes of a schema (`NotModelledYet`, `OpaqueStatement`, `UnmatchedTransaction`) at their statement and fails on them.

### Patch Changes

- Updated dependencies [c526f6d]
- Updated dependencies [45a120c]
- Updated dependencies [1a94b2a]
  - @uncutsql/codec@0.4.0
  - @uncutsql/core@0.13.0

## 0.10.2

### Patch Changes

- Updated dependencies [ed0de47]
- Updated dependencies [f62cf7a]
  - @uncutsql/core@0.12.0

## 0.10.1

### Patch Changes

- 738509c: When a dialect gives a blank reason for a migration without down SQL, the down file records "No reason given." instead of the command crashing.
- Updated dependencies [738509c]
  - @uncutsql/core@0.11.0

## 0.10.0

### Minor Changes

- 89250f7: `finalize`, and `generate` when it writes a migration, print a cost preview of the up file: rewrites, rows possibly written, validation scans, index builds, locks held until commit and firing triggers.
- 57a876c: **Breaking:** Migrations can be edited and can change data:

  - `generate --draft` writes `draft.up.sql` and `draft.down.sql`, empty when the schema did not change. `finalize` checks them and publishes the next migration; `discard` removes them. `generate` refuses to run while a draft exists.
  - Answering `migrate` to a removed table or column, a retyped column or a removed enum label makes `generate` write the draft pair laid out as expand, fill and contract. You write the fill, which carries the data: the old object is renamed to `__uncutsql_old_<name>` when the new schema reuses its name. The down mirrors the answer, with its decisions line pre-filled. In PostgreSQL, a retyped column keeps its position by re-creating the table's tail, a full rewrite under an exclusive lock.
  - `finalize` checks that carried data is read into a surviving column, not that its values are right.
  - `finalize` asks before a statement deletes or overwrites data (`--interactive`, or `draft.decisions.json` with `--write-decisions`, `--merge-decisions`, `--rewrite-decisions`, `--decisions`).
  - `apply`, `up` and `verify` fail while a draft exists, unless you pass `--ignore-draft`.
  - `adopt` refuses a range of migrations that holds data statements, generated ones included, unless you pass `--confirm-data`.
  - `rebase` checks the data statements of a migration it keeps in place. On SQLite and PostgreSQL, `finalize` regenerates a stale draft that holds data statements from your schema files, carrying the statements you wrote.
  - `check` reports the errors of a numbered or draft down file against the schema after its up.
  - A decision file of `generate` or `migration` must hold `"kind": "generate"`.

- 9d01889: `rebase` handles migrations that change data:

  - On SQLite and PostgreSQL, `regenerate` carries the data statements you wrote in the migrations it replaces, between the expand and contract parts of the new migration. Other dialects refuse `regenerate` over data statements: `skip` them first.
  - `uncutsql.rebase.json` gets new decisions: `Concurrent` (the target's data statements wrote what yours writes or reads), `Overlap` (your statement and a generated one do the same step: `keep_carried` or `keep_regenerated`) and `Analysis` (your statement would be judged differently, or no longer applies).
  - Migrations that rebase keeps are checked in place, with `Concurrent` and `Analysis` decisions.
  - `finalize` regenerates a stale draft that holds data statements the same way, and keeps the draft when it cannot.
  - On PostgreSQL, when the new migration answers a column's type change `migrate`, `keep_carried` uses your conversion of that column instead of the generated expand, fill and contract, and down converts it back directly. Rebase stops when the new migration also changes something else on that table, or any view.

- e055891: Authored writes are checked to fit their columns on PostgreSQL, SQLite, libSQL and D1:

  - `finalize`, `generate` and `rebase` refuse a value that can never fit its column, a SQLite literal the column would store altered, and a value the engine may alter without a trace. Write the conversion with `CAST` to accept the last one.
  - Dialects answer through a new `fitGuard` hook. No guard is written into migrations: a dialect that answers `Guard` is refused.

### Patch Changes

- Updated dependencies [127884b]
- Updated dependencies [9d01889]
- Updated dependencies [57a876c]
- Updated dependencies [3580fee]
- Updated dependencies [bdf04a0]
- Updated dependencies [7d67169]
- Updated dependencies [7e609d0]
- Updated dependencies [e055891]
  - @uncutsql/core@0.10.0

## 0.9.0

### Minor Changes

- d98b448: **Breaking:** The CLI exports an editor API: `loadDialectModule` loads a configured dialect with its language service, `loadMapper` loads a mapper profile, `pluginPackage` names a plugin's package and version, `combineSchemaParts` and `resolveConfiguredSchema` build the schema of a project, and `runPromise` runs its Effects. The VS Code extension uses it.

  **Breaking.** `loadLanguageService` is removed; `loadDialectModule` replaces it. Codegen uses core's `mapProfiles` and `generate` instead of its own internals.

- b1de51e: **Breaking:** Review conversion loss and conversion failure separately when generating a migration that changes a column type. Allow conversion loss or guard against it, and choose whether failed conversions abort the migration or use a validated fallback literal.

  **Breaking.** Pass `dialect.typeChange` as the last argument to `prepareMigrationDecisions`, `mergeMigrationDecisions` and `resolveMigrationDecisions` to get type-change questions. Omitting it skips those questions, and dialect lowering refuses retypes that need answers. `MigrationDecision` now includes `TypeChangeDecision`. Narrow it with `"kind" in decision`. Refresh older decision files that lack required type-change answers with `--merge-decisions`. Older CLIs refuse files containing type-change decisions.

  A type-change answer is carried by `--merge-decisions` only while the column's source and target types stay the same. The CLI refuses a number in a decision file or fallback prompt that JavaScript cannot represent exactly, such as `0.10000000000000001` or `9007199254740993`.

### Patch Changes

- Updated dependencies [150aefd]
- Updated dependencies [d98b448]
- Updated dependencies [b1de51e]
  - @uncutsql/codec@0.3.0
  - @uncutsql/core@0.9.0

## 0.8.0

### Minor Changes

- e6cb9c6: **Breaking:** Migrations are now two files: `NNNNNN.up.sql` holds the up SQL and `NNNNNN.down.sql` holds the down SQL, without the `-- | ` prefixes. A compacted baseline is a pair too: `baseline-NNNNNN.up.sql` and `baseline-NNNNNN.down.sql`. A migration with only one of its files, or a file with no migration, is an error. The down file of a migration that cannot be rolled back holds `-- uncutsql-down unavailable: <reason>`.

  Each migration has one checksum over both of its files, so editing a down file is detected like editing an up file. The lock file is `formatVersion` 3, and the migration chain header and the database history store the pair checksum. Single-file migrations are no longer read.

  `@uncutsql/core`: `MigrationSource.down` is required: `{ sql }` for executable down SQL, or `{ reason, text }`, where `text` is the complete unavailable down file. `migrationRun` no longer takes a digest function. It exports the pair checksum, `hashMigrationPair(up, down)`.

  Drivers: `compact` returns the baseline up SQL only, and the CLI writes the baseline down file.

  `@uncutsql/cli`: `check` skips standalone `.down.sql` files. `hashMigration` is removed; use `hashMigrationPair(up, down)`, re-exported from `@uncutsql/core`.

### Patch Changes

- Updated dependencies [e6cb9c6]
  - @uncutsql/core@0.8.0

## 0.7.0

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

## 0.6.0

### Minor Changes

- a2a0d82: Run on Node.js 22.19 or later instead of 24.11. The SQLite, Cloudflare D1 and libSQL drivers still need Node.js 24.11 or later: the SQLite and D1 drivers check migration scripts with `node:sqlite` features that Node.js 22 does not have, and the libSQL driver builds on the SQLite one.

### Patch Changes

- Updated dependencies [a2a0d82]
  - @uncutsql/codec@0.2.0
  - @uncutsql/core@0.6.0

## 0.5.0

### Minor Changes

- ca2ce2a: **Breaking:** `apply`, `up` and `down` tell the driver which externals each migration, or down script, relies on, so that it can check them before running anything.

  Breaking: they now need a dialect when the lock declares externals; `applyGenerated` takes it as `options.dialect`.

- 6d49b58: `apply`, `up` and `down` print on stderr, once, that the driver is waiting for the migration lock, when the driver reports it; `applyGenerated` takes `options.onLockWait`. They no longer hold the migration directory lock while reading the database checkpoint, so `generate` is not blocked meanwhile.
- e40f787: **Breaking:** `uncutsql generate` writes a new or changed `DECLARE EXTERNAL` into the lock only after confirmation, given by `--confirm-externals` or by answering "Do they match the database?" under `--interactive`. Otherwise it lists the externals and writes nothing. `extract` notes when the extracted schema declares externals. Breaking: `generateMigration` takes a `confirmExternals` callback (type `ConfirmExternals`, exported from the package API), and it fails with `GenerationError` when externals are new or changed and the callback is missing or returns `false`. `--confirm-externals` is a new flag.
- c6ee8c6: New `uncutsql rebase --onto <directory>` moves a branch's migrations on top of another chain when both generated the same numbers. Statements that no longer apply are answered with rebase decisions (`skip`, `retarget`, `regenerate`), interactively or in a decision file (`@uncutsql/cli/schemas/rebase.schema.json`). The API exports `rebaseGenerated`.
- 49c202d: **Breaking:** `uncutsql verify` replays the migrations statically and compares the resulting schema with the lock. A statement that is not supported yet gives a warning.

  Breaking: `verify` now needs a dialect. `verifyGenerated` takes the dialect and the parsed schema files, and returns `{ count, warning? }`.

### Patch Changes

- Updated dependencies [d933ebf]
- Updated dependencies [6d49b58]
- Updated dependencies [c6ee8c6]
- Updated dependencies [24f2a7e]
- Updated dependencies [74a41cc]
  - @uncutsql/core@0.5.0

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
