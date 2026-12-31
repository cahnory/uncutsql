# @uncutsql/core

## 0.22.0

### Minor Changes

- 6bc2cde: **Breaking:** The model holds virtual tables, and `diff`, `generate` and the loss checks handle them (ADR 0077).

  Breaking: `DatabaseSchema` gains `virtualTables` (`DatabaseVirtualTable`), and the decoder accepts the key.

  Breaking: `SemanticRelation.kind` gains `"virtualTable"`, and a resolved relation may carry `hiddenColumns`: the columns `SELECT *` does not return. Breaking for exhaustive consumers.

  Breaking: `DatabaseDiff["changes"]` gains `VirtualTableAdded`, `VirtualTableRemoved`, `VirtualTableChanged` and `VirtualTableRenamed`; `MigrationProcedure` gains `CreateVirtualTable`, `DropVirtualTable`, `ReplaceVirtualTable` and `RenameVirtualTable`; the data question of a virtual table lists its `answers`, which may be `copy` or `rebuild`. `TypeChangeSupport` gains the optional `virtualTables` member. Breaking for exhaustive consumers.

## 0.21.0

### Minor Changes

- 2dc007d: **Breaking:** `DatabaseSchema` gains the lists `privileges` (the access list of each object whose list is not the default) and `defaultPrivileges`, absent when empty, and `environment`, the cluster state of replay, which `diffDatabases`, procedures and canonical models never read. `DatabaseExternals` gains `roles`, `databases` and `tablespaces`, reported by `changedExternals`. `diffDatabases` compares both lists, pairing privileges across renames, and the migration procedures are `SetPrivileges` and `SetDefaultPrivileges`. `checkManagedScope` reports `UnmanagedClusterObject` for each change of a role, database, tablespace or server setting that the schema files make, with or without a list of managed schemas. `privilegesKey`, `privilegeObjects`, `defaultPrivilegesKey` and `declaresDefaultPrivileges` are exported.

  Breaking: `DatabaseDiff["changes"]`, `MigrationProcedure` and `ExternalChange` (kinds `role`, `database`, `tablespace`) gain the variants above, and the decoder accepts the keys `privileges`, `defaultPrivileges`, `environment`, `roles`, `databases` and `tablespaces`. Breaking for exhaustive consumers.

## 0.20.0

### Minor Changes

- cee34b4: **Breaking:** `DatabaseSchema` gains the lists `operators`, `operatorFamilies` (classes inside their family), `casts`, `conversions`, `languages`, `transforms`, `accessMethods`, `textSearch`, `foreignData`, `publications`, `subscriptions` and `securityLabels`, absent when empty. `validateDatabase` checks each for a repeated name or key (`DuplicateOperator`, `DuplicateOperatorFamily`, `DuplicateOperatorClass`, `DuplicateCast`, `DuplicateConversion`, `DuplicateLanguage`, `DuplicateTransform`, `DuplicateAccessMethod`, `DuplicateTextSearchConfiguration`, `DuplicateTextSearchDictionary`, `DuplicateTextSearchParser`, `DuplicateTextSearchTemplate`, `DuplicateForeignDataWrapper`, `DuplicateServer`, `DuplicateUserMapping`, `DuplicatePublication`, `DuplicateSubscription`), `diffDatabases` has a change for each, and security labels are paired across renames. `DatabaseExternals` gains `publications` and `foreignData` (foreign data wrappers and servers), and `DatabaseSchema` gains `publicationMembers`, the tables of managed schemas that an external publication holds; `changedExternals` reports the new externals, and `procedureMembers` is exported. `diffDatabases` has the changes `PublicationMemberAdded`, `PublicationMemberRemoved` and `PublicationMemberChanged`, and the migration procedures are `CreatePublicationMember`, `DropPublicationMember` and `AlterPublicationMember`. The migration procedures are `Create`, `Drop` and `Alter` of each kind (`CreateOperator`, `CreateCast`, `CreateLanguage`, `CreateForeignData`, `CreateTextSearchObject`, `CreatePublication`, `CreateSubscription`, and so on) and `SetSecurityLabel`. `CommentTarget` gains the kinds `language`, `transform`, `accessMethod`, `conversion`, `publication`, `subscription`, `operator`, `cast`, `operatorFamily`, `operatorClass`, `foreignDataWrapper`, `server`, `userMapping` and the text search kinds. `TypeChangeSupport` gains `holdsNoData`: a table that holds data and becomes one that holds none (a foreign table) is a removed and an added table in every reviewed diff, and its down migration is guarded.

  Breaking: `DatabaseDiff["changes"]`, `MigrationProcedure`, `CommentTarget`, `MigrationDiagnosticCode` and `ExternalChange` (kinds `publication`, `foreignDataWrapper`, `server`) gain the variants above, and the decoder accepts the new keys. Breaking for exhaustive consumers.

