# @uncutsql/postgresql

## 0.17.1

### Patch Changes

- 6bc2cde: `fromDatabaseSchema`, lowering and canonical models refuse the core list `virtualTables` by name with `EncodeError`.
- Updated dependencies [6bc2cde]
  - @uncutsql/core@0.22.0

## 0.17.0

### Minor Changes

- 70e063e: **Breaking:** Every PostgreSQL 18 statement now parses. Transactions and savepoints, settings (`SET`, `RESET`, `SHOW`, `set_config`, `search_path`), prepared statements, cursors, `COPY`, `VACUUM`, `ANALYZE`, `CLUSTER`, `REINDEX`, `CHECKPOINT`, `DISCARD`, `LOAD`, notifications, `EXPLAIN` and `LOCK` are replayed with PostgreSQL's refusals, and what they change is applied to the schema and the data flows. `EXPLAIN ANALYZE` has the effect of its statement. `DO` and `CALL` are checked and then refused. Generated migrations of schemas that use none of these forms are unchanged.

  Breaking: the AST has new statements: `Rollback`, `Savepoint`, `Release`, `SetTransaction`, `SetSessionCharacteristics`, `SetConstraints`, `PrepareTransaction`, `CommitPrepared`, `RollbackPrepared`, `SetSetting`, `ResetSetting`, `ResetAllSettings`, `ShowSetting`, `ShowAllSettings`, `Execute`, `Deallocate`, `DeallocateAll`, `DeclareCursor`, `Fetch`, `CloseCursor`, `CloseAllCursors`, `CopyFrom`, `CopyTo`, `Vacuum`, `Analyze`, `Cluster`, `Reindex`, `Checkpoint`, `Discard`, `Load`, `Listen`, `Unlisten`, `Notify`, `Explain`, `Do` and `Call`. `Begin` can hold `modes` and `Commit` can hold `chain`. `LockTable` is now `{ tables, mode, nowait? }`. Handle them where you match on statement tags.

  Breaking: `InTransactionBlock` replaces `ConcurrentlyInTransaction`, and `StatementAfterCommit` replaces `DataStatementAfterCommit`, now for structural statements too. New codes: `ReadOnlyTransaction`, `UndeclaredCursor`, `DuplicateCursor`, `UndeclaredPreparedStatement` and `DuplicatePreparedStatement`.

  Breaking: transaction rules are checked in every file. A `BEGIN` inside a transaction, and a `COMMIT`, `ROLLBACK`, savepoint statement or `AND CHAIN` that matches none, are `UnmatchedTransaction`. `LOCK` outside a transaction is refused. So is what PostgreSQL does not run in a transaction block inside one, and, after a file's `COMMIT`, any statement that is not one of those the driver runs there. Write structural and data statements between `BEGIN` and `COMMIT`.

  Breaking: `EXECUTE` and `COPY` are data statements: they are checked and have data flows like the statements they stand for, and follow the same placement rules. An `EXECUTE` or `DEALLOCATE` of a name the file did not prepare, and a second `PREPARE` of a name, are refused.

  Breaking: settings change replay. `search_path` changes how unqualified names resolve and where objects are created; `session_replication_role` changes which triggers, rules and foreign keys fire; `row_security` is followed; `default_tablespace` and `default_table_access_method` apply to later objects that write no clause. After a change of `DateStyle`, `IntervalStyle`, `TimeZone`, `extra_float_digits`, `bytea_output`, `xmloption`, `lc_monetary` or `array_nulls`, a value that depends on it is not exact, so a data check can ask more or refuse. Refused: an unknown setting, an invalid value, a missing tablespace, access method or text search configuration, a setting that a session cannot change, `standard_conforming_strings = off`, `transform_null_equals = on`, and `set_config` whose setting or value replay cannot know.

  Breaking: refusals and messages change. The parse errors "… is not supported yet" for these statements are gone. `DO` no longer fails to parse: replay refuses `DO` and `CALL` with `OpaqueStatement`; write the statements directly. A relation that cannot be locked is refused with `cannot lock relation "…"`, and transaction refusals use PostgreSQL's messages.

## 0.16.0

### Minor Changes

