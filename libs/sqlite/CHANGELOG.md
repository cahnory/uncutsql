# @uncutsql/sqlite

## 0.15.0

### Minor Changes

- 6bc2cde: **Breaking:** Schemas and migrations may use virtual tables (FTS3, FTS4, FTS5, R*Tree, Geopoly, `dbstat`, the vocabulary and tokenizer tables, and unknown modules) and `ATTACH`/`DETACH`. `generate` writes virtual tables and asks what happens to their rows when it drops or recreates one. Attached databases are checked, not applied, and their content is opaque.

  Breaking: `fromDatabaseSchema` and the model hold virtual tables (`virtualTables`, `CreateVirtualTable` in `SqliteModelObject`), and `MigrationOperation` gains `CreateVirtualTable`, `CopyVirtualTable` and `RebuildVirtualTable`.

  Breaking: the semantic schema holds virtual tables as relations of kind `virtualTable`, with `hiddenColumns`.

  Breaking: `ATTACH` and `DETACH` are session statements that replay checks, and `CREATE VIRTUAL TABLE` is a structural one; neither is refused with `NotModelledYet`, except the known limits of the README.

  Breaking: the arguments of `CreateVirtualTable` stay `ModuleArgument` tokens in the AST, but replay now reads those of the modules SQLite ships: it refuses what SQLite refuses, and generated SQL spells them canonically.

  Breaking: refusal messages of the new forms follow SQLite's. Shadow tables are protected and their names reserved, and an FTS table's external content cannot be dropped or renamed under it.

### Patch Changes

- Updated dependencies [6bc2cde]
  - @uncutsql/core@0.22.0

## 0.14.1

### Patch Changes

- 2dc007d: `fromDatabaseSchema` refuses the core state that SQLite does not model, external roles, databases and tablespaces, cluster state, privileges and default privileges, with `EncodeError`. Lowering refuses privileges and default privileges the same way.
- Updated dependencies [2dc007d]
  - @uncutsql/core@0.21.0

## 0.14.0

### Minor Changes

- cee34b4: **Breaking:** `fromDatabaseSchema` and lowering refuse the core lists that SQLite does not model, operators, operator families, casts, conversions, languages, transforms, access methods, text search objects, foreign data, publications, subscriptions and security labels, with `UnsupportedOperator`, `UnsupportedOperatorFamily`, `UnsupportedCast`, `UnsupportedConversion`, `UnsupportedLanguage`, `UnsupportedTransform`, `UnsupportedAccessMethod`, `UnsupportedTextSearch`, `UnsupportedForeignData`, `UnsupportedPublication`, `UnsupportedSubscription` and `UnsupportedSecurityLabel`. Externals of the new kinds (`publications`, `foreignData`) are refused with `UnsupportedExternal`, and `publicationMembers` with `UnsupportedPublication`.

  Breaking: `MigrationDiagnostic.code` gains those codes. Breaking for exhaustive consumers.

### Patch Changes

- Updated dependencies [cee34b4]
  - @uncutsql/core@0.20.0

## 0.13.0

### Minor Changes

- 5311ad9: **Breaking:** `fromDatabaseSchema` and lowering refuse the core lists that SQLite does not model, rules, policies, event triggers and statistics, with `UnsupportedRule`, `UnsupportedPolicy`, `UnsupportedEventTrigger` and `UnsupportedStatistics`.

  Breaking: `MigrationDiagnostic.code` gains those four codes. Breaking for exhaustive consumers.

### Patch Changes

- Updated dependencies [5311ad9]
  - @uncutsql/core@0.19.0

## 0.12.1

### Patch Changes

- Updated dependencies [44e90a9]
  - @uncutsql/core@0.18.0

## 0.12.0

### Minor Changes

- 0ca29e5: A model that holds types, domains or collations, and a migration that creates, alters or drops them, are refused by name (`UnsupportedTypeObject`) instead of being ignored.

### Patch Changes

- Updated dependencies [0ca29e5]
  - @uncutsql/core@0.17.0

## 0.11.0

### Minor Changes

- 7cf7fc3: The semantic schema says which dialect resolved it (`"sqlite"`, `"postgresql"`, `"mysql"`, `"duckdb"`, `"libsql"`; D1 resolves as SQLite), and a foreign key carries its constraint's name when the SQL declares one (`CONSTRAINT author FOREIGN KEY ...`).

### Patch Changes

- Updated dependencies [7cf7fc3]
  - @uncutsql/core@0.16.0

## 0.10.1

### Patch Changes

- 235e9cd: `CREATE TABLE … AS SELECT` names a repeated column that ends or starts with a colon as SQLite does: `a:` and `:5` lose that suffix before the `:N` one is added.
- Updated dependencies [ae6483c]
  - @uncutsql/core@0.15.0

