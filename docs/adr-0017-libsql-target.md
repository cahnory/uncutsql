# ADR 0017 — libSQL as an engine target composed from SQLite

**Accepted (DIA-13-1, 2026-12-01).** This ADR pins a libSQL version, lists its differences from the SQLite that `libs/sqlite` targets, and decides how `@uncutsql/libsql` and `@uncutsql/libsql-driver` compose over the SQLite packages without those packages knowing libSQL (invariant 1). The [multi-dialect roadmap](../ROADMAP.dialects.md#dia-13--libsql-engine-target) tracks the status.

The ADR is based on the source at `94e9fac` and on ADRs [0002](adr-0002-multi-dialect-grammar-composition.md), [0007](adr-0007-engine-version-capability-contracts.md), [0008](adr-0008-shared-components-and-conformance-suite.md), [0012](adr-0012-mariadb-target.md) and [0016](adr-0016-cloudflare-d1-target.md). Paths without a host are relative to the repository root.

- **libSQL source** is cited at the git tag `libsql-0.9.30` of `https://github.com/tursodatabase/libsql`, as `libsql:<path>:<line>`. The extension reference is `libsql:libsql-sqlite3/doc/libsql_extensions.md`; it is identical on `main`. Package metadata comes from `registry.npmjs.org` and `crates.io`, and SQLite's release notes from `https://sqlite.org/changes.html`. Everything was read on 2026-12-01.
- **Probes** ran on 2026-12-01 on darwin-arm64 against the npm package `libsql` `0.5.29` (prebuilt `@libsql/darwin-arm64`), each on a fresh database, compared with Node 24.22.3's `node:sqlite` (SQLite 3.54.1). Facts marked **(probe)** come from them. Slice 2 turns them into native tests (Decision 6).

## Context

### Repository

1. **Grammar hooks.** `sqliteGrammar(overrides)` accepts `primaryExpressions`, `columnConstraints`, `tableConstraints`, `lexicon` and `instrumentRules` (`libs/sqlite/src/grammar.ts:158-177`). Each call assembles an independent frozen record (`:325-425`, `:475-483`). There is no hook for table options.
2. **Table options are module-level.** `tableOptions = repeat(keywordChoice(["WITHOUT ROWID", "STRICT"]))` (`libs/sqlite/src/codecs/table-options.ts:7-11`) is imported by `createTableStatementBodyRule` (`libs/sqlite/src/codecs/create-table-statement/create-table-statement-rule.ts:28,85`). `CreateTable.options` is typed `readonly TableOption[]` (`:39`), exported at `libs/sqlite/src/index.ts:91`.
3. **The model and lowering use the default codecs.**
   - `toDatabaseSchema` maps exactly `STRICT` and `WITHOUT ROWID` to the option keys `sqlite:STRICT` and `sqlite:WITHOUT ROWID` (`libs/sqlite/src/database.ts:136-140`). `tablesFromDatabaseSchema` refuses any other key (`:203-216`), rebuilds the option list from the same two words (`:232-238`) and encodes with the module-level `createTable` (`:9,240`).
   - `migration.ts` imports `createIndex`, `createTrigger`, `createView`, `columnDefinition`, `createTable` and `grammar` directly (`libs/sqlite/src/migration.ts:6-16`), and so does `rebuild.ts` (`libs/sqlite/src/rebuild.ts:7-9`).
   - The lowering rebuilds a table for any change other than added columns and index changes (`migration.ts:292-320`). `hasRowid` tests only `WITHOUT ROWID` (`rebuild.ts:33`).
4. **Grammar features newer than SQLite 3.45.1.** The numeric literal accepts digit separators (`libs/sqlite/src/codecs/numeric-literal.ts:15-17`), and type dimensions refuse them (`libs/sqlite/src/codecs/type-parameter.ts:20-25`). `raiseExpression(expression)` reads its message as any expression (`libs/sqlite/src/codecs/expression/raise-expression.ts:21`), installed as a primary member (`libs/sqlite/src/codecs/expression/sqlite-members.ts:168`). `transformEffect` can fail a decode (`libs/codec/src/combinators.ts:39`).
5. **Schema statements** are `CREATE TABLE`, `CREATE TABLE AS`, `CREATE INDEX`, `CREATE VIEW` and `CREATE TRIGGER` (`libs/sqlite/src/schema-rule.ts:28`). No `ALTER` statement is part of a schema file.
6. **Semantics.** `resolveSemanticSchema` derives each column's domain from SQLite's affinity rules on the declared type name (`libs/sqlite/src/semantic-column-type.ts:36-46,100-128`). It does not depend on the grammar.
7. **SQLite driver.** It is built on `node:sqlite` (`libs/sqlite-driver/src/index.ts:3`):
   - inspection reads `main.sqlite_schema`, excluding `sqlite_*` and the history table (`:38-45`), then decodes with `@uncutsql/sqlite`'s default `schema` and `toDatabaseSchema` (`:15,72-83`);
   - the script body runs under an action-level authorizer that admits one `BEGIN`/`COMMIT` envelope and the foreign-key pragmas (`libs/sqlite-driver/src/script.ts:20-64`), and statements are found through `StatementSync.sourceSQL` (`script.ts:66-85`);
   - history rows carry `dialect = 'sqlite'` (`index.ts:142,206`), and `compact` replays on an in-memory `node:sqlite` (`index.ts:501`, `libs/sqlite-driver/src/compact.ts:81-91`).
8. **Pending SQLite profile.** ADR 0016 Decision 2 plans `sqliteLowering(profile)` in `libs/sqlite` with flavor-free fields; it is not implemented yet. ADR 0012 Decision 4 sets the rules for such hooks: named after what they control, default equal to today's behavior, tested without the derivative, measured (ADR 0002 Decision 10).
9. **Boundaries and CLI.** Edges are listed at `scripts/check-codegen-boundaries.ts:8-25`, the driver-import ban at `:105-116` and the MariaDB naming gate at `:124-139`. `libs/cli/src/official-plugins.json` lists four pairs. The CLI needs `parse`, `format`, `toDatabaseSchema`, `lowerMigration` and `encodeMigration` from a dialect and `apply` and `checkpoint` from a driver (`libs/cli/src/plugins.ts:56-67`). `libs/sqlite` and `libs/sqlite-driver` contain no `libsql` or `turso` token.

### libSQL

**Releases**

- **L1.** The npm package `libsql` (repository `tursodatabase/libsql-js`) has `latest` `0.5.29`, published 2026-03-25, and `next` `0.6.0-pre.43`, published 2026-09-29. `0.5.29` builds on the Rust crate `libsql` `0.9.30` (`libsql-js` `Cargo.toml` at tag `v0.5.29`); `0.6.0-pre.43` builds on `0.10.0-pre.4`. Native code ships as prebuilt optional dependencies (`@libsql/darwin-arm64`, `@libsql/linux-x64-gnu` and seven others); the package has no install script.
- **L2.** The crate `libsql` `0.9.30` (2026-03-19) bundles SQLite **3.45.1** with source id `2024-01-30 16:01:20 e876e51a…alt1` and `LIBSQL_VERSION "0.2.3"` (`libsql:libsql-ffi/bundled/src/sqlite3.c:549-553`, `libsql:libsql-sqlite3/VERSION`). The crate `0.10.0` (2026-10-13) moves to SQLite 3.47.0 (same files at tag `libsql-0.10.0`). **(probe)** `sqlite_version()` returns `3.45.1` and `sqlite_source_id()` the id above. There is no `libsql_version()` SQL function.
- **L3.** `@libsql/client` `0.18.0` (2026-09-02), the client for local files and remote servers, depends on `libsql` `^0.5.28`.

**Grammar extensions**

- **L4. `RANDOM ROWID`.** A table option beside `WITHOUT ROWID` and `STRICT`: `table_option ::= RANDOM nm`, with `nm` equal to `rowid` (`libsql:libsql-sqlite3/src/parse.y:225-232`). `RANDOM` is a fallback keyword, so it stays usable as a name (`parse.y:260-265`). It "is mutually exclusive with `WITHOUT ROWID`" and refuses `AUTOINCREMENT` (`libsql_extensions.md:136-138`; `libsql:libsql-sqlite3/src/build.c:2729`). **(probe)**
  - Lowercase, `STRICT, RANDOM ROWID` and `RANDOM ROWID, STRICT` are accepted and stored verbatim in `sqlite_schema`.
  - `WITHOUT ROWID, RANDOM ROWID` is **accepted**, contrary to the documentation; `AUTOINCREMENT` is refused.
  - `ADD COLUMN` keeps the option in the stored SQL; `RENAME TO` and views work; `pragma_table_list` does not report the option.
  - `node:sqlite` refuses the syntax, and fails to open a libSQL file that contains such a table ("malformed database schema").
- **L5. `ALTER TABLE … ALTER COLUMN x TO x <column definition>`** (`parse.y:1746-1749`, `libsql:libsql-sqlite3/src/alter.c:689`). It rewrites the column's declaration only: "altering constraints … only applies to newly inserted or updated data — existing rows are not rewritten or revalidated" (`libsql_extensions.md:92-93`). It refuses renaming (`alter.c:747`) and `PRIMARY KEY`, `UNIQUE` and generated columns (`alter.c:1887-1895`). **(probe)** Adding `NOT NULL`, a `CHECK` or a `REFERENCES` succeeds over violating rows; `COLUMN` and `TO` are required.
- **L6. Vector column types.** `FLOAT32`, `F32_BLOB`, `FLOAT64`, `F64_BLOB`, `FLOAT1BIT`, `F1BIT_BLOB`, `FLOAT8`, `F8_BLOB`, `FLOAT16`, `F16_BLOB`, `FLOATB16` and `FB16_BLOB`, each with a dimension in parentheses (`libsql:libsql-sqlite3/src/vectorIndex.c:379-392,536-560`). They are ordinary type names to SQLite's grammar, so their affinity follows SQLite's rules: `FLOAT32(3)` has REAL affinity and `F32_BLOB(3)` BLOB affinity. Values are BLOBs built by `vector32(…)` and the other `vector*` functions. **(probe)** Every name works in a plain table and is refused in a `STRICT` table ("unknown datatype"). Without an index, a wrong dimension is stored silently.
- **L7. Vector indexes.** `CREATE INDEX i ON t (libsql_vector_idx(col [, 'key=value' …]))` (`vectorIndex.c:810-893`). The function must wrap exactly one key part, its first argument must be a bare column with a vector type, and the parameters are `type=diskann`, `metric=cosine|l2`, `compress_neighbors=float1bit|float8|float16|floatb16|float32`, `alpha`, `search_l`, `insert_l` and `max_neighbors` (`vectorIndex.c:407-418,876-893`). Creating one adds the table `<index>_shadow`, the index `<index>_shadow_idx` and the table `libsql_vector_meta_shadow` (`libsql:libsql-sqlite3/src/vectorIndexInt.h:240`, `libsql:libsql-sqlite3/src/vectordiskann.c:562-595`). **(probe)**
  - All three appear in `sqlite_schema`. `DROP INDEX` and `DROP TABLE` remove the first two; `libsql_vector_meta_shadow` stays.
  - A user table named `<index>_shadow` makes the index creation fail. An indexed insert with a wrong dimension fails.
  - `UNIQUE`, `WHERE`, `DESC`, `IF NOT EXISTS`, `WITHOUT ROWID` and text primary keys are accepted. An unknown parameter, a non-vector column and an expression argument are refused with the messages of `vectorIndex.c:876-893`.
  - `pragma_index_list` reports an ordinary index. `RENAME TO` rewrites the index SQL. SQLite's rebuild sequence (create, copy with `INSERT OR ROLLBACK`, drop, rename, re-create the index) keeps the index usable.
  - `node:sqlite` fails on the index with "no such function: libsql_vector_idx".
- **L8. Other libSQL syntax.** `CREATE FUNCTION … LANGUAGE wasm` and `DROP FUNCTION` (`parse.y:503-519`) are not compiled into the npm package **(probe:** "Support for user-defined functions is not compiled-in"**)**. `BEGIN READONLY` maps to `DEFERRED` (`parse.y:168-173`). `BEGIN CONCURRENT` is a syntax error **(probe)**. Virtual WAL, the close hook and `xPreparedSql` are C APIs (`libsql_extensions.md:5,311,360`).

**SQLite forms that libSQL lacks**

- **L9.** SQLite added after 3.45.1, among others: digit separators in numeric literals (3.46.0), an arbitrary expression as the second argument of `RAISE` (3.47.0), `if()` (3.48.0), and `ALTER TABLE` adding or removing `NOT NULL` and `CHECK` (3.53.0). **(probe)** libSQL refuses `1_000` ("unrecognized token"), `RAISE(ABORT, 'n' || new.a)` (syntax error), `if()`, `ALTER COLUMN … SET NOT NULL` and `ADD CONSTRAINT`. It accepts large hexadecimal `DEFAULT` literals. The nine files of SQLite's schema corpus (`@uncutsql/sqlite/conformance`) all execute on libSQL.

**Engine behavior relevant to reuse (probe)**

- **L10.** SQLite's migration script runs unchanged on libSQL: `PRAGMA foreign_keys=OFF; BEGIN;` … `COMMIT; PRAGMA foreign_keys=ON;` with a `temp` guard table, `INSERT OR ROLLBACK` guards, `pragma_foreign_key_check(NULL, 'main')` and the `sqlite_sequence` carry-over. A parent rebuild keeps child rows and links under `ON DELETE CASCADE`, and a firing guard rolls the transaction back. `BEGIN IMMEDIATE` works. `PRAGMA foreign_keys` defaults to **1** in this build.
- **L11.** The `libsql` JavaScript API resembles `better-sqlite3`, not `node:sqlite`:
  - `prepare(sql)` compiles the first statement and **silently ignores the rest**, including invalid text; `Statement.source` is `undefined`;
  - `authorizer(rules)` takes a per-table allow/deny record, and every table it does not list is denied, so it cannot express SQLite's action-level rules;
  - the `readonly` open option did not prevent a `CREATE TABLE`; `timeout` is accepted.

**Turso**

- **L12.** Turso Cloud hosts libSQL servers (`sqld`), reached through `@libsql/client` over `libsql://`, `http(s)://` or `ws(s)://` with an auth token. "Turso" also names a separate engine rewritten in Rust. Neither is the engine pinned here.

## Decision 1 — Pinned engine: libSQL 0.9.30 through the npm package `libsql` 0.5.29

- **The engine is libSQL `0.9.30`**, the Rust crate, whose C core is `LIBSQL_VERSION 0.2.3` over SQLite **3.45.1** (L2). The target reaches it through the npm package `libsql` **`0.5.29`**, exact, the newest stable release and the one `@libsql/client` uses (L1, L3).
- **One version, no version contract** (ADR 0007 Decision 3). The driver checks that `sqlite_source_id()` equals the pinned id, which ends in libSQL's `alt1` marker (L2), and reports a mismatch with both ids. The pin moves when a stable `libsql` release embeds a newer crate. Moving to the crate `0.10` line, on SQLite 3.47.0, lifts the digit-separator and `RAISE` restrictions of Decision 3, which the move's slice removes with their tests.
- **Not pinned:** the prerelease `0.6.0-pre.*` line, because a prerelease is a poor test oracle; `sqld` (Decision 6).

## Decision 2 — Scope of libSQL's extensions

| Extension                                     | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RANDOM ROWID` (L4)                           | **In scope.** Parsed, formatted and modeled as the option key `sqlite:RANDOM ROWID`, in the SQLite family's option namespace, as ADR 0012 Decision 4 kept `mysql:` keys. `toDatabaseSchema` refuses it with `WITHOUT ROWID` (the documented rule, although the engine accepts the pair) and with `AUTOINCREMENT`. Adding or removing it rebuilds the table, through the existing rebuild, which copies `rowid` explicitly, so existing rowids survive.                                                                                                                                               |
| Vector column types (L6)                      | **In scope.** They parse as type names today. The semantic resolver declares their domain as `binary` instead of the affinity's REAL (Decision 4). A vector type in a `STRICT` table is refused by `toDatabaseSchema`, as the engine does. The element type and dimension do not enter the semantic vocabulary: that would be a new kind of data (invariant 9) and is a follow-up.                                                                                                                                                                                                                   |
| Vector indexes (L7)                           | **In scope.** They parse as expression indexes today. `toDatabaseSchema` checks the rules of `vectorIndex.c:876-893` statically: exactly one key part, a bare column of the indexed table with a vector type as first argument, and string-literal parameters from the list of L7 with valid values. It refuses objects named `<index>_shadow`, `<index>_shadow_idx` or `libsql_vector_meta_shadow`, case-insensitively. The driver hides the shadow objects from inspection (Decision 5). Creation, drop and rebuild reuse SQLite's lowering (L7). Numeric parameter ranges are left to the engine. |
| `ALTER TABLE … ALTER COLUMN` (L5)             | **Not yet.** It is not schema syntax (fact 5). As a lowering step instead of a rebuild, it neither validates nor converts existing rows, and refuses renames, keys and generated columns, so it would need preflight guards and a second planning path. Rebuilds work on libSQL (L10). A follow-up ADR can add it as a lowering profile field.                                                                                                                                                                                                                                                       |
| `CREATE`/`DROP FUNCTION … LANGUAGE wasm` (L8) | **Not yet.** Not compiled into the pinned package; experimental upstream. The SQLite grammar already rejects it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `BEGIN READONLY`, C APIs (L8)                 | Out of scope: execution or embedding features, not schema syntax.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

## Decision 3 — Grammar: `libsqlGrammar()` over `sqliteGrammar`, with one new flavor-free hook

**`@uncutsql/libsql` exports `libsqlGrammar()` and its default instance `grammar`.** It calls `sqliteGrammar` with these overrides and copies no SQLite rule (invariant 2):

| Difference                                    | Hook                                                                                                                                                                                                                                        | Exists today                   |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `RANDOM ROWID` (L4)                           | **`tableOptions`**: receives SQLite's option word sequences and returns the list. `libsqlGrammar` appends `RANDOM ROWID`.                                                                                                                   | **No: `libs/sqlite` gains it** |
| Digit separators refused (L9)                 | `primaryExpressions` wraps the numeric-literal member, and `columnConstraints` the `Default` member, with a `transformEffect` that fails on a literal containing `_`. The parse error is committed and names libSQL 0.9.30 (SQLite 3.45.1). | Yes (`grammar.ts:163,175`)     |
| `RAISE` message must be a string literal (L9) | `primaryExpressions` wraps the `RaiseExpression` member in the same way.                                                                                                                                                                    | Yes                            |
| Vector types and indexes (L6, L7)             | None: SQLite's type-name and expression-index rules already read them.                                                                                                                                                                      | —                              |

**The `tableOptions` hook** (names illustrative, fixed by slice 1):

- `table-options.ts` becomes a factory, and `createTableStatementBodyRule` takes the assembled option codec as a parameter, so the option list is per assembly (invariant 3). Nothing is mutated or registered (invariant 5).
- The option type becomes a type parameter `Option extends string` of `CreateTable` and of the grammar types, inferred from the hook and defaulting to today's `TableOption`, as the constraint types are inferred from their hooks (`grammar.ts:158-187`). The published SQLite types keep their names and meaning.
- It is tested in `libs/sqlite/tests` with a neutral made-up option, for example `FOO BAR`: propagation to `createTable`, `createTableStatement` and `schema`, and independence from the default grammar.
- The slice measures `libs/sqlite`'s type-check instantiations before and after (ADR 0002 Decision 10).

**Rejected:** a post-parse validation pass in `@uncutsql/libsql` for digit separators and `RAISE`. It would accept the input, then fail without the committed position, and the existing hooks already reach both members.

## Decision 4 — Model, lowering and semantics: flavor-free profiles in `libs/sqlite`

The model and the lowering encode through the default SQLite codecs and list the table options by name (fact 3). A libSQL table therefore needs profile parameters, following ADR 0012 Decision 4 and ADR 0016 Decision 2.

| `libs/sqlite` entry                                                  | New field      | Default (today)                                                                | libSQL profile      |
| -------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------ | ------------------- |
| `sqliteModel(profile?)` → `{ toDatabaseSchema, fromDatabaseSchema }` | `grammar`      | the default grammar                                                            | `libsqlGrammar()`   |
|                                                                      | `tableOptions` | `["STRICT", "WITHOUT ROWID"]` → `sqlite:` keys (`database.ts:136-140,203-238`) | adds `RANDOM ROWID` |
| `sqliteLowering(profile?)` → `{ lowerMigration, encodeMigration }`   | `model`        | the default model                                                              | the libSQL model    |
|                                                                      | `grammar`      | the default codecs (`migration.ts:6-16`, `rebuild.ts:7-9`)                     | `libsqlGrammar()`   |

- `sqliteLowering` is the factory of ADR 0016 Decision 2; whichever target's slice lands first creates it, and the other adds its fields. The libSQL profile keeps every ADR 0016 field at its default: libSQL runs SQLite's envelope, `temp` scratch tables, `INSERT OR ROLLBACK` and the foreign-key pragmas (L10).
- The existing exports `toDatabaseSchema`, `fromDatabaseSchema`, `lowerMigration` and `encodeMigration` become the default instances, with unchanged names, types and output. The SQLite migration tests stay byte-identical.
- **libSQL diagnostics** run after the profiled SQLite model, in `@uncutsql/libsql`, as `SchemaDiffError` diagnostics with a remedy in the message (invariant 10): the `RANDOM ROWID` combinations, vector types in `STRICT` tables, the vector-index rules and the reserved shadow names (Decision 2).
- **Semantics.** `@uncutsql/libsql`'s `resolveSemanticSchema` calls SQLite's, then sets the declared domain of a column whose type matches L6's names (prefix match, case-insensitive, then a parenthesized dimension, as `vectorIndex.c:536-560` matches) to `binary`. The possible values stay as SQLite reports them. No `libs/sqlite` hook is needed, and the mapper and generators are unchanged (invariant 9).

**The libSQL `dialect` record:**

- `name: "libsql"`. History rows carry `dialect = 'libsql'`, so the SQLite driver refuses a libSQL history and the reverse. A libSQL file with a `RANDOM ROWID` table cannot be opened by `node:sqlite` anyway (L4).
- `parse` and `format` from `libsqlGrammar()`'s `schema`, `combineSchemas` as SQLite's, `toDatabaseSchema`, `lowerMigration` and `encodeMigration` from the profiles, `resolveSemanticSchema` as above, and `supportsDropGuards: true` (L10).
- **No language service** in DIA-13. SQLite's is bound to the default grammar (`libs/sqlite/src/language-service.ts:13`) and would flag `RANDOM ROWID`. A grammar-parameterized language service is a follow-up, as for MariaDB (ADR 0012 Decision 6).

## Decision 5 — Execution: `@uncutsql/libsql-driver` over a connector seam in `libs/sqlite-driver`

**`node:sqlite` cannot be the libSQL driver.** It refuses `RANDOM ROWID` and cannot open a file that contains it (L4), and lacks `libsql_vector_idx` (L7). The driver must run libSQL's own library.

**`libs/sqlite-driver` gains `sqliteExecutor(profile)`**, with `executor = sqliteExecutor(nodeSqliteProfile)` and unchanged behavior. The migration protocol (history, `continuesRun`, verification, checkpoint, rollback, adopt, extract, compact) stays in one place, and the profile carries what depends on the library or the dialect:

| Field             | Default (node:sqlite)                                                                                 | libSQL profile                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connector`       | `DatabaseSync` for files and the in-memory replay (`index.ts:189,257,392,421`)                        | `libsql` `Database`, adapted to a minimal `exec`/`all`/`get`/`run`/`close` connection. Read-only access is enforced by the protocol (no writes outside the transaction), not by the open option (L11).                                                                                                                                                                                                                                   |
| `runScriptBody`   | the authorizer and `sourceSQL` splitter of `script.ts:20-85`                                          | a splitter in `@uncutsql/libsql-driver` that follows SQLite's `sqlite3_complete` states over `@uncutsql/sqlite/tokens` trivia, so trigger bodies stay whole; each statement then runs alone, because `prepare` drops the rest (L11). The script's envelope and pragmas are checked by statement keywords, with the same rules and messages as `script.ts`. The history tip is re-read before `COMMIT`, and a change fails the migration. |
| `dialect`         | `@uncutsql/sqlite`'s `schema`, `toDatabaseSchema` and the name `"sqlite"` (`index.ts:15,142,206,502`) | `@uncutsql/libsql`'s record                                                                                                                                                                                                                                                                                                                                                                                                              |
| `internalObjects` | `sqlite_*` and the history table (`index.ts:38-45`)                                                   | adds each vector index's `<index>_shadow` table and `<index>_shadow_idx` index, and `libsql_vector_meta_shadow` (L7)                                                                                                                                                                                                                                                                                                                     |
| `checkEngine`     | none                                                                                                  | the source-id check of Decision 1                                                                                                                                                                                                                                                                                                                                                                                                        |

- **Packages.** `@uncutsql/libsql-driver` depends on `@uncutsql/core`, `@uncutsql/libsql`, `@uncutsql/sqlite` (for `./tokens`), `@uncutsql/sqlite-driver`, `effect` and `libsql` `0.5.29`, exact. `@uncutsql/libsql` imports no driver (invariant 8); `libsql` is only its test devDependency (Decision 6).
- **Exports:** `executor`, `applyMigrations`, `rollbackMigration` and `LibsqlExecutionError`.
- **Target:** a file path, as for SQLite. `libsql://`, `http(s)://` and `ws(s)://` targets are refused with "remote libSQL servers belong to a provider target, which uncutsql does not support yet" (L12).
- **Neutral seam test.** `libs/sqlite-driver/tests` proves the seam with a test-local profile that wraps `node:sqlite` behind the minimal connection and splits without `sourceSQL`, without naming libSQL.

**Rejected:**

- **A libSQL driver that copies `libs/sqlite-driver`'s protocol** (invariant 2).
- **Running scripts with `exec`.** The driver could no longer refuse a second envelope or a stray pragma before it runs.
- **`@libsql/client`.** Its local mode wraps the same `libsql` package (L3) behind an asynchronous API, and its remote mode is the provider's concern.

## Decision 6 — Native harness

- **Pin.** `libsql` `0.5.29`, exact and locked, is a dependency of `@uncutsql/libsql-driver` and a devDependency of `@uncutsql/libsql` for its native tests. Its native code comes from the platform package, with no install script (L1), so `pnpm-workspace.yaml` gains no `allowBuilds` entry; slice 2 confirms this under pnpm.
- **Running.** In-process, with a fresh `:memory:` database or a file in `mkdtemp` per check. No server, container or download beyond the lockfile. `UNCUTSQL_LIBSQL=off` skips the native tests with its reason. Any other failure to load fails the run with a remedy, as with the other native harnesses.
- **Probes.** `libs/libsql/tests/native/probes.test.ts` turns L2 and L4–L11 into assertions, so a moved pin shows which fact changed.
- **Shared and specific tests.** Shared: SQLite's schema corpus executed on libSQL and modeled by the libSQL dialect; `migrationConformance`; the SQLite driver's executor scenarios run through the libSQL profile. Specific: the libSQL fixtures (`RANDOM ROWID`, vector types and indexes, the refused SQLite forms) and the probes.
- **Rejected: `sqld` as the harness.** It is a network server distributed as a binary or a container, which the repository's harness rules avoid by default (ADR 0012 Decision 2), and it is the Turso provider's runtime, not the engine's (L12).

## Decision 7 — Conformance, boundaries and the CLI

**Conformance (ADR 0008).**

- `libs/libsql/tests/conformance.test.ts`:
  - `captureIsolation`;
  - `grammarConformance("libSQL", grammar, corpus, …)`, with SQLite's rule corpus plus libSQL fixtures for the changed rules (table options, numeric literal, `RAISE`, `DEFAULT`);
  - `modelConformance("libSQL", …)` over SQLite's valid corpus and libSQL's fixtures;
  - `assertIndependent` over `grammar`, a second `libsqlGrammar()` and SQLite's `grammar`.
- `migrationConformance("libSQL", …)` from `@uncutsql/libsql-driver`'s native tests, with `NativeTargets` yielding fresh libSQL files.
- **Rebuild acceptance** on native libSQL: a parent with children that have rows, a `RANDOM ROWID` table whose rowids must survive, and a table with a vector index that must answer `vector_top_k` after the rebuild.
- `apps/demo/tests/coexistence.test.ts` gains libSQL. SQLite's outputs must stay byte-identical once the libSQL assembly is built in the same process.

**Boundaries** (`scripts/check-codegen-boundaries.ts`):

- `libsql: ["codec", "conformance", "core", "sqlite"]` and `"libsql-driver": ["conformance", "core", "libsql", "sqlite", "sqlite-driver"]`.
- `libsql` joins the owners whose `src/` may not import a driver, and the pattern gains `libsql` and `@libsql/*`.
- A new gate fails when a file under the `src/` or `tests/` of `libs/sqlite` or `libs/sqlite-driver` matches `/libsql|turso/i`, the permanent form of the roadmap's acceptance that the SQLite package is unaware of libSQL.

**CLI.** `official-plugins.json` gains `{ "dialect": "@uncutsql/libsql", "drivers": ["@uncutsql/libsql-driver"] }`, with its init tests. `libs/cli` gains no dependency and no code path.

## Decision 8 — Relationship to Turso

The roadmap keeps provider and engine distinct (Concepts). This target is the **engine** libSQL 0.9.30 on a local file, with no provider. A future **Turso provider target** follows ADR 0007 Decision 5: a dialect and driver pair over this engine, whose driver reaches `sqld` through `@libsql/client` (`libsql://` and an auth token from the environment). Its restrictions (interactive transactions over HTTP, pragmas, the server's libSQL version, embedded replicas) are verified when it is designed, against the provider's documentation and a server. The Rust engine also named Turso (L12) is a different engine, and would need its own ADR.

## Decision 9 — Implementation slices

Each slice fits one session, ends with `pnpm check` green, and updates the DIA-13 status. Slices that change `libs/sqlite` or `libs/sqlite-driver` keep their existing tests byte-identical and measure type-check instantiations before and after (ADR 0002 Decision 10).

1. **Table-option hook and the libSQL grammar.**
   - `tableOptions` in `sqliteGrammar` (Decision 3), with the neutral test and the measurement.
   - `@uncutsql/libsql` with README and DEVELOPMENT, `libsqlGrammar()` and `grammar`: `RANDOM ROWID`, and the digit-separator and `RAISE` refusals.
   - Boundaries and the `/libsql|turso/i` gate (Decision 7), `grammarConformance`, `captureIsolation` and `assertIndependent`.
2. **Native harness and probes.**
   - `libsql` `0.5.29` as a devDependency of `@uncutsql/libsql`, `UNCUTSQL_LIBSQL=off`, and the probe tests of Decision 6, checking the absence of an install script under pnpm.
   - A differential check: every input that `libs/sqlite`'s parser tests accept, executed on libSQL. A refused form that the grammar still accepts is added to Decision 3's refusals in the same slice, or amends this ADR if no existing hook reaches it.
3. **Model, lowering and semantics.**
   - `sqliteModel(profile)` and the `grammar` and `model` fields of `sqliteLowering(profile)` (Decision 4), creating the factory if ADR 0016's slice 1 has not landed.
   - The libSQL model and its diagnostics, the semantic wrapper, and the `dialect` record.
   - `modelConformance`, and lowering tests of a `RANDOM ROWID` change and a vector-indexed rebuild, executed natively.
4. **Executor seam.**
   - `sqliteExecutor(profile)` in `libs/sqlite-driver` with the fields of Decision 5, and the neutral seam test. `executor` keeps its behavior and its tests.
5. **`@uncutsql/libsql-driver`.**
   - The libsql connector, the statement splitter and its checks, the internal-object filter, the engine check, target parsing, and `compact` replaying on libSQL.
   - `migrationConformance`, the rebuild acceptance, and the shared executor scenarios on native libSQL.
6. **CLI, demo and closure.**
   - The official-plugins entry, coexistence, and the demo sequence on a libSQL file (`generate`, `apply`, a rebuild, `rollback`, `codegen`).
   - The closure greps and the DIA-13 Outcome.

## Rejected alternatives

- **Reusing `@uncutsql/sqlite`'s record and driver unchanged.** `node:sqlite` cannot open a libSQL file with a `RANDOM ROWID` table or run a vector index (L4, L7), and the default grammar refuses `RANDOM ROWID`.
- **A shared SQLite-family package.** The differences are one table option, two refusals, diagnostics and a library adapter. Moving SQLite's code into a family package would give the same parameters with no more isolation (ADR 0012 Decision 4, invariant 1).
- **Pinning the `0.6.0` prerelease for SQLite 3.47.0.** See Decision 1.
- **`sqld` or a container as the harness.** See Decision 6.

## Consequences

- `libs/sqlite` gains a `tableOptions` grammar hook and `sqliteModel(profile)`, and shares `sqliteLowering(profile)` with D1, all additive. `libs/sqlite-driver` gains `sqliteExecutor(profile)`. Their default behavior and script format are unchanged, and a permanent gate keeps both free of libSQL.
- libSQL users get SQLite's schema language plus `RANDOM ROWID`, vector columns and vector indexes, codegen with vector columns typed as binary, and SQLite's migration strategy on their engine.
- Forms that SQLite accepts after 3.45.1 are refused with a message naming libSQL 0.9.30, until the pin moves.
- Remote libSQL and Turso stay out until a provider target is designed (Decision 8).