- 2dc007d: **Breaking:** PostgreSQL roles, owners and privileges parse and are modelled: `GRANT` and `REVOKE` on every target and of role membership, `ALTER DEFAULT PRIVILEGES`, roles, databases, tablespaces, `ALTER SYSTEM`, `REASSIGN OWNED`, `DROP OWNED` and role switches (`SET ROLE`, `SET SESSION AUTHORIZATION`). `DECLARE EXTERNAL ROLE | DATABASE | TABLESPACE` declares what each environment provides. Each statement has its class and its effect in replay, and `DROP OWNED` in the data-flow model; large object statements are refused with `OpaqueStatement`. Forms PostgreSQL refuses are refused with its message. `diff` and `generate` write owners, `GRANT`, `REVOKE` and `ALTER DEFAULT PRIVILEGES`; they never create, alter or drop a role, a database or a tablespace. Generated migrations of schemas that use none of the new forms are unchanged.

  Breaking: the AST gains `GrantRole`, `RevokeRole`, `GrantPrivileges`, `RevokePrivileges`, `AlterDefaultPrivileges`, `CreateRole`, `AlterRole`, `AlterRoleRename`, `AlterRoleSetting`, `AlterGroupMembers`, `DropRole`, `CreateDatabase`, `AlterDatabase`, `AlterDatabaseRename`, `AlterDatabaseOwner`, `AlterDatabaseTablespace`, `AlterDatabaseRefreshCollationVersion`, `AlterDatabaseSetting`, `DropDatabase`, `CreateTablespace`, `AlterTablespaceRename`, `AlterTablespaceOwner`, `AlterTablespaceOptions`, `DropTablespace`, `AlterSystem`, `ReassignOwned`, `DropOwned`, `SetRole`, `SetSessionAuthorization`, `ResetRole`, `ResetSessionAuthorization`, `AlterLargeObject`, `DeclareExternalRole`, `DeclareExternalDatabase` and `DeclareExternalTablespace`. The `Grant` element of `CREATE SCHEMA` is replaced by `GrantPrivileges`, and `privileges` and the privilege target have new shapes. `MigrationOperation` gains `GrantPrivileges`, `RevokePrivileges` and `AlterDefaultPrivileges`.

  Breaking: `toDatabaseSchema` and `fromDatabaseSchema` use the core lists `privileges` and `defaultPrivileges`, the cluster state `environment` and the externals `roles`, `databases` and `tablespaces`, written `DECLARE EXTERNAL ROLE | DATABASE | TABLESPACE` (see `@uncutsql/core`).

  Breaking: role and tablespace names are checked. A role that is not predefined or declared external is `UndeclaredRole`, and a tablespace other than `pg_default` that is not declared external is `UndeclaredTablespace`, instead of being recorded as written: add `DECLARE EXTERNAL ROLE name` or `DECLARE EXTERNAL TABLESPACE name`. In schema files, a role or tablespace must be predefined or declared external; in migrations, it can also be created by an earlier statement of the migrations. `pg_global` is refused for a relation.

  Breaking: owners and privileges are part of `diff`, `generate` and the canonical model, and so of drift. `DROP ROLE` is refused while objects, privileges, default privileges, policies or user mappings depend on the role. The elements of `CREATE SCHEMA … AUTHORIZATION r` record `r` as their owner. A partition that writes no `TABLESPACE` takes its parent's.

  Breaking: statements about roles, databases, tablespaces and server settings are modelled in replay, and a schema file that holds one is refused with `UnmanagedClusterObject`: write it in a migration. Statements on large objects, and `CREATE SCHEMA AUTHORIZATION CURRENT_USER` (or `CURRENT_ROLE`, `SESSION_USER`) without a name outside a role switch, are `OpaqueStatement`.

  Breaking: the other new diagnostic codes are `DuplicateRole`, `UndeclaredDatabase`, `DuplicateDatabase`, `DuplicateTablespace`, `UndeclaredParameter` and `ExternalObjectPrivilege`.

  Breaking: messages change. `FunctionRecreated` ends "its owner and privileges are written again as the schema files declare them", the `Expected …` lists name the new statements, the command tag of an object privilege statement is `GRANT` or `REVOKE` (was `GRANT PRIVILEGES`), and a real storage parameter of `nan` is refused.

### Patch Changes

- Updated dependencies [2dc007d]
  - @uncutsql/core@0.21.0

## 0.15.0

### Minor Changes

- cee34b4: **Breaking:** PostgreSQL catalog objects parse and are modelled: operators, operator families and classes, casts, conversions, languages, transforms, access methods, text search objects, foreign data wrappers, servers, user mappings, foreign tables (with `IMPORT FOREIGN SCHEMA`), publications, subscriptions and `SECURITY LABEL`, with `COMMENT ON` for each. `DECLARE EXTERNAL PUBLICATION | FOREIGN DATA WRAPPER | SERVER` declares those objects when another tool owns them, and `ALTER PUBLICATION … ADD | DROP | SET TABLE` of an external publication manages the members that are managed tables. Each statement has its class and its effect in replay; `diff` and `generate` write the structural ones, and the data-flow model covers their effect on data statements (a read of a foreign table is opaque). Forms PostgreSQL refuses are refused with its message. Generated migrations of schemas that use none of the new forms are unchanged.

  Breaking: the AST gains the statement nodes of these objects (`CreateOperator`, `CreateOperatorFamily`, `CreateOperatorClass`, `CreateCast`, `CreateConversion`, `CreateLanguage`, `CreateTransform`, `CreateAccessMethod`, `CreateTextSearchConfiguration`, `CreateTextSearchDictionary`, `CreateTextSearchParser`, `CreateTextSearchTemplate`, `CreateForeignDataWrapper`, `CreateServer`, `CreateUserMapping`, `CreateForeignTable`, `ImportForeignSchema`, `CreatePublication`, `CreateSubscription`, `SecurityLabel`, their `Alter…` and `Drop…` nodes, and `DropTextSearch`). `USING` of an index or exclusion constraint takes any identifier, and the `Expected …` list of unsupported statements changes.

  Breaking: `toDatabaseSchema` and `fromDatabaseSchema` use the core lists `operators`, `operatorFamilies`, `casts`, `conversions`, `languages`, `transforms`, `accessMethods`, `textSearch`, `foreignData`, `publications`, `subscriptions` and `securityLabels`, and comments on these objects are the matching `CommentTarget` kinds (see `@uncutsql/core`).

  Breaking: a routine in a language that is not declared is `UndeclaredLanguage`, and a table or materialized view with a table access method that is not `heap` or declared is `UndeclaredAccessMethod`, instead of being recorded as written. A name an extension outside the catalog may provide is still accepted.

  Breaking: declared operators and casts join the typing of every query, default, `CHECK`, view and index expression. A call is typed by the operator's function, a shell operator is `UndeclaredOperator`, and a name that a declared operator makes ambiguous gives opaque values and fit questions instead of a proof. `ALTER COLUMN … TYPE` without `USING` is accepted through a declared assignment cast, and its values are opaque, so the fit check asks. A volatile declared operator or cast called in a data statement gives `sideWrites` "every table".

  Breaking: `CREATE`, `ALTER` and `DROP SUBSCRIPTION` and `SECURITY LABEL` on database objects move from the environment class to the structural class.

  Breaking: `UPDATE`, `DELETE`, `MERGE` with an `UPDATE` or `DELETE` action, and `INSERT … ON CONFLICT DO UPDATE` on a table that a publication publishes updates or deletes for, without a usable replica identity, are refused with PostgreSQL's message (55000), at the statement or the call that runs them.

  Breaking: other messages and diagnostics change. An unknown or index table access method is refused instead of recorded, `USING rtree` replays as `gist`, and a table that becomes a foreign table is a removed table for `diff` (and one that stops being foreign, an added one).