## 0.10.0

### Minor Changes

- cd2c517: `CREATE TABLE … AS SELECT` replays instead of being refused with `NotModelledYet`: the new table gets the typed columns of its query, and `INSERT`, `UPDATE` and `DELETE` on it get data flows. A query whose columns are not known yet is still refused, naming the construct.

### Patch Changes

- Updated dependencies [d2315ca]
- Updated dependencies [2eba7e4]
  - @uncutsql/core@0.14.0

## 0.9.0

### Minor Changes

- 1a94b2a: **Breaking:** SQLite schemas parse every form of the syntax catalog (431 forms, 100% of the catalog, with rejection probes refused), and every statement gets a class and an effect:

  - New statements: `ANALYZE`, `REINDEX`, `VACUUM`, `ATTACH`, `DETACH`, `EXPLAIN [QUERY PLAN]`, `SAVEPOINT`, `RELEASE`, `ROLLBACK TO`, `CREATE VIRTUAL TABLE` and the SQLite 3.53 `ALTER TABLE` constraint actions and `DROP COLUMN`. `ROLLBACK` and `ROLLBACK TO` restore the schema of their transaction or savepoint.
  - `ATTACH`, `DETACH`, `CREATE VIRTUAL TABLE`, `CREATE TABLE … AS` and `PRAGMA legacy_alter_table = on` are refused with `NotModelledYet`; `PRAGMA writable_schema` with `OpaqueStatement`.
  - Breaking: `PragmaForeignKeys` is replaced by `Pragma`, which reads any pragma name and prints names and values as written. `CREATE TABLE … AS` is refused with `NotModelledYet` instead of `UnsupportedSchemaStatement`.

### Patch Changes

- c526f6d: Parsing is faster: a 200-table SQLite schema parses in half the time, and PostgreSQL schemas in about 20–35% less. Errors and their messages are unchanged.

  `@uncutsql/codec` adds what made it faster, for grammars built on it:

  - `Codec.refuse`, the error a codec's decode certainly fails with at a position, found without decoding. `alternatives`, `optional`, `repeat` and `attempt` skip a member that refuses and still report its error. `guarded(refuse, codec)` builds a token from one check.
  - `lexemeOf`, `keywordToken` and `exactToken`, the token leaves of a dialect, and `TriviaStep` with `fromTriviaStep` to write trivia once.
  - `firstContinuation` and `continuationScans`, for an expression engine that reuses its last operator scan at the same position.

- 45a120c: Expressions parse faster: about 20% on SQLite schemas and up to 18% on PostgreSQL ones. Errors and their messages are unchanged.

  `@uncutsql/codec` lets expression forms refuse like other codecs: an `ExpressionMember` may carry `refuse`, and `firstPrimary` tries primary forms in order, skipping those that refuse while still reporting their errors. `refusalOf(codec)` passes a codec's refusal to a form that starts with it, and `scanned(scan, encode)` builds a token from one synchronous scan.

- Updated dependencies [c526f6d]
- Updated dependencies [45a120c]
- Updated dependencies [1a94b2a]
  - @uncutsql/codec@0.4.0
  - @uncutsql/core@0.13.0

## 0.8.0

### Minor Changes

- ed0de47: **Breaking:** The `@uncutsql/sqlite/create-table` subpath is removed: import the same names from `@uncutsql/sqlite`.

  `SqliteLexical`, `ColumnWithLabel` and `SubqueryRules`, which exported rules and member records use, are now exported, so a consumer's declaration emit can name them.

- f62cf7a: **Breaking:** Insert and update schemas now refuse values the database would refuse or silently change: text longer than a declared `VARCHAR(n)` length or a `varchar(n)` length, integers outside their range, decimals with too many digits (as numbers or strings), and non-finite numbers the column does not keep, such as `NaN` on SQLite. Select schemas read every value the column keeps. The mapper's `limits` option (default `true`) turns the write checks off. The contract is version 3 and replaces versions 1 and 2, with no path for older inputs. Effect generates `Schema.Finite` for a plain number, so `NaN` and `Infinity` are refused on reads too. Kysely output is unchanged.

### Patch Changes

- Updated dependencies [ed0de47]
- Updated dependencies [f62cf7a]
  - @uncutsql/core@0.12.0

## 0.7.1

### Patch Changes

- Updated dependencies [738509c]
  - @uncutsql/core@0.11.0

## 0.7.0

### Minor Changes

- e055891: Authored writes are checked to fit their columns on PostgreSQL, SQLite, libSQL and D1:

  - `finalize`, `generate` and `rebase` refuse a value that can never fit its column, a SQLite literal the column would store altered, and a value the engine may alter without a trace. Write the conversion with `CAST` to accept the last one.
  - Dialects answer through a new `fitGuard` hook. No guard is written into migrations: a dialect that answers `Guard` is refused.