## 0.19.0

### Minor Changes

- 5311ad9: **Breaking:** `DatabaseSchema` gains the lists `eventTriggers`, `rules`, `policies` and `statistics`, with `validateDatabase` checks for a repeated name or key (`DuplicateEventTrigger`, `DuplicateRule`, `DuplicatePolicy`, `DuplicateStatistics`), `diffDatabases` changes for each, procedures (`CreateEventTrigger`, `DropEventTrigger`, `AlterEventTrigger`, `CreateRule`, `DropRule`, `ReplaceRule`, `CreatePolicy`, `DropPolicy`, `AlterPolicy`, `CreateStatistics`, `DropStatistics`, `AlterStatistics`) and the comment kinds `eventTrigger`, `rule`, `policy` and `statistics` of `CommentTarget`. `replayProbesAfter` replays a setup once through the optional `Dialect.replayAfter`, which gives the flows and failures of the combined replay.

  Breaking: `DatabaseDiff["changes"]`, `MigrationProcedure` and `CommentTarget` gain the variants above, and the decoder accepts the four keys. Breaking for exhaustive consumers.

## 0.18.0

### Minor Changes

- 44e90a9: **Breaking:** Schema directories can load in dependency order. `Dialect.schemaDependencies(document)` is an optional hook that says what a document declares and needs, and `orderSchemaDocuments(dialect, documents)` is the one sort: a stable topological sort with path order as the tie-break, so a dialect without the hook keeps path order. A cycle is `SchemaFileCycle`, which names each step (document, statement, label and the declaring document).

  Breaking: `ExtractResult.parts` is in load order, the order `orderSchemaDocuments` gives the parts taken in path order, and joined in that order they read as one document. The "sorted by path, they give the same order" promise is removed.

## 0.17.0

### Minor Changes

- 0ca29e5: **Breaking:** `DatabaseSchema` gains the lists `types`, `domains` and `collations` (`DatabaseType`, `DatabaseDomain`, `DatabaseCollation`), with the matching changes and procedures (`Create`, `Drop`, `Alter` and `Rename` of `Type`, `Domain` and `Collation`), decisions for removed types and attributes, and `ColumnDomain.checks` for domain constraints in fit checks.

  Breaking: `MigrationDecision` gains `TypeMigrationDecision` (`type`, optional `attribute`); code that tells decisions apart by `enum` or `table` must handle `type`.

  Breaking: `MigrationProcedure` gains `CreateType`, `DropType`, `AlterType`, `RenameType`, `CreateDomain`, `DropDomain`, `AlterDomain`, `RenameDomain`, `CreateCollation`, `DropCollation`, `AlterCollation` and `RenameCollation`; a dialect's `lowerMigration` must lower or refuse each by name.

  Breaking: `DatabaseDiff.changes` gains `TypeObjectChange`, `DomainChange` and `CollationChange`.

  Breaking: `DatabaseEnum` gains `options` (namespaced vendor properties such as `postgresql:owner`), and an owner change is an `EnumChanged`.