### Patch Changes

- Updated dependencies [cee34b4]
  - @uncutsql/core@0.20.0

## 0.14.0

### Minor Changes

- 5311ad9: **Breaking:** PostgreSQL schema objects parse and are modelled: views and materialized views (with `REFRESH MATERIALIZED VIEW`), schemas and sequences, functions, procedures, routines, aggregates, triggers, event triggers, rules, policies and row security, extensions, comments on every kind of object, and extended statistics. Each statement has its class and its effect in replay; `diff` and `generate` write the structural ones, and the data-flow model covers their effect on data statements. Forms PostgreSQL refuses are refused with its message. Generated migrations of schemas that use none of the new forms are unchanged, except that `generate` now changes a view in place (`CREATE OR REPLACE VIEW`, `ALTER VIEW`) instead of dropping and recreating it with its dependents, and changes a function's attributes with `ALTER FUNCTION` instead of `CREATE OR REPLACE FUNCTION`.

  Breaking: the AST gains the statement nodes of these objects and of `REFRESH MATERIALIZED VIEW` (`RefreshMaterializedView`); `AlterTable.action` is `actions`, `DropIndex.name` and `schema` are `indexes`, `DropFunction` takes `RoutineReference` items, `CreateTemporaryTable.onCommitDrop` is `onCommit`, and `RenamedIdentitySequence` and `takeRenamedSequences` are removed; `CommentArgument` is removed and `FunctionSearchPathValue` is `FunctionSettingValue`.

  Breaking: `toDatabaseSchema` and `fromDatabaseSchema` use the core lists `eventTriggers`, `rules`, `policies` and `statistics`, and comments on them are the `CommentTarget` kinds `eventTrigger`, `rule`, `policy` and `statistics` (see `@uncutsql/core`).

  Breaking: `REFRESH MATERIALIZED VIEW` is a data statement, no longer an operational one. A read of a materialized view that replay knows is unpopulated, and `CREATE TABLE … AS` or `CREATE MATERIALIZED VIEW` over one, is refused.

  Breaking: `OR REPLACE` replaces in every document. A second `CREATE OR REPLACE FUNCTION` of a signature replaces the first, so the schema-file `DuplicateFunction` rule for it is gone; so is the schema-file `DuplicateTrigger` rule for `OR REPLACE` (the message of a plain duplicate is PostgreSQL's).

  Breaking: `UnknownExtension` and `BuiltinExtension` are removed. An extension outside the catalog is accepted and recorded, and provides nothing the dialect knows; `plpgsql` is a default extension that can be dropped.

  Breaking: every PostgreSQL model now lists `plpgsql` in `extensions` (`emptyDatabaseSchema` and every replayed model), so chain-header digests change. Migration directories and `uncutsql.lock.json` files written by earlier versions no longer verify: `apply` and `verify` report that the replayed migrations differ from the lock's schema, and `finalize` reports that the header schema is not reached. `generate` against such a lock writes `CREATE EXTENSION plpgsql`, which PostgreSQL refuses. No upgrade path is provided: regenerate the migrations, as was done for `apps/demo/examples/postgresql-adoption`.

  Breaking: the refusal of an index on a materialized view (`UnsupportedMaterializedViewIndex`) is removed.

  Breaking: data flows change. A read of a table with row security is filtered by its applicable policies, as an `OpaqueCondition`. A volatile call anywhere a statement runs (views, defaults, checks, domain checks, policies, aggregate support functions and the calls the statement makes) gives `sideWrites` "every table"; a declared aggregate counts as volatile only through its support functions.

### Patch Changes

- Updated dependencies [5311ad9]
  - @uncutsql/core@0.19.0

## 0.13.0

### Minor Changes

- 44e90a9: **Breaking:** A schema directory loads in dependency order (`schemaDependencies`): a file comes after the files that declare its parent tables (`INHERITS`, `PARTITION OF`), `LIKE` sources, `OF` types, the table an `ALTER TABLE` changes, the tables of `ALTER TABLE … INHERIT` and `ATTACH PARTITION`, the indexes of `ALTER INDEX … ATTACH PARTITION`, user types and schemas. Foreign keys, functions, sequences and extensions do not order files yet.

  `extract` writes one part per table: an inheritance child and a partition have their own file, and the `late` and `only` indexes of a partitioned table, their comments and their `ALTER INDEX … ATTACH PARTITION` statements are in one part per partition tree, after every partition. The single file and stdout hold the parts in load order.

  Breaking: the `extract` layout changes. Each table, child and partition is in `6-tables/<schema>/<table>`; partitioned-table indexes are in `7-partition-indexes/<schema>/<root>`, which loads after the tables; a table no longer shares a part with its parent.

  Breaking: the categories are renamed: `7-views` is `8-views`, and `8-late-functions` is `9-late-functions`.

### Patch Changes

- Updated dependencies [44e90a9]
  - @uncutsql/core@0.18.0

## 0.12.0

### Minor Changes

- 0ca29e5: **Breaking:** Expressions, type names, types, domains and collations parse and are modelled. Every PostgreSQL 18 expression form (lexical forms, operators, special-syntax functions, SQL/JSON, XML, row and array forms) parses to a typed node, is typed from the built-in catalog and is written back canonically; every built-in column type name is read, with typed constants; `CREATE TYPE` (composite, range, shell and base types), `ALTER TYPE`, `DROP TYPE`, `CREATE DOMAIN` and `ALTER DOMAIN`, typed tables and `CREATE COLLATION` replay, and `diff` and `generate` write domains, range and composite types. Host collations (ICU and libc locales) are kept as written and not checked against the server (ADR 0057 Decision 8.3).

  - Breaking: the AST changes. The expression nodes are extended to every operator and special-syntax form (`ROW`, subscripts, field selection, `AT TIME ZONE`, `COLLATE`, SQL/JSON, XML, typed constants), the type name codec reads every type name, the `createType` codec replaces `createEnumType` and reads `CreateShellType`, `CreateCompositeType`, `CreateRangeType` and `CreateBaseType` besides `CreateEnumType`, and `Statement` gains the `ALTER TYPE`, `DROP TYPE`, domain and collation statements.
  - Breaking: the type model has new values. Column types carry PostgreSQL's `format_type` names for the new types, and the model holds `postgresql:ofType`, composite attributes, range and base type definitions and domain and collation definitions.
  - Breaking: the core lists `types`, `domains` and `collations` of `DatabaseSchema` are filled by replay, and `diff` and `generate` use them; a type, domain or collation change PostgreSQL cannot make in place is `UnsupportedTypeChange`.
  - Breaking: view and materialized view columns are typed. A view column that cannot be typed is `NotModelledYet`, with the hint to add a cast, where it was accepted untyped before.
  - Breaking: `COLLATE` resolves to a declared collation, a predefined one or a host one; a name qualified with a managed schema that is not declared is `UndeclaredCollation`, and `COLLATE` on a type that takes none is `InvalidDataType`.
  - Breaking: the built-in catalog is generated from PostgreSQL 18.7; `builtinFunctionNames` and `builtinAggregateNames` are functions returning the set, not sets, and a call or operator with no matching signature is `UndeclaredFunction` or `AmbiguousFunctionCall`.

### Patch Changes

- Updated dependencies [0ca29e5]
  - @uncutsql/core@0.17.0

## 0.11.0

### Minor Changes

- 7cf7fc3: The semantic schema says which dialect resolved it (`"sqlite"`, `"postgresql"`, `"mysql"`, `"duckdb"`, `"libsql"`; D1 resolves as SQLite), and a foreign key carries its constraint's name when the SQL declares one (`CONSTRAINT author FOREIGN KEY ...`).

### Patch Changes

- Updated dependencies [7cf7fc3]
  - @uncutsql/core@0.16.0

## 0.10.0

### Minor Changes

- 748eec6: **Breaking:** Tables parse and are modelled: table, column, constraint and index properties (persistence, access method, tablespace, storage parameters, storage and compression, owner, row security, replica identity, `CLUSTER`, statistics, dependencies); several `ALTER TABLE` actions in one statement, with `IF EXISTS`, `ONLY` and drops with `CASCADE`; trigger states and row security; `EXCLUDE` constraints and temporal keys (`WITHOUT OVERLAPS`, `PERIOD`); inheritance; partitions (`PARTITION BY`, `PARTITION OF`, `ATTACH` and `DETACH PARTITION`) and partitioned indexes; `LIKE`. Typed tables (`CREATE TABLE … OF`) and rules parse and are refused with `NotModelledYet`. `generate` writes all the modelled forms.

  - Breaking: `AlterTable.action` is replaced by `actions`, a non-empty list of `AlterTableAction` nodes in written order, replayed in PostgreSQL's pass order; `AlterTable` gains `ifExists`; `AddColumn` gains `ifNotExists`; `DropColumn`, `DropConstraint`, `DropExpression` and `DropIdentity` gain `ifExists`; `DropIndex.name` and `schema` are replaced by `indexes`, and `DropIndex` and `DropTable` gain `ifExists`. `CreateTable` gains `unlogged`, `using`, `parameters`, `withoutOids`, `onCommit`, `inherits`, `partitionBy` and `partitionOf`, and `CreateTemporaryTable.onCommitDrop` is replaced by `onCommit`; `CreateIndex` gains `only`, `parameters`, `tablespace` and `nulls`, and its `name` is optional; `ColumnDefinition` gains `storage` and `compression`; constraints gain `enforced`, `noInherit`, `notValid`, `parameters`, `tablespace` and `include`; `TableConstraint` gains `ExcludeTableConstraint` and `NotNullTableConstraint`; `TableElement` gains `TableLike` and `ColumnOptions`; `Statement` gains `AlterTableMoveAll`, `AlterIndex`, `AlterIndexRename`, `AlterIndexDependsOn`, `AlterIndexMoveAll` and `AlterIndexAttach`; `AlterTableStatementAction` gains the actions of these forms (`SetPersistence`, `SetAccessMethod`, `SetTablespace`, `SetParameters`, `ResetParameters`, `SetWithoutOids`, `OwnerTo`, `ClusterOn`, `ReplicaIdentity`, `SetRowSecurity`, `AlterTableSetTriggerState`, `ValidateConstraint`, `AlterConstraint`, `AddConstraintUsingIndex`, `Inherit`, `NoInherit`, `AttachPartition`, `DetachPartition`). `MigrationOperation` gains `AlterIndex` and `AlterTableAction` gains the property, trigger-state and partition actions. The coverage-only `rejected/out-of-scope` fixtures of these forms are gone: they parse.
  - Breaking: the model has new keys. Table options `postgresql:unlogged`, `postgresql:accessMethod`, `postgresql:tablespace`, `postgresql:parameters`, `postgresql:rowSecurity`, `postgresql:forceRowSecurity`, `postgresql:owner`, `postgresql:replicaIdentity`, `postgresql:clusterOn`, `postgresql:inherits`, `postgresql:partitionBy`, `postgresql:partitionOf` and `postgresql:attachedTo` (an index clone); index options `postgresql:nullsNotDistinct`, `postgresql:parameters`, `postgresql:tablespace`, `postgresql:statistics`, `postgresql:dependsOn` and `postgresql:attachedTo`; the index term key `opclassParameters`; column entries for storage and compression; constraint properties `notValid`, `notEnforced`, `noInherit`, `include`, `parameters`, `tablespace`, `dependsOn`, `checkTriggers`, `actionTriggers`, `recheckTrigger` and `inherited`; the trigger definition key `enabled`. `ForeignKeyReference` gains `onDeleteColumns`, `period`, `constraint`, `actionTriggers` and `checkTriggers`. A property equal to PostgreSQL's default is absent, so a model of a schema that uses none of them is unchanged.
  - Breaking: `ONLY` and `TRUNCATE` semantics. A table that has children, or a partitioned table, written or read without `ONLY` reads and writes its descendants or partitions: a data statement on a partitioned table has flows for its leaf partitions and none for itself, its row triggers no longer fire on it, `TRUNCATE ONLY` of a partitioned table is refused, and `ALTER TABLE` on a partitioned table recurses to its partitions. ADR 0054 Decisions 3.2 and 5.4 are amended.
  - Breaking: `UnsupportedTableOption` is raised only for a change PostgreSQL cannot make in place (an unknown option key or value shape), with the key in its message, for example "Table t has option k, which a PostgreSQL table does not have; remove the option or use a table property"; `CreateTable` options and `TableOptionsChanged` of known keys lower to `ALTER TABLE` actions instead of being refused. `generate` no longer refuses a model with a partition.
  - Breaking: other refusals changed: `NO INHERIT` on a partition is refused with `cannot change inheritance of a partition`; `ADD COLUMN` on a partition is refused; `DROP TRIGGER` and `DROP CONSTRAINT` of a clone are refused; a `Rewrite` or `Scan` cost is no longer given for a partitioned table. New diagnostic code `UnreproducibleTriggerState`; `CreateTable … ON COMMIT` is a replay refusal, not a parse error. The `(NOT VALID is not supported)` and `(NO INHERIT is not supported)` messages are gone.

### Patch Changes

- 216b3bb: `generate` writes a NOT NULL added to an existing or new column with `NOT VALID` or `NO INHERIT` as `ADD CONSTRAINT … NOT NULL`, no longer as `SET NOT NULL` or inside the column definition.
- Updated dependencies [ae6483c]
  - @uncutsql/core@0.15.0

## 0.9.0

### Minor Changes

- 2eba7e4: **Breaking:** Queries and data statements parse and are modelled: `SELECT`, `VALUES`, `TABLE` and set operations; `INSERT`, `UPDATE`, `DELETE`, `MERGE` and `TRUNCATE` with `WITH` and `RETURNING`; writes to views that PostgreSQL treats as automatically updatable; `CREATE TABLE … AS` and `SELECT … INTO`, whose untyped columns ask for a cast. `UPDATE` and `DELETE … WHERE CURRENT OF` and `CREATE TABLE … AS EXECUTE` parse and are refused as not supported yet.

  Data-modifying `WITH` (`INSERT`, `UPDATE`, `DELETE`, `MERGE` in a CTE) is modelled: each CTE gives its own data flows on the statement's snapshot, and its `RETURNING` carries the written values. PostgreSQL's placement refusals (views, nested `WITH`, a CTE read without `RETURNING`, recursion) are parse errors with its messages.

  - Breaking: `Statement` gains `QueryStatement`, `Merge` and `CreateTableAs`; `QueryBody` gains `TableBody` and `ValuesBody`; `FromItem` is now `FromList | TableExpression`; `Query.limit` and `Query.offset` are expressions, not integer texts; `Query` gains `withTies` and `locking`; `OrderTerm` gains `using`; `AllColumns` gains `schema`; `SelectCore` gains `distinctOn`, `groupByDistinct` and `windows`, and `groupBy` holds `GroupingElement`s; `Expression` gains `MergeActionCall`; `TableReference` gains `only`, `columnAliases` and `sample`; `Join` gains `alias`, `columnAliases`, `natural` and `usingAlias`; the grammar gains `merge` and the `STATEMENT_MERGE` member. A `table.*` that names no `FROM` item is refused.
  - Breaking: `model/column-uses.ts` no longer exports `fromItemEntries`, `ColumnsOf`, `Entry`, `UnresolvedName`, `relationOfKey` or `systemColumns` (internal; they are in `scopes.ts`).
  - Breaking: a query in a schema file is no longer refused.
  - Breaking: writes to views are refused with `IncompatibleChange` (`WrongObjectKind` for `TRUNCATE` of a view) instead of `UnsupportedStatement`, and writes to automatically updatable views are accepted.
  - Breaking: `TRUNCATE` of several tables gives one data flow per table, each with its target.
  - Breaking: `set_config('search_path', …)`, or `set_config` with a non-literal setting name, in a data statement is refused with `NotModelledYet`.
  - Breaking: a data statement or query that calls a declared function with no volatility or `VOLATILE` now writes every table in the data-flow model and asks at finalize.

### Patch Changes

- Updated dependencies [d2315ca]
- Updated dependencies [2eba7e4]
  - @uncutsql/core@0.14.0

## 0.8.1

### Patch Changes

- c526f6d: Parsing is faster: a 200-table SQLite schema parses in half the time, and PostgreSQL schemas in about 20–35% less. Errors and their messages are unchanged.

  `@uncutsql/codec` adds what made it faster, for grammars built on it:

  - `Codec.refuse`, the error a codec's decode certainly fails with at a position, found without decoding. `alternatives`, `optional`, `repeat` and `attempt` skip a member that refuses and still report its error. `guarded(refuse, codec)` builds a token from one check.
  - `lexemeOf`, `keywordToken` and `exactToken`, the token leaves of a dialect, and `TriviaStep` with `fromTriviaStep` to write trivia once.
  - `firstContinuation` and `continuationScans`, for an expression engine that reuses its last operator scan at the same position.

- 45a120c: Expressions parse faster: about 20% on SQLite schemas and up to 18% on PostgreSQL ones. Errors and their messages are unchanged.

  `@uncutsql/codec` lets expression forms refuse like other codecs: an `ExpressionMember` may carry `refuse`, and `firstPrimary` tries primary forms in order, skipping those that refuse while still reporting their errors. `refusalOf(codec)` passes a codec's refusal to a form that starts with it, and `scanned(scan, encode)` builds a token from one synchronous scan.

- 05922b4: The language service shows statement-outcome diagnostics at their statement.
- Updated dependencies [c526f6d]
- Updated dependencies [45a120c]
- Updated dependencies [1a94b2a]
  - @uncutsql/codec@0.4.0
  - @uncutsql/core@0.13.0

## 0.8.0

### Minor Changes

- f62cf7a: **Breaking:** Insert and update schemas now refuse values the database would refuse or silently change: text longer than a declared `VARCHAR(n)` length or a `varchar(n)` length, integers outside their range, decimals with too many digits (as numbers or strings), and non-finite numbers the column does not keep, such as `NaN` on SQLite. Select schemas read every value the column keeps. The mapper's `limits` option (default `true`) turns the write checks off. The contract is version 3 and replaces versions 1 and 2, with no path for older inputs. Effect generates `Schema.Finite` for a plain number, so `NaN` and `Infinity` are refused on reads too. Kysely output is unchanged.

### Patch Changes

- 080dd04: `ReplayOptions`, the options type of `toDatabaseSchema`, is exported, so a consumer's declaration emit can name it.
- Updated dependencies [ed0de47]
- Updated dependencies [f62cf7a]
  - @uncutsql/core@0.12.0

## 0.7.1

### Patch Changes

- 738509c: A type-change fallback literal containing NUL is refused with a reason ("A fallback literal cannot contain NUL"), since PostgreSQL strings cannot hold it. It used to crash migration generation.
- Updated dependencies [738509c]
  - @uncutsql/core@0.11.0

## 0.7.0

### Minor Changes

- e055891: Authored writes are checked to fit their columns on PostgreSQL, SQLite, libSQL and D1:

  - `finalize`, `generate` and `rebase` refuse a value that can never fit its column, a SQLite literal the column would store altered, and a value the engine may alter without a trace. Write the conversion with `CAST` to accept the last one.
  - Dialects answer through a new `fitGuard` hook. No guard is written into migrations: a dialect that answers `Guard` is refused.

- 9d01889: `toDataFlow` lowers each statement to a data flow, and `carryStatements` puts your data statements into a regenerated migration, which is then split into expand and contract around them. The `LOCK TABLE` that `generate` writes before a guard is recognized as plumbing, not as a statement of yours.
- 384f34a: `toDataFlow` states the cost of each statement: table rewrites, validation scans, index builds, table locks and the triggers that fire.
- 57a876c: **Breaking:** - Migrations accept `UPDATE`, `DELETE`, `TRUNCATE`, `INSERT … VALUES | DEFAULT VALUES` and `ON CONFLICT`, check their names and report their read and write sets. The parsed `Statement` type has the new members, and `Insert.query` is optional.
  - In a script with `BEGIN … COMMIT`, `CONCURRENTLY` inside the transaction, a data statement after `COMMIT` and the use of an enum label added in the same transaction are errors.
  - A migration can replace a function with `CREATE OR REPLACE FUNCTION`, so `verify` accepts the in-place function changes that `generate` writes.
  - An empty migration plan encodes to `BEGIN;` and `COMMIT;`.
  - The language service can analyze and complete a script that follows other scripts.
- 79b60fa: A PostgreSQL migration that answers `migrate` is laid out as expand, fill and contract, and so is its down:

  - A removed table or column, a retyped column and a removed enum label answered `migrate` are split into expand, fill and contract. A removed label rebuilds its enum type; PostgreSQL still refuses a removed label answered otherwise.
  - The old object is renamed to `__uncutsql_old_<name>` when the new schema reuses its name. `generate` refuses a temporary name that already exists, or one longer than 63 bytes.
  - A retyped column keeps its declared position. When it is not the last column, up and down re-create the table's tail, which rewrites the table under an exclusive lock held until the migration commits. A table that reaches 1400 column numbers gets a `ColumnNumberLimit` warning.
  - The driver accepts the temporary `__uncutsql_old_` names.

- 1a9432b: - Migrations accept `ALTER SEQUENCE … RENAME TO` on an identity column's sequence, which the migration must drop (with the column or the identity) before it ends.
  - Migrations accept `SELECT setval('sequence', last_value, is_called) FROM sequence`, which copies a sequence position. It is the only accepted top-level `SELECT`, and `apply` and `down` run it inside the transaction.
- 11f14fe: PostgreSQL migrations accept `INSERT … OVERRIDING { SYSTEM | USER } VALUE` before a query or `VALUES`.
- 73b3e4a: - `character varying(n)` and `character(n)` columns have `maxLength` in their semantic type.
  - `toDataFlow` models casts, `CASE`, assignment casts and common text functions, and states value domains, so a data statement writing a value that can never fit its column, such as an over-long string, is refused.
  - Value domains tell apart `time`, `timestamp` and `interval` precisions, types with and without time zone, `json` and `jsonb`, and `uuid`.
  - A float written as text, and a float literal with more digits than `extra_float_digits = 0` prints, are no longer taken to be kept as written.
  - A bare `character` is `character(1)`, so an explicit cast to it, which truncates silently, is no longer taken to keep the value; neither is `json` into `jsonb`, which drops duplicate keys.

### Patch Changes

- 98692a5: Replay refuses a `CREATE INDEX` that names a column its table does not have (`UndeclaredColumn`), as the database does. It was accepted before, so `generate` and `check` now report such schema sources, and `rebase` asks about such a statement.

  In libSQL, a vector index on a missing column is now `UndeclaredColumn` instead of `VectorIndexColumn`.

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
- b1de51e: **Breaking:** Replace type conversion warnings with reviewed loss and failure decisions. Generated migrations can guard against rounding and other conversion losses, and use validated fallback literals for failed conversions where PostgreSQL allows them.

  The `TypeConversion` warning is no longer emitted for non-enum casts. Lowering reports `UnresolvedTypeChange` for a type change without its loss or failure answers: pass `dialect.typeChange` to `resolveMigrationDecisions`.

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
- 24f2a7e: `Dialect.toDatabaseSchema` accepts `options.onExternalUse`, which reports what references resolved against externals when `Dialect.supportsExternals` is true (PostgreSQL). `MigrationSource` and its down SQL accept `externals`, what that SQL relies on.
- 043ff3e: The language service reports statements that cannot apply in order at their position, and completion, go to definition and rename follow `ALTER TABLE`, `ALTER TYPE` and `DROP` inside a file.
- c6ee8c6: **Breaking:** Schema files accept the statements `uncutsql generate` writes, applied in order: `DROP` of tables, indexes, views, materialized views, triggers, types, sequences, functions, schemas and extensions; more `ALTER TABLE`, `ALTER TYPE`, `ALTER SEQUENCE` and `ALTER EXTENSION` actions; `COMMENT ON … IS NULL`; `BEGIN`, `COMMIT`, `LOCK TABLE`, `INSERT INTO … SELECT` and temporary tables. See the README for the forms and their limits.

  Breaking: `ALTER TABLE … SET DEFAULT` replaces an existing default and a second `COMMENT ON` replaces the first, instead of failing (`DuplicateDefault` and `DuplicateComment` are gone). Some error codes and messages changed. The `Statement` union and the grammar's member types gain members, and `AlterType` and `AlterSequence` are now unions.

- 74a41cc: `Dialect.toDatabaseSchema` accepts `options.externals`, which seeds the structure with externals declared elsewhere when `Dialect.supportsExternals` is true (PostgreSQL). `changedExternals` lists the externals that are new or changed between two sets.

### Patch Changes

- Updated dependencies [d933ebf]
- Updated dependencies [6d49b58]
- Updated dependencies [c6ee8c6]
- Updated dependencies [24f2a7e]
- Updated dependencies [74a41cc]
  - @uncutsql/core@0.5.0

## 0.3.0

### Minor Changes

- 59160d5: **Breaking:** `COMMENT ON` is supported for schemas, tables, columns, views, materialized views, sequences, indexes, constraints, triggers, enum types, functions and extensions. Migrations write the comments of created and recreated objects, and a changed or removed comment on an object that stays is one `COMMENT ON` statement. Table and column comments reach code generation. The language service follows `COMMENT ON` target names.

  The migration script format now includes `COMMENT ON`: a driver older than this release refuses such a script, so upgrade `@uncutsql/postgresql-driver` together with this package.

- 974a3ff: **Breaking:** Schema files accept `CREATE [UNIQUE] INDEX CONCURRENTLY`, and migrations create and drop such indexes with `CONCURRENTLY` after their transaction.

  The script format gains statements after `COMMIT`, which older drivers refuse: upgrade `@uncutsql/postgresql-driver` together, to a release that applies them.

- e7dd32d: **Breaking:** PostgreSQL enum types are supported. `CREATE TYPE … AS ENUM` and user type names work on columns, arrays, defaults and casts; `ALTER TYPE … ADD VALUE` adds labels to the enum declared earlier; `DECLARE EXTERNAL TYPE … AS ENUM` declares an enum that UncutSQL does not manage. A label that is not in the enum is an `UnknownEnumValue` diagnostic, and `enum_ops` is accepted on enum columns. Enum migrations create, drop and rename enums, rename labels, add labels with a position, and retype columns to, from and between enums with `USING`. Removing or reordering labels is refused (`UnsupportedEnumValueRemoval`, `UnsupportedEnumValueOrder`). A label added in a migration can only be used in a later one (`NewEnumValueUsed`).

  Enum columns now resolve to their labels, so code generation emits a literal union for them. The migration script format now includes `CREATE TYPE`, `ALTER TYPE` and `DROP TYPE`: a driver older than this release refuses such a script, so upgrade `@uncutsql/postgresql-driver` together with this package.

- 2b1a582: **Breaking:** PostgreSQL extensions are supported. `CREATE EXTENSION [IF NOT EXISTS] name [SCHEMA s] [VERSION v]` declares a managed extension, and `DECLARE EXTERNAL EXTENSION` declares one that another tool installs. A declared extension makes its types, functions, index access methods and operator classes usable. The catalog covers the initial extensions only, and another name is `UnknownExtension`. Migrations create, update and drop managed extensions and never touch external ones. Diagnostics: `UnknownExtension`, `UndeclaredType`, `UndeclaredIndexMethod` and `UndeclaredOperatorClass`.

  Breaking: an index whose default operator class comes from an extension now needs that extension declared, otherwise it reports `UndeclaredOperatorClass`. The script format now includes `CREATE EXTENSION`, `ALTER EXTENSION` and `DROP EXTENSION`, so upgrade `@uncutsql/postgresql-driver` together.

- 019feb2: **Breaking:** Add `restoreDefinitions`, which parses PostgreSQL's deparsed definitions into a canonical database model, and `schemaParts`, which writes a model as schema files. Expressions accept `~~`, `~~*`, `!~~` and `!~~*`, the operator spellings of `LIKE` and `ILIKE`.
- 2b1a582: **Breaking:** PostgreSQL triggers are supported. `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER` on declared tables and views is parsed, checked, formatted and migrated, and `EXECUTE FUNCTION` calls a declared or external trigger function. Limits: there are no trigger renames, and `DROP TRIGGER`, `ALTER TRIGGER`, `ENABLE TRIGGER` and `DISABLE TRIGGER` are rejected. A changed trigger is dropped early in the migration and recreated late, never altered in place. The language service outlines triggers and supports navigation and rename through them.

  Breaking: the script format includes `CREATE TRIGGER` and `DROP TRIGGER`, so upgrade `@uncutsql/postgresql-driver` together.

### Patch Changes

- Updated dependencies [5a4c78e]
- Updated dependencies [59160d5]
- Updated dependencies [e7dd32d]
- Updated dependencies [2b1a582]
- Updated dependencies [9191bd6]
- Updated dependencies [520eed0]
- Updated dependencies [2b1a582]
- Updated dependencies [a6c0b55]
  - @uncutsql/core@0.4.0

## 0.2.0

### Minor Changes

- 1feeaaf: **Breaking:** Accept much more real-world PostgreSQL in schema files:

  - `CREATE SEQUENCE`, `nextval(…)` defaults, `smallserial`/`serial`/`bigserial` columns, and `ALTER SEQUENCE … OWNED BY`, with migrations that switch between `serial` and identity columns.
  - `CREATE FUNCTION` with dollar-quoted bodies (bodies are kept as opaque text). Function calls in defaults, `CHECK` constraints, generated columns, indexes and views resolve against built-in functions and your declarations.
  - `DECLARE EXTERNAL TABLE` and `DECLARE EXTERNAL FUNCTION`, for objects another tool owns (for example Supabase's `auth.users`): foreign keys, views and calls can reference them, and migrations never create, alter or drop them.
  - Out-of-line `ALTER TABLE … ADD [CONSTRAINT …]` and `ALTER TABLE … ALTER COLUMN … SET DEFAULT`, as `pg_dump` writes them.
  - `CREATE MATERIALIZED VIEW`, index access methods (`USING gin`, …), operator classes and `INCLUDE (…)` columns.
  - In expressions and views: `ANY`/`SOME`/`ALL` comparisons, JSON (`->`, `->>`, `@>`, `<@`) and regex operators, subqueries, non-recursive `WITH`, and parenthesized joins.
  - Editor: functions appear in Outline, foreign keys to external tables navigate to their declarations, and rename also edits the names used in `ALTER TABLE`.

  Breaking:

  - A foreign key or view target that is neither declared nor external is now an `UndeclaredTable` or `UndeclaredColumn` diagnostic. Declare the object, or declare it with `DECLARE EXTERNAL` when another tool owns it.
  - A call to an unknown function, a `nextval` on an undeclared sequence, and `currval`, `setval` or `lastval` in schema expressions are now diagnostics.
  - Migration scripts can contain `CREATE [OR REPLACE] FUNCTION` and `DROP FUNCTION`: upgrade `@uncutsql/postgresql-driver` together with this package.

- 6328dbe: Completion of table and column names in the editor at `REFERENCES`, key lists, `CREATE INDEX` and `ALTER TABLE`. Tables outside `public`, external ones included, are inserted schema-qualified (`app.orders`), and typing a schema name (`app.`) suggests only that schema's tables.

### Patch Changes

- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
  - @uncutsql/core@0.3.0

## 0.1.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/core@0.2.1
  - @uncutsql/codec@0.1.1

## 0.1.0

### Minor Changes

- 6b7b447: First release of PostgreSQL 18 support: `@uncutsql/postgresql` reads and formats PostgreSQL schemas, writes migrations, resolves schemas for code generation and provides editor support; `@uncutsql/postgresql-driver` applies and rolls back migrations on a PostgreSQL 18 server.

### Patch Changes

- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