- 9d01889: `toDataFlow` lowers each statement to a data flow, and `carryStatements` puts your data statements into a regenerated migration, which is then split into expand and contract around them.
- 870358a: `toDataFlow` states the cost of each statement: table rewrites, validation scans, index builds, the database write lock and the triggers that fire.
- 57a876c: **Breaking:** - Schema files and migrations accept `DELETE`, `INSERT … VALUES | DEFAULT VALUES`, `INSERT OR <verb>`, `ON CONFLICT` and `UPDATE … FROM`, and report each data statement's read and write sets. In the parsed AST, `Insert.or` replaces `orRollback` and `Insert.query` is absent for `DEFAULT VALUES`.
  - In a script with `BEGIN … COMMIT`, `PRAGMA foreign_keys` inside the transaction and a data statement outside it are errors.
  - An empty migration plan encodes to `BEGIN;` and `COMMIT;`.
  - The language service can analyze and complete a script that follows other scripts.
  - `sqlite_sequence` resolves in a schema that has ever held an `AUTOINCREMENT` table, as in SQLite, so compacted baselines replay in full.
- bdf04a0: A migration that answers `migrate` to a removed table or column, or to a retyped column, is laid out as expand, fill and contract. When the new schema reuses the old name, the old object is renamed to `__uncutsql_old_<name>` first, and the fill reads it. A down mirrors the answers and re-creates what up removed, empty. A migrated type change of a column in a non-`STRICT` table is mirrored back by its down too.
- d55e3b5: Data flows model casts, `CASE`, the common text functions, `coalesce`, `nullif` and affinity conversions, and state value domains:

  - `finalize` and `generate` refuse (`NeverFits`) a write of a value that can never fit its column, such as `'12abc'` into a `STRICT` `INTEGER` column.
  - They refuse (`AlteredLiteral`) a text literal or default that a numeric column would store as a differently spelled number, such as `'0012'`.
  - Domains follow column affinity, so copies between columns of the same affinity and defaults such as `DATETIME DEFAULT '2020-01-01'` are accepted.
  - A hand-written table copy no longer asks about the columns it copies unchanged.
  - Generated TypeScript types are unchanged: non-numeric text in a numeric column is only labelled.

### Patch Changes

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
  - @uncutsql/core@0.10.0

## 0.6.0

### Minor Changes

- d98b448: The language service's `analyze` returns the parse result as `ast`, so the editor parses each document once, and declared tables and columns carry a `subject`. Mapper hovers in the VS Code extension use both. Without them, the editor keeps its existing features and shows no mapper hovers.
- b1de51e: **Breaking:** Apply reviewed type-change guards and fallback literals when rebuilding tables. Retyping a column that can hold BLOB values to TEXT affinity is refused.

  Lowering reports `UnresolvedTypeChange` when a retype is missing a required answer. It reports `UnsupportedTypeChange` for a retype to TEXT affinity from a column that can hold BLOB values, including columns of non-STRICT tables.

### Patch Changes

- Updated dependencies [150aefd]
- Updated dependencies [d98b448]
- Updated dependencies [b1de51e]
  - @uncutsql/codec@0.3.0
  - @uncutsql/core@0.9.0

## 0.5.2

### Patch Changes

- Updated dependencies [e6cb9c6]
  - @uncutsql/core@0.8.0

## 0.5.1

### Patch Changes

- Updated dependencies [589548c]
  - @uncutsql/core@0.7.0

## 0.5.0

### Minor Changes

- a2a0d82: Run on Node.js 22.19 or later instead of 24.11. The SQLite, Cloudflare D1 and libSQL drivers still need Node.js 24.11 or later: the SQLite and D1 drivers check migration scripts with `node:sqlite` features that Node.js 22 does not have, and the libSQL driver builds on the SQLite one.

### Patch Changes

- Updated dependencies [a2a0d82]
  - @uncutsql/codec@0.2.0
  - @uncutsql/core@0.6.0

## 0.4.0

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
  - @uncutsql/core@0.5.0

## 0.3.1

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
- Updated dependencies [a6c0b55]
  - @uncutsql/core@0.4.0

## 0.3.0

### Minor Changes

- 6328dbe: Completion of table and column names in the editor at `REFERENCES`, in key lists and in `CREATE INDEX`. `@uncutsql/d1` inherits it.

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

- 6b7b447: Dialects built on SQLite can reuse its grammar, schema model and migrations: `sqliteGrammar({ tableOptions })` accepts other table options (with `sqliteTableOptions` and `tableOptionsRule`), `sqliteModel(profile)` maps them to the schema model, and `sqliteLowering(profile)` writes migrations for engines with other script requirements. The default grammar, model and migration scripts are unchanged.

### Patch Changes

- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