## 0.16.0

### Minor Changes

- 7cf7fc3: **Breaking:** The semantic model carries two more facts (ADR 0059).

  - Breaking: `SemanticDatabaseSchema` gains a required `dialect`, the name of the dialect whose semantics its facts describe. A resolver sets it; a hand-built schema needs it.
  - `SemanticForeignKey` gains `name`, the constraint's name when the SQL declares one.

## 0.15.0

### Minor Changes

- ae6483c: A removed table's rename candidates also list the added tables of the other schemas of its catalog, written `schema.name`; `rename` resolutions may target such a name. A decisions file of a single-schema database does not change. A multi-schema diff with a removed table and an added one in another schema now asks "Drop table …, or rename it to an added table?". The owned sequences (identity and `OWNED BY`) of a table that moves schema pair as `SequenceRenamed`, as PostgreSQL moves them with `SET SCHEMA`.

## 0.14.0

### Minor Changes

- d2315ca: Adds `replayProbe(dialect, setup, probe)`, which replays one statement list after a setup through a dialect's entry points and returns the diagnostics and data flows of the probe; the optional `{ oneDocument: true }` replays setup and probe as one document for a setup that leaves a transaction open. The syntax coverage harness uses it; the CLI does not change.
- 2eba7e4: **Breaking:** Breaking: `DataStatementUse` gains `parts`, the writes of a statement's data-modifying `WITH` parts (kind, target, overwrites). Finalize asks once for each destructive part, naming its table, and the CLI counts a statement with such a part as a data statement.

  Breaking: the flow contract of a statement (ADR 0054 Decision 2). A statement gives one or more consecutive flows; every column they read is the state before the statement, and two writing flows of one statement with the same target (an absent target counts as every table) get `Opaque` rows and values, unless they have the same `disjointGroup`, a new optional field of `DataFlow` that the dialect sets for the actions of one `MERGE`. `statementGroups` applies this rule and is what composition, classification, the checks and the cost preview read.

## 0.13.0

### Minor Changes

- 1a94b2a: Statements that parse but that replay does not apply now have diagnostic codes: `NotModelledYet` (the model does not handle the statement yet; its message ends with "not supported yet"), `OpaqueStatement` (a statement run code or rewriting the schema in a way no check can see) and `UnmatchedTransaction` (a `COMMIT`, `ROLLBACK`, `RELEASE` or `ROLLBACK TO` with no matching start, or a `BEGIN` inside a transaction). They are located at their statement like other replay diagnostics.

## 0.12.0

### Minor Changes

- ed0de47: **Breaking:** The package entry no longer exports internal diff and data-flow helpers that no other package used: `compareTable`, `composeFlows`, `constraintsEqual`, `diffComments`, `diffEnums`, `diffFunctions`, `diffSequences`, `diffTriggers`, `flowDiagnostic`, `invertedEnumRenames`, `nameSpan`, `namespaceKey`, `namespaceOf`, `sequenceRenames`, `superficiallyEqual` and `valueReads`, with the `NetFlow`, `NetTable` and `SequenceRenames` types. Every type reachable from the remaining exports is still exported.

  `ParsedScript` and `SourceTree`, which `followingScript` and `followingDiagnostics` return, are now exported, so a consumer's declaration emit can name them.

- f62cf7a: **Breaking:** Insert and update schemas now refuse values the database would refuse or silently change: text longer than a declared `VARCHAR(n)` length or a `varchar(n)` length, integers outside their range, decimals with too many digits (as numbers or strings), and non-finite numbers the column does not keep, such as `NaN` on SQLite. Select schemas read every value the column keeps. The mapper's `limits` option (default `true`) turns the write checks off. The contract is version 3 and replaces versions 1 and 2, with no path for older inputs. Effect generates `Schema.Finite` for a plain number, so `NaN` and `Infinity` are refused on reads too. Kysely output is unchanged.

## 0.11.0

### Minor Changes

- 738509c: **Breaking:** Failures come back through Effect instead of being thrown:

  - `MapperPlugin.describe` and `DynamicMapperPlugin.describe` return a `Result` of the subject description (or `undefined`). Mapper plugins return `Result.fail(…)` instead of throwing; a failure or a value that is not a `Result` is reported as `description-failed` or `invalid-description`.
  - `prepareStatementDecisions` returns an `Effect` that fails with `StatementDecisionError` instead of throwing it.

## 0.10.0

### Minor Changes

- 127884b: `DataFlow` and `StructureFlow` gain `costs`, a list of `CostItem`s, and `costPreview` words them with the rows each data statement may write.
- 9d01889: Data flows and carried statements:

  - `Dialect.toDataFlow` gives one `StatementFlow` per statement of a script. `classifyFlows`, `overlappingWrites` and `readsAfterWrite` compare them, and `structuralKey` and `sameStructuralKey`, with the type `StructuralKey`, match a column conversion or a table rebuild copy across two scripts. `tableStatements` lists the statements of a script that act on a table.
  - `Dialect.carryStatements` inserts data statements into a generated script, optionally replacing generated statements (`InPlaceCarry`); `CarriedSource` and `statementCarrier` come with it. `DatabaseMigration.carry` makes a dialect lay the script out with a place for them.
  - `retypedColumns`, with the type `StatementAt`, lists the columns a statement uses whose type changed, and the type `HarmlessWrites` lists the columns a data statement writes without destroying anything.

- 57a876c: Contracts for data statements in migrations: `Dialect.toDatabaseSchema` takes an `onDataStatement` option that reports each statement's `DataStatementUse` (read and write sets, overwritten columns, canonical print), and `dataStatementKeys`, `statementQuestions`, `prepareStatementDecisions`, `mergeStatementDecisions`, `resolveStatementDecisions` and `statementDecisionsRecord` turn them into finalize's questions and answers. `LanguageService.analyze` and `complete` take an optional `SchemaContext` of documents that run before the analyzed one.
- 3580fee: **Breaking:** Dialect type changes and migration decisions have changed contracts:

  - `TypeChangeSupport.conversionKind` is required and returns `"explicit"` or `"implicit"`. Dialect plugins that implement `typeChange`, including plugins loaded with `loadDialectModule`, must provide it.
  - `TypeChangeAnswer.classification` is optional and may be `"lossless"`. Up answers are always classified and never `lossless`; a down answer takes the inverted change's classification, which is absent when none was computed.
  - Migration decision resolutions include `{ action: "migrate" }`, for table, column and enum label removals and both type-change questions. Exhaustive consumers of the resolution union must handle it.

- bdf04a0: Migrations can answer `migrate`, which means the author carries the data:

  - `DatabaseDiff.migrations` and `DatabaseMigration.migrations` list the removed tables, columns and enum labels answered `migrate`. A `TypeChangeAnswer` with `migrate: true` answers both questions of a retyped column, with no conversion guard. Dialects lay these out as expand, fill and contract.
  - `planDownMigration` mirrors those answers: `DatabaseMigration.down.recreated` lists what the down re-creates, and the down's questions are the inverse of up's.
  - Data flows are checked on the net flow of a file's flows: `composeFlows`, `checkDataFlows`, `invertRenameDecisions`, and the types `NetFlow`, `DataChecks`, `DataChecksInput`, `EnumAnswer`, `LossAnswer` and `StatementRisk` are exported.

- 7d67169: `@uncutsql/core` exports helpers that dialects and drivers used to copy. Its main entry adds `describeChange` (one diff change as `Tag {identity}`), `statementEditor` (the `Dialect.editStatements` algorithm over a dialect's parser, name codec, retargeting and encoder) and `sortExtractOmissions` (the order `formatExtractOmissions` prints, now with the kind as a last tiebreak).

  A new `@uncutsql/core/utils` entry holds helpers that are not about schemas: `isRecord`, `stringList`, `stableJson`, `escapeRegExp`, `lowercaseAscii`, `uppercaseAscii`, `compareCodePoints` and `redactUrlTarget` / `redactUrlMessage` (password redaction for URL targets).

  Every sorted output of the dialects, drivers, CLI and generators now uses one order, Unicode code points (`compareCodePoints`), where some used UTF-16 code units: they differ only when a character past U+FFFF meets one in U+E000–U+FFFF.

  `@uncutsql/mysql-driver` now uses core's redaction, so error messages also mask the form-decoded spelling of a `?password=` value, where `+` reads as a space.

  `@uncutsql/typescript` no longer exports `compare`: use `compareCodePoints` from `@uncutsql/core/utils`.

- 7e609d0: Data flows can state value domains:

  - `domainOf` and `fitsInto`, with the types `ValueDomain`, `ColumnDomain` and `FitOutcome`, are exported.
  - `Literal` and `Convert` values gain `domain`, `DataFlow` gains `domains`, and the `text` variant of `SemanticValueDomain` gains `maxLength`.
  - The scalar and `text` variants of `SemanticValueDomain` gain a `class` label, the scalar ones also `fractionalDigits`, and `ColumnDomain.values` is a list of domains or `"anything"`.
  - `checkDataFlows` refuses (`NeverFits`) a write of a value that can never fit its column, and (`AlteredLiteral`) a literal the dialect says the column would store altered.
  - A write of only `NULL` into a `NOT NULL` column that may write no row is not refused: the cost preview says it succeeds only then.

  An overwrite needs no answer whenever its condition can only be true for NULL or the column's default, including through `OR`, `NOT` and nested `AND`.

- e055891: Authored writes are checked to fit their columns on PostgreSQL, SQLite, libSQL and D1:

  - `finalize`, `generate` and `rebase` refuse a value that can never fit its column, a SQLite literal the column would store altered, and a value the engine may alter without a trace. Write the conversion with `CAST` to accept the last one.
  - Dialects answer through a new `fitGuard` hook. No guard is written into migrations: a dialect that answers `Guard` is refused.

## 0.9.0

### Minor Changes

- d98b448: `mapProfiles` runs the mapper profiles of a semantic schema, and `generate` runs the selected generators, both shared by the CLI and the editor. `SchemaAnalysis.ast` carries a dialect's parse result to the editor, and `SchemaDeclaration.subject` gives a table or column its semantic identity. `MapperPlugin.describe` lets a mapper describe the types it gives a subject, for hovers. All three are optional, so existing dialects and mappers keep working.
- b1de51e: **Breaking:** Review conversion loss and conversion failure separately when generating a migration that changes a column type. Allow conversion loss or guard against it, and choose whether failed conversions abort the migration or use a validated fallback literal.

  **Breaking.** Pass `dialect.typeChange` as the last argument to `prepareMigrationDecisions`, `mergeMigrationDecisions` and `resolveMigrationDecisions` to get type-change questions. Omitting it skips those questions, and dialect lowering refuses retypes that need answers. `MigrationDecision` now includes `TypeChangeDecision`. Narrow it with `"kind" in decision`. Refresh older decision files that lack required type-change answers with `--merge-decisions`. Older CLIs refuse files containing type-change decisions.

  A type-change answer is carried by `--merge-decisions` only while the column's source and target types stay the same. The CLI refuses a number in a decision file or fallback prompt that JavaScript cannot represent exactly, such as `0.10000000000000001` or `9007199254740993`.

## 0.8.0

### Minor Changes

- e6cb9c6: **Breaking:** Migrations are now two files: `NNNNNN.up.sql` holds the up SQL and `NNNNNN.down.sql` holds the down SQL, without the `-- | ` prefixes. A compacted baseline is a pair too: `baseline-NNNNNN.up.sql` and `baseline-NNNNNN.down.sql`. A migration with only one of its files, or a file with no migration, is an error. The down file of a migration that cannot be rolled back holds `-- uncutsql-down unavailable: <reason>`.

  Each migration has one checksum over both of its files, so editing a down file is detected like editing an up file. The lock file is `formatVersion` 3, and the migration chain header and the database history store the pair checksum. Single-file migrations are no longer read.

  `@uncutsql/core`: `MigrationSource.down` is required: `{ sql }` for executable down SQL, or `{ reason, text }`, where `text` is the complete unavailable down file. `migrationRun` no longer takes a digest function. It exports the pair checksum, `hashMigrationPair(up, down)`.

  Drivers: `compact` returns the baseline up SQL only, and the CLI writes the baseline down file.

  `@uncutsql/cli`: `check` skips standalone `.down.sql` files. `hashMigration` is removed; use `hashMigrationPair(up, down)`, re-exported from `@uncutsql/core`.

## 0.7.0

### Minor Changes

- 589548c: `Dialect` and `MigrationExecutor` accept an optional `experimental` flag, and `MigrationExecutor` an optional `name`, required when `experimental` is set. A plugin that sets the flag is loaded by the CLI only once the project accepts it by name (`experimentalDialect` or `experimentalDriver`). Existing plugins are unaffected.

## 0.6.0

### Minor Changes

- a2a0d82: Run on Node.js 22.19 or later instead of 24.11. The SQLite, Cloudflare D1 and libSQL drivers still need Node.js 24.11 or later: the SQLite and D1 drivers check migration scripts with `node:sqlite` features that Node.js 22 does not have, and the libSQL driver builds on the SQLite one.

## 0.5.0

### Minor Changes

- d933ebf: `diffStructures` compares two schema models after a dialect's optional `Dialect.normalizeSchema`. `DiffDiagnostic` has optional `statement` and `document` indexes that dialects set to locate a failing statement.
- 6d49b58: `ExecutionOptions.onLockWait` lets a driver report that it is waiting for the migration lock. `MigrationExecutor.checkpoint`, `apply` and `rollback` take the options as a last optional parameter.
- c6ee8c6: New optional `Dialect.editStatements` skips or retargets statements of a script and keeps the rest of the text; SQLite, D1, libSQL and PostgreSQL implement it. A refused edit fails with `StatementEditError`. `DiffDiagnostic.missing` names the missing object when `table` and `column` do not.
- 24f2a7e: `Dialect.toDatabaseSchema` accepts `options.onExternalUse`, which reports what references resolved against externals when `Dialect.supportsExternals` is true (PostgreSQL). `MigrationSource` and its down SQL accept `externals`, what that SQL relies on.
- 74a41cc: `Dialect.toDatabaseSchema` accepts `options.externals`, which seeds the structure with externals declared elsewhere when `Dialect.supportsExternals` is true (PostgreSQL). `changedExternals` lists the externals that are new or changed between two sets.

## 0.4.0

### Minor Changes

- 5a4c78e: **Breaking:** The semantic `text` domain can list its allowed `values`. MySQL `enum` and DuckDB `ENUM` columns now generate string literal unions instead of `string`; set the TypeScript mapper's `types.allowedValues` to `"kind"` to keep the previous types. MySQL and MariaDB `enum` and `set` members lose their trailing spaces, as on the server.
- 59160d5: **Breaking:** Comments are part of the schema model. Tables, columns, views, indexes, constraints, sequences, functions, enums, namespaces, triggers and extensions have an optional `comment`, and views have `columnComments`. `diffComments`, the `CommentChanged` diff and the `SetComment` migration procedure cover comment changes, and validation reports `ExternalComment` for a comment on an external object. Relations and columns of the semantic schema carry `comment`.

  The language service reports a new `comment` name context. Code that switches exhaustively over `DatabaseDiff` changes, `MigrationProcedure` or `SchemaNameContext` must handle the new variants. A lock file that holds comments is rejected by a CLI older than this release, so upgrade the CLI with this package.

- e7dd32d: **Breaking:** Enums are part of the schema model. `DatabaseSchema.enums` and `DatabaseExternals.enums` hold `DatabaseEnum` values, with labels in sort order. Validation reports `DuplicateEnum`, `DuplicateExternal`, `DuplicateEnumValue`, `UndeclaredNamespace` and `ExternalInManagedNamespace` for them. `diffEnums` and the migration procedures `CreateEnum`, `DropEnum`, `RenameEnum` and `AlterEnum` cover enum changes.

  The language service reports a new `type` symbol kind. Code that switches exhaustively over `DatabaseDiff` changes, `MigrationProcedure`, `SchemaSymbolKind` or `SchemaNameContext` must handle the new variants. A lock file that holds enums is rejected by a CLI older than this release, so upgrade the CLI with this package.

- 2b1a582: **Breaking:** Extensions are part of the schema model. `DatabaseSchema.extensions` and `DatabaseExternals.extensions` hold `DatabaseExtension` values, each listed once by name. Validation reports `DuplicateExtension` for a repeated name. `diffDatabases` reports `ExtensionAdded`, `ExtensionRemoved`, `ExtensionVersionChanged` and `ExtensionSchemaChanged`, which the migration procedures `CreateExtension`, `DropExtension`, `UpdateExtension` and `MoveExtension` carry out. The language service reports a new `extension` symbol kind.

  Code that switches exhaustively over `DatabaseDiff` changes, `MigrationProcedure`, `SchemaSymbolKind` or `SchemaNameContext` must handle the new variants. A lock file that holds extensions is rejected by a CLI older than this release, so upgrade the CLI with this package.

- 9191bd6: **Breaking:** `MigrationExecutor.extract` takes optional `ExtractOptions` (`managedSchemas`) and returns an `ExtractResult` (`parts`, `omitted`, optional `notes`) instead of an array of parts. Code that implements or calls `extract` must be updated. `formatExtractOmissions` renders omissions as diagnostic lines.
- 520eed0: `MigrationExecutor.adopt` and `compact` take an optional `ReplayOptions` (`externals`, `replayDatabase`). Existing drivers need no change.
- 2b1a582: **Breaking:** Triggers can be scoped to their target. `DatabaseTrigger.scope` (`"target"`) makes a trigger's identity its target table or view and its name, read through `triggerKey`. Validation reports `UnknownTriggerTarget` when a trigger names no table or view of the model, and `ExternalTriggerTarget` when it names an external one. `diffDatabases` pairs triggers by `triggerKey`, so a trigger that follows a renamed table is not dropped and created.

  A CLI older than this release rejects a lock whose triggers carry `scope`, so upgrade the CLI with this package.

- a6c0b55: **Breaking:** Migration decisions ask about renamed enum types and values. `MigrationDecision` is now a union of table and enum decisions, and older CLIs refuse a decision file that holds an enum decision.

## 0.3.0

### Minor Changes

- 6328dbe: Language services can offer completion. The new optional `complete(source, offset)` method reports the names expected at the cursor, typed with `SchemaCompletion` and `SchemaCandidate`. Declarations gain `kind`, `text` and `qualifiedText`, and the `completionCandidates` helper builds the candidates from them. Services that do not implement `complete` behave as before.
- 1feeaaf: The database model can describe sequences, functions, external objects and index options, and checks a schema against its managed scope. Dialects that do not support one of them refuse it by name.

## 0.2.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.

## 0.2.0

### Minor Changes

- 6b7b447: **Breaking:** `SemanticValueDomain` has three new kinds for nested values: `list` (with an `element` and an optional fixed `length`), `struct` (with ordered `fields`) and `map` (with a `key` and a `value`). The new `SemanticElement` and `SemanticStructField` types describe their elements. A `switch` on `domain.kind` that must cover every kind needs cases for them; dialects without nested types never produce them.
