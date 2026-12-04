# ADR 0010 — MySQL migration lowering, implicit commits and the driver package

**Accepted (DIA-10-12, 2026-11-30).** This ADR records the design decisions that MySQL migrations need before implementation starts: lowering, statement ordering, implicit DDL commits, drop guards, down migrations, the exported `dialect` record, the `@uncutsql/mysql-driver` package, native tests, package boundaries and implementation slices. The [multi-dialect roadmap](../roadmaps/dialects.md#dia-10--mysql) tracks implementation status. The decisions are based on the source at `32a3fbc`, on ADRs [0004](0004-postgresql-migrations-and-driver.md), [0007](0007-engine-version-capability-contracts.md), [0008](0008-shared-components-and-conformance-suite.md) and [0009](0009-mysql-schema-subset.md), and on native probes. Paths are relative to the repository root. MySQL pages are cited by their file name under the [MySQL 8.4 Reference Manual](https://dev.mysql.com/doc/refman/8.4/en/), as in ADR 0009.

**Revised (DIA-10-14-a, 2026-11-30).** DIA-10-14's native probes contradicted the supporting-index rule of the first version. InnoDB drops a foreign key's generated key when any key of the statement covers it, including a later key. It names the surviving keys in source order, together with unnamed `UNIQUE` keys, and it refuses a declared name that an earlier index holds instead of suffixing it. Fact 5 now records the probed rule. "Supporting foreign-key indexes are explicit", Decision 8 and slice 1 copy that rule, and ADR 0009 Decision 4 is revised with it. Two consequences for `toDatabaseSchema`: derived `UNIQUE` names account for foreign-key keys, and it reports `DuplicateIndex` and `ReservedIndexName` for foreign-key key names and the new `FormDependentIndexName`.

## Context

- **The contract.** `Dialect` (`libs/core/src/dialect.ts:9-45`) gives the dialect `lowerMigration(migration, before, after)` (`:23-27`) and `encodeMigration(plan)` (`:21`). `emptyDatabaseSchema` is optional (`:19-20`). `supportsDropGuards` promises a check that "runs in the migration's transaction, before any drop" and "aborts the whole migration" (`:34-40`). `planDownMigration` swaps procedures and guards every added table and column (`libs/core/src/migration.ts:76-140`, guards at `:85` and `:119`). `TableAlteration` lists column, order, constraint, option and index changes (`libs/core/src/diff.ts:32-64`). Core diffs an absent `namespaces` as empty (`diff.ts:326-329`).
- **The executor.** `MigrationExecutor` has `apply`, `checkpoint`, optional `rollback`, `adopt`, `compact` and `extract`, and `dialect` (`libs/core/src/executor.ts:25-57`). `ExecutionResult` is `{ appliedIds, lastAppliedId, rolledBackId? }` (`:18-22`). `migrationRun`, `continuesRun` and `nextMigration` validate a run by IDs, checksums and the history tip (`:72-142`). ADR 0007 Decision 1 left the "Transactional DDL" row to DIA-10: MySQL is the first engine where a migration can be partly applied, and DIA-10 decides whether `ExecutionResult` needs an extension.
- **How failures reach the user.** The CLI passes the driver's `apply` or `rollback` through unchanged (`libs/cli/src/apply.ts:145-174`) and prints `Applied …` from `appliedIds` on success (`libs/cli/src/commands/database.ts:55-58`). On failure it prints `error.message` and nothing else (`libs/cli/src/index.ts:17`). `migrationConformance` reads only `appliedIds` and `lastAppliedId` (`libs/conformance/src/migration.ts:139-167`).
- **The PostgreSQL precedent.** The PostgreSQL driver wraps each file in one transaction under `pg_advisory_xact_lock` (`libs/postgresql-driver/src/index.ts:238-321`). It executes body statements one at a time (`:111-133`), verifies the applied and desired stages (`:270-311`), and appends the committed IDs to the error message (`:336`). Its history row stores the canonical model and the catalog fingerprint (`libs/postgresql-driver/src/history.ts:23-32`). Its lowering writes every constraint name explicitly (ADR 0004 Decision 1) and diagnoses what `ALTER` cannot express (`libs/postgresql/src/migration/plan.ts:88-120`).
- **The MySQL model being lowered** (ADR 0009, implemented by DIA-10-2 to DIA-10-11).
  - Databases are `schema` identities and namespaces `{ name }`. Unqualified objects live in the unnamed connection's database (`libs/mysql/src/model/identity.ts:5-30`).
  - Charsets and collations are the `mysql:charset` and `mysql:collation` options of databases and tables (`identity.ts:12-13`, `libs/mysql/src/model/tables.ts:247-270`) and the `charset`/`collation` fields of string `dataType`s.
  - Column constraints are `Generated`, `NotNull`, `Default`, `OnUpdate`, `AutoIncrement` and `Check`, in that order (`libs/mysql/src/model/constraints.ts:39`). Table constraints are `PrimaryKey`, `ForeignKey` (with optional `name` and `index`) and `Check` (`:91-119`). An undeclared constraint name is absent (`:35-36`).
  - Every other key is a `DatabaseIndex`. An unnamed `UNIQUE` already carries its server-derived name (`libs/mysql/src/model/indexes.ts:27-44`).
  - The implicit foreign-key index is not modeled (ADR 0009 Decision 4).
  - The per-object conversions `namespaceStatement`, `columnSyntax`, `tableSyntax`, `indexSyntax` and `viewSyntax` refuse values the subset cannot write (`libs/mysql/src/model/namespaces.ts:19-49`, `tables.ts:272-310`, `constraints.ts:339-362`, `libs/mysql/src/model/views.ts:54`). `viewsInDependencyOrder` and `queryRelations` give the view graph (`views.ts:32,110`).
- **Lexical layer and harness.** `skipMysqlTrivia` stops before `/*!` and `/*+` (`libs/mysql/src/lexer/trivia.ts:8-9,33`). `@uncutsql/mysql/native-testing` exports the harness (`libs/mysql/package.json:16`): one server per process, a fresh database per check, and cleanup of every database a check created (`libs/mysql/tests/native/server.ts:308-351`). Its client options force `-IGNORE_SPACE` (`:101-105`). `tests/conformance.test.ts` still uses a test-local `dialect` record whose lowering fails (`libs/mysql/tests/conformance.test.ts:517-528`).
- **Boundaries.** `scripts/check-codegen-boundaries.ts:8-21` lists each package's project dependencies. Dialect `src/` and conformance may not import `mysql2` (`:101-111`). `libs/cli/src/official-plugins.json` lists SQLite and PostgreSQL.

### Facts this ADR relies on

**Probed** on 2026-11-30 against the pinned server through the `libs/mysql` harness, with scratch tests that were not committed. The server was MySQL 8.4.13 on macOS arm64, with `lower_case_table_names = 2`, the default `sql_mode` and `lock_wait_timeout = 31536000`.

1. **Implicit commit.** A DDL statement commits the open transaction, even when the DDL itself fails: an `INSERT` inside `START TRANSACTION`, then a failing `CREATE TABLE`, then `ROLLBACK` left the row committed. `CREATE TEMPORARY TABLE` does not commit.
2. **Atomic statements.** A failing statement has no effect:
   - `ALTER TABLE d ADD COLUMN c INT, ADD UNIQUE KEY uv (v)` on duplicate data left no column `c`;
   - `DROP TABLE da, nosuch` left `da`;
   - `RENAME TABLE ra TO ra2, nosuch TO x` left `ra`.
3. **`GET_LOCK` survives DDL.** A lock taken with `GET_LOCK` stays held across DDL and `COMMIT`.
4. **Derived constraint names.**
   - Unnamed `CHECK` constraints of a `CREATE TABLE` are `<table>_chk_<n>`, numbered 1, 2, … in source order. Column-level and table-level checks share the sequence, and named checks take no number.
   - An unnamed `CHECK` added later by `ALTER TABLE` takes the highest existing number plus one: `ck_chk_5` after `ck_chk_1` was dropped from 1–4.
   - Unnamed foreign keys are `<table>_ibfk_<n>` by the same rule.
   - A derived name longer than 64 characters fails with `ER_TOO_LONG_IDENT`.
   - `CHECK` names collide database-wide (`ER_CHECK_CONSTRAINT_DUP_NAME`).
5. **Foreign-key indexes.** The first four items were probed again by DIA-10-14-a on 2026-11-30, with 80 `CREATE TABLE` and `CREATE INDEX` cases on the same server. In these items, a key part is **usable** when it is a plain column with no length and without `DESC`, and a key **covers** a column list when its first parts are usable and equal to that list in order, compared case-insensitively.
   - **Survival.** In `CREATE TABLE`, each foreign key adds a generated key on its columns. The server drops a generated key that another key of the statement covers, wherever it appears: the primary key, a `UNIQUE` or plain key, a generated key with more columns, or a later generated key with the same columns. Examples:
     - `CONSTRAINT fa FOREIGN KEY ia (a)` then `FOREIGN KEY ib (a)` gives only `ib (a)`. In the reverse order it gives `fa (a)`, and three unnamed foreign keys on `(a)` give one key `a`.
     - `FOREIGN KEY (d)` and `FOREIGN KEY (d, e)` give one key `d (d, e)`, in either order.
     - `FOREIGN KEY (a)` followed by `UNIQUE KEY u (a, b)` gives only `u`. `PRIMARY KEY (a, b)` covers it too, and so do `KEY x (a, b DESC)` and `KEY x (a, t(4))`.
     - `KEY x (a DESC)`, `KEY x (t(4))` (for `FOREIGN KEY (t)`), `KEY x (b, a)` and `KEY x ((a + 1))` do not cover, so the generated key `a (a)` stays.
   - **Naming.** The server names the keys after the drops, in source order: table keys, column `UNIQUE` attributes at their column, and the surviving generated keys. A dropped key takes no name.
     - A generated key takes its constraint name, else its `index_name`, else the first column as the column definition spells it (`Aa` for `FOREIGN KEY (aA)` on column `Aa`).
     - An unnamed key appends `_2`, `_3`, … while an earlier key holds the name, as an unnamed `UNIQUE` does. Later keys are ignored.
     - `FOREIGN KEY (a, b)`, `UNIQUE (a)` gives `a (a, b)` and `a_2 (a)`. In the reverse order, or with a column `UNIQUE` on `a`, it gives `a (a)` and `a_2 (a, b)`.
     - A survivor is named at its own position: `FOREIGN KEY (d)`, `UNIQUE (d DESC)`, `FOREIGN KEY (d, e)` gives `d (d DESC)` and `d_2 (d, e)`.
     - `FOREIGN KEY (d)`, `KEY d (b)`, `FOREIGN KEY (d, e)` gives `d (b)` and `d_2 (d, e)`.
   - **Collisions.** The server refuses a declared name that an earlier key holds, whether that name was declared or derived. Declared names here are index names, and the constraint name or `index_name` of a surviving generated key. The comparison is case-insensitive, and the error is `ER_DUP_KEYNAME`. Refused examples:
     - `KEY a (b)` with `CONSTRAINT a FOREIGN KEY (a)` or with `FOREIGN KEY a (a)`, in either order;
     - `UNIQUE (b), CONSTRAINT b FOREIGN KEY (a)`;
     - `FOREIGN KEY (a), KEY a (b)`, and `FOREIGN KEY (a, b), UNIQUE (a), KEY a_2 (c)`;
     - `FOREIGN KEY ix (a), FOREIGN KEY ix (b)`.

     `primary`, as a surviving key's constraint name or `index_name`, fails with `ER_WRONG_NAME_FOR_INDEX`. Accepted examples:
     - `CONSTRAINT b FOREIGN KEY (a), UNIQUE (b)` gives `b (a)` and `b_2 (b)`.
     - A dropped key's names never collide. `KEY x (b), KEY y (a), CONSTRAINT x FOREIGN KEY (a)` succeeds, and so do `FOREIGN KEY fx (a)` twice and `primary` as the name of a covered foreign key.

   - **`CREATE INDEX` after the table.** The statement first drops every generated key that the new index covers. Then it checks the new name against the remaining keys:
     - `FOREIGN KEY (a)` followed by `CREATE INDEX a ON c (a, b)` succeeds and leaves only `a (a, b)`;
     - `CREATE INDEX a ON c (b)` fails with `ER_DUP_KEYNAME`, and so does `CREATE INDEX a ON c (a)` after `FOREIGN KEY (a, b)`.

     The names of existing keys do not change: `FOREIGN KEY (a, b), UNIQUE (a)` followed by `CREATE INDEX x ON c (a, b, c)` leaves `a_2 (a)` and `x`.

   - **Form dependence.** During `CREATE TABLE`, a generated key that a later `CREATE INDEX` drops still holds its name. `FOREIGN KEY (a, b), FOREIGN KEY (a, c)` followed by `CREATE INDEX x ON c (a, b, d)` gives `a_2 (a, c)`. The same table with `KEY x (a, b, d)` declared inside gives `a (a, c)`. The two schemas have equal models.
   - An implicit index is silently dropped when a usable index is added later.
   - Dropping a foreign key keeps its index.
   - `DROP INDEX` of an index a foreign key needs fails. Dropping it and adding a replacement in one `ALTER TABLE` succeeds.
   - `DROP FOREIGN KEY x, DROP INDEX x` and `DROP FOREIGN KEY a, ADD CONSTRAINT b FOREIGN KEY …` each succeed as one statement.
6. **Renames.**
   - `RENAME TABLE` and `ALTER TABLE … RENAME TO` rename every constraint whose name starts with `<old>_chk_` or `<old>_ibfk_`, declared or derived (`ch_chk_abc` → `cr_chk_abc`). Index names are unchanged.
   - Renaming a column that a `CHECK` or a generated column reads fails alone. It succeeds in one `ALTER TABLE` that also drops and re-adds the check, or that `MODIFY`s the generated column.
   - Renaming either column of a foreign key updates the constraint.
   - Retyping a foreign-key column fails (`ER_FK_INCOMPATIBLE_COLUMNS`).
   - Dropping or renaming a table that a view reads succeeds and leaves the view invalid.
7. **Column dependencies.**
   - Dropping a column that a generated column reads fails, but dropping both in one statement succeeds.
   - Dropping a column removes it from its indexes, dropping indexes that become empty.
   - Dropping the only column of a single-column `CHECK` drops the check.
   - Dropping a foreign-key column or a referenced parent table fails.
   - `ADD … FIRST`, `MODIFY … AFTER` and `ADD … AFTER` in one statement apply in clause order.
   - `RENAME INDEX` exists.
8. **Generated columns.** Changing `VIRTUAL` to `STORED` fails (`ER_UNSUPPORTED_ACTION_ON_GENERATED_COLUMN`). `STORED` → plain and plain → `STORED` succeed.
9. **Charsets.**
   - `ALTER TABLE … DEFAULT CHARACTER SET` changes only the default, so existing columns keep their collation.
   - `CONVERT TO CHARACTER SET` also converts columns that declare their own charset.
   - `ALTER DATABASE … CHARACTER SET` changes the database defaults.
   - A table created without options takes the connection's database defaults.
10. **Guards.**
    - `ALTER TABLE t ADD CONSTRAINT g CHECK (FALSE)` succeeds on an empty table and fails on a nonempty one with "Check constraint 'g' is violated."
    - `CHECK (c IS NULL)` behaves the same for a column.
    - Once added, the check rejects inserts that violate it.
    - It disappears with `DROP TABLE` or `DROP COLUMN c`.
11. **Miscellaneous.**
    - `DROP DATABASE` drops a nonempty database without complaint.
    - Omitted referential actions are reported as `NO ACTION`.
    - `INFORMATION_SCHEMA` reports declared name case under `lower_case_table_names = 2`.
    - `SET SESSION sql_mode` takes effect for the session.
    - Three `INFORMATION_SCHEMA` queries over a small database take about 2 ms.

**From the documentation only:**

- the list of statements that commit implicitly (`implicit-commit.html`);
- atomic DDL for InnoDB (`atomic-ddl.html`);
- `GET_LOCK` release at session end, and the 64-character lock name limit (`locking-functions.html`);
- `CONVERT TO CHARACTER SET` promoting `TEXT` types to keep their length (`alter-table.html`);
- the refused plain → `VIRTUAL` and `VIRTUAL` → plain conversions (`alter-table-generated-columns.html`);
- `AUTO_INCREMENT` filling `0` and `NULL` values when added to a column (`alter-table.html`);
- names stored in lower case under `lower_case_table_names = 1` (`identifier-case-sensitivity.html`);
- the frozen view definition (`create-view.html`);
- foreign-key column compatibility (`create-table-foreign-keys.html`).

## Decision 1 — Physical plan and lowering per procedure

### Plan type

`libs/mysql/src/migration/plan.ts` defines the plan. It is never serialized and leaves the dialect only through `encodeMigration`.

```ts
export interface MigrationPlan {
  readonly statements: readonly PlannedStatement[]; // execution order (Decision 2), one statement each
  readonly warnings: readonly MigrationWarning[];
}
export type PlannedStatement =
  | {
      readonly _tag: "Guard";
      readonly name: string;
      readonly table: TableIdentity;
      readonly column?: string;
    }
  | { readonly _tag: "CreateDatabase"; readonly definition: CreateDatabase }
  | {
      readonly _tag: "AlterDatabase";
      readonly name: string;
      readonly charset: string;
      readonly collation: string;
    }
  | { readonly _tag: "DropDatabase"; readonly name: string }
  | { readonly _tag: "DropViews"; readonly views: readonly TableIdentity[] }
  | { readonly _tag: "DropTables"; readonly tables: readonly TableIdentity[] } // children first
  | { readonly _tag: "RenameTables"; readonly pairs: readonly (readonly [TableIdentity, string])[] }
  | { readonly _tag: "CreateTable"; readonly definition: CreateTable } // explicit names, supporting indexes
  | {
      readonly _tag: "AlterTable";
      readonly table: TableIdentity;
      readonly actions: readonly AlterAction[];
    }
  | { readonly _tag: "CreateView"; readonly definition: CreateView };
export type AlterAction =
  | { readonly _tag: "DropForeignKey" | "DropCheck" | "DropIndex"; readonly name: string }
  | { readonly _tag: "DropPrimaryKey" }
  | { readonly _tag: "DropColumn"; readonly column: string }
  | {
      readonly _tag: "RenameColumn" | "RenameIndex";
      readonly name: string;
      readonly target: string;
    }
  | {
      readonly _tag: "AddColumn" | "ModifyColumn";
      readonly column: ColumnDefinition;
      readonly position?: ColumnPosition;
    }
  | { readonly _tag: "SetDefault"; readonly column: string; readonly value: ColumnAttribute }
  | { readonly _tag: "DropDefault"; readonly column: string }
  | { readonly _tag: "AddPrimaryKey"; readonly keyParts: readonly KeyPart[] }
  | { readonly _tag: "AddIndex"; readonly element: IndexElement | UniqueElement }
  | { readonly _tag: "AddCheck"; readonly element: CheckElement } // always named
  | { readonly _tag: "AddForeignKey"; readonly element: ForeignKeyElement } // always named
  | { readonly _tag: "DefaultCharset"; readonly charset: string; readonly collation: string };
export type ColumnPosition = { readonly first: true } | { readonly after: string };
```

- **One statement per table and phase.** Unlike PostgreSQL, whose whole file is one transaction, every MySQL statement commits on its own (fact 1) and is atomic (fact 2). Fewer statements means fewer intermediate states that a failure can leave behind. So lowering groups all actions of one table within one phase of Decision 2 into one `ALTER TABLE`, in the action order of the type above. That order is the one the probes used (facts 5–7). An error is still attributable: it names the statement and its table.
- **Payloads are ASTs of the dialect's codecs.** Names, types and expressions are written by the same encoders as `format` (ADR 0009 Decision 2). Lowering converts model values with the existing per-object helpers (Context), so it refuses exactly what `fromDatabaseSchema` refuses. Column-level `CHECK` attributes are moved out of `ColumnDefinition` into named `AddCheck` actions or table-level constraints.
- **Diagnostics and warnings.** `MigrationPlanError { diagnostics: MigrationDiagnostic[] }` with `{ code, message, table?, column? }`, as in PostgreSQL. `MigrationWarning` has the codes `TableDataLoss`, `ColumnDataLoss`, `RowsMayFail`, `TypeConversion`, `AutoIncrementValues` (fills `0` and `NULL`) and `ConstraintRecreated`. Warnings are rendered as `-- WARNING:` lines.

### Names are always explicit

Lowering never lets the server choose a name. MySQL derives names from creation history (fact 4) and cannot rename `CHECK` or foreign-key constraints. A pure lowering must therefore know every live name from the model alone.

- **`CHECK` and `FOREIGN KEY`.** `src/migration/names.ts` gives every unnamed one MySQL's `CREATE TABLE` name: `<table>_chk_<n>` and `<table>_ibfk_<n>`, numbered per table and kind in model order. Model order puts column checks in column order, then table constraints (`constraints.ts:20-27`). This is the source order of the formatted schema, so a database built by migrations has the same names as one built from `format(parse(schema))`.
  - Lowering always writes the name (`CONSTRAINT <name> …`).
  - A derived name over 64 characters gives `DerivedNameTooLong`.
  - A derived name equal to another `CHECK` or foreign-key name in the same database gives `DerivedNameCollision`.
- **The naming invariant.** For every unnamed `CHECK` and foreign key, the live name equals its positional derived name in the current model.
  - The numbering shifts when an unnamed constraint is inserted before others or removed. MySQL cannot rename a constraint, so lowering drops and re-adds each surviving constraint whose derived name changes, matched by definition modulo renames, under its new name. Each one gets a `ConstraintRecreated` warning, because its rows are revalidated.
  - `RENAME TABLE` rewrites names that start with `<old>_chk_` or `<old>_ibfk_` (fact 6). Lowering applies that rule to compute the post-rename live name of every constraint, then recreates each one whose post-rename name differs from its `after` name. Derived names follow a rename on their own. A declared `<old>_chk_x` is restored only if the `after` model keeps that spelling.
- **Supporting foreign-key indexes are explicit.** The existence and name of an implicit index depend on history, source order and statement form (fact 5), so lowering never leaves one implicit. Lowering writes exactly the generated keys of a fresh database built from `format(parse(schema))`, under the server's names. "Covers" and "usable" are defined in fact 5.
  - **Where the computation lives.** The model layer (`libs/mysql/src/model/indexes.ts`) holds the coverage test, the derived-name helper and `supportIndexes`. `src/migration/names.ts` imports and re-exports `supportIndexes`, and the model never imports migration code.
  - **`toDatabaseSchema` follows the server, per table and in source order.** It works from the AST, where the order of foreign keys and keys is known.
    1. _Candidates._ Each `FOREIGN KEY` gives a candidate with its columns, named by its constraint name, else its `index_name`, else nothing.
    2. _Survival._ A candidate is dropped when the primary key or a table key covers its columns. It is also dropped when another candidate has more columns starting with its own, or when a later candidate has the same columns.
    3. _Naming._ Table keys, column `UNIQUE` attributes (at their column) and surviving candidates are walked in source order, with `taken = {primary}`. The checks fold names.
       - A declared name equal to `primary` gives `ReservedIndexName`, and one already in `taken` gives `DuplicateIndex`. Declared names are index names and the names of candidates.
       - An unnamed key or candidate takes the first free name among `base`, `base_2`, `base_3`, …, where `base` is the first key part's column as the column definition spells it, or `functional_index`.
       - Every name joins `taken`. The derived `UNIQUE` names of the model are the names given here (ADR 0009 Decision 4).
    4. _`CREATE INDEX`, in document order._ The statement first drops the table's live candidates that the new index covers. Then it checks its name against the model's indexes and the remaining candidates, with `ReservedIndexName` and `DuplicateIndex` as in step 3.
    5. _Form check._ At the end, the live candidates must equal `supportIndexes(table)` of the final model, as sets of name and columns. When they differ, the table is reported as `FormDependentIndexName` (fact 5, form dependence).
       - The message names the foreign key, the server's name and the model's name.
       - The remedy is to declare the covering index inside `CREATE TABLE` or to name the foreign key.

    The candidates exist only during this pass, and the model does not record them.

  - **`supportIndexes(table)` is pure on the model.**
    1. _Candidates._ The `ForeignKey` constraints, in model order, with folded columns.
    2. _Survival._ As in step 2 above, with "the primary key or a model index" in place of "the primary key or a table key".
    3. _Naming._ Survivors are named in foreign-key order, with `taken` = `primary`, every model index name and the names of earlier survivors. A declared constraint name, else `index`, is used as is, because `toDatabaseSchema` has already rejected collisions. Otherwise the name is derived as in step 3, from the column definition's spelling.
    4. _Result._ Each survivor gives `KEY <name> (<columns>)`: non-unique, ascending, and without lengths.

    These names equal the server's for every model without `FormDependentIndexName`:
    - Survival is the same, because covering by a table key in `CREATE TABLE` and by a later `CREATE INDEX` both drop the candidate.
    - A model index can never hold a survivor's name, because the server would refuse it (step 3 or 4).
    - The names an unnamed survivor skipped belong to earlier keys, which are model indexes or earlier survivors.
    - The only names the server reserves that the model lacks are those of candidates dropped by a `CREATE INDEX`, and step 5 reports those cases.

  - **Diffs.** Lowering writes these indexes like model indexes. The physical index set of a table is `indexes ∪ supportIndexes`. Its diff adds a supporting index that a foreign key starts to need and drops one that no foreign key needs. A migrated database therefore matches a fresh one built from the formatted schema, index for index.
  - **Rejected.**
    - Suffixing a refused name with `_2` would migrate a schema that no fresh database can be built from (fact 5, collisions). That error would surface only later, at a fresh build.
    - Modeling the generated keys would make equal declarations give different models (ADR 0009 Decision 4).
- **Indexes and the primary key.** Index names are already resolved in the model. That includes derived `UNIQUE` names, which account for foreign-key keys (step 3 above). Lowering writes every index in table form (`UNIQUE KEY name (…)`, `KEY name (…)`), whatever form the schema used (column `UNIQUE`, table `UNIQUE`, or `CREATE [UNIQUE] INDEX`). The primary key is always `PRIMARY`.

### Physical constraint set

As in ADR 0004 Decision 1, lowering builds per table the set of `PrimaryKey`, `ForeignKey`, `Check`, index and supporting index entries, with resolved names. Before and after entries are matched by name after applying the migration's table and column renames, and expressions are compared after rewriting column references through the same renames. The outcome per pair:

- equal definition and name: nothing;
- index with equal definition and a different name: `RenameIndex`;
- `CHECK` or foreign key with equal definition and a different name: drop and add (`ConstraintRecreated`);
- different definition: drop and add, in one statement for `CHECK`s, indexes and the primary key, and in phases 4 and 9 for foreign keys;
- unmatched before entry: drop; unmatched after entry: add.

`canonicalDatabaseSchema` uses the same set (Decision 7).

### Lowering per procedure

- **`CreateNamespace`** → `CREATE DATABASE name [CHARACTER SET x COLLATE y]` from `namespaceStatement`.
  - A catalog, an option other than the charset keys, or a system database name (`mysql`, `sys`, `information_schema`, `performance_schema`) gives `UnsupportedNamespace`.
  - The connection's database cannot be declared: the driver refuses a desired model that names it (Decision 7).
- **`AlterNamespace`** → `ALTER DATABASE name CHARACTER SET x COLLATE y`. Tables and columns that inherit the pair change in the model too (ADR 0009 Decision 5), and their changes come through `AlterTable` (below). Removing the pair gives `UnresolvedCharset`.
- **`DropNamespace`** → `DROP DATABASE name`, after every object it contained has been dropped explicitly (Decision 2). MySQL drops a nonempty database without complaint (fact 11). An object the model does not know can only come from drift, which the driver detects before executing (Decision 7).
- **`CreateTable`** → `CREATE TABLE` with:
  - explicit constraint names, supporting indexes and table-level named `CHECK`s;
  - foreign keys inline when every referenced table exists before the statement (Decision 2), and otherwise added in phase 9.
  - `IF NOT EXISTS` is never written.
- **`DropTable`** → one `DROP TABLE` for all dropped tables, children before parents, with a `TableDataLoss` warning each. A surviving foreign key that still references a dropped table gives `RetainedForeignKey`.
- **`RenameTable`** → one `RENAME TABLE a TO b, …` for all renames (atomic, fact 2), then the constraint recreations of the naming invariant, then its `changes` as for `AlterTable`. Core limits rename candidates to one namespace (ADR 0003), so a rename never moves a table between databases. A surviving foreign key or view that still uses the old name gives `RetainedForeignKey` or `ViewReferencesMissingRelation`.
- **`AlterTable`**, per `TableAlteration`, as actions of the table's phase-7 statement:
  - `ColumnAdded` → `AddColumn` with `FIRST` or `AFTER <previous column of the after model>`. MySQL places columns anywhere (fact 7), so no position diagnostic exists. A `NOT NULL` column without a default gets MySQL's implicit default for existing rows. That is not a failure, so no warning is given.
  - `ColumnRemoved` → `DropColumn` with `ColumnDataLoss`.
    - `CHECK`s, indexes and supporting indexes that read the column are dropped explicitly in the same statement, so the result never depends on MySQL's implicit index shrinking (fact 7).
    - A generated column that reads it must also be dropped or changed in the same migration, and lowering puts both in the statement.
    - A foreign key on the column is dropped in phase 4.
  - `ColumnRenamed` → `RenameColumn`. In the same statement, every `CHECK` that reads the column is dropped and re-added with the `after` expression. Every generated column that reads it gets `ModifyColumn` with its `after` expression (fact 6).
  - `ColumnChanged` → `ModifyColumn` with the full `after` definition: type, `CHARACTER SET`/`COLLATE`, `NULL`/`NOT NULL`, default, `ON UPDATE`, `AUTO_INCREMENT` and generation. When only the default changed, it is `SetDefault` or `DropDefault`, which needs no table copy.
    - Narrowing type changes get `TypeConversion`. `NULL` → `NOT NULL` gets `RowsMayFail`. Both fail atomically in strict mode when data does not fit.
    - Adding `AUTO_INCREMENT` gets `AutoIncrementValues`.
    - Foreign keys whose columns are retyped, on either side, are dropped in phase 4 and re-added in phase 9 (fact 6). If the `after` column types are incompatible (`create-table-foreign-keys.html`: same integer and decimal size and sign; same charset and collation for strings), lowering gives `IncompatibleForeignKey` instead.
    - `Generated`: changing the expression with the same storage is `ModifyColumn`. `STORED` → plain and plain → `STORED` are allowed (fact 8). `VIRTUAL` ↔ `STORED`, plain → `VIRTUAL` and `VIRTUAL` → plain give `UnsupportedGeneratedChange`.
    - A charset or collation change is `ModifyColumn` with both written explicitly. A column that loses its resolved pair gives `UnresolvedCharset`. "The target's default" is not knowable statically (ADR 0009 Decision 5).
  - `ColumnOrderChanged` → `ModifyColumn … AFTER/FIRST` for each column whose predecessor differs, in `after` order.
  - `TableConstraintsChanged` and the `Check` constraints of `ColumnChanged` → the physical constraint set.
  - `TableOptionsChanged` → `DefaultCharset` for a changed pair. The inheriting columns arrive as `ColumnChanged` and become explicit `ModifyColumn`s. `CONVERT TO CHARACTER SET` is never used: it promotes `TEXT` types and converts columns that declare their own charset (fact 9), so the result would not match the model. A removed pair gives `UnresolvedCharset`. Any key other than the charset keys gives `UnsupportedTableOption`.
  - `IndexAdded`, `IndexRemoved` and `IndexChanged` → the physical constraint set (`AddIndex`, `DropIndex`, `RenameIndex`).
  - **Dangling references.** A surviving `CHECK`, generated column or functional key part in the `after` model that reads a column the `after` table lacks gives `DanglingColumnReference`, because MySQL refuses the statement (fact 7).
- **`CreateView`** → `CREATE VIEW`. **`DropView`** → `DROP VIEW`. **`ReplaceView`** → drop and create; `CREATE OR REPLACE` is outside the subset's codecs.
  - MySQL freezes a view's definition at creation and does not refuse changes to the relations under it (fact 6). So the affected-view closure of Decision 2 is the only way views stay equal to the model.
  - The view graph comes from `queryRelations` and is checked for `ViewReferencesMissingRelation` and `ViewCycle`.
- **Triggers.** Any trigger procedure gives `UnsupportedTrigger`.
- **Reserved names.** A database, table, view, column, index or constraint name that starts with `__uncutsql_` gives `ReservedName`. The prefix is reserved for the history tables and the guards.

### Unsupported changes and their diagnostics

Invariant 10: each of these fails lowering with `MigrationPlanError` before any SQL is written. Because a MySQL failure after the first statement leaves the migration partly applied (Decision 3), lowering also diagnoses every server refusal it can predict statically: incompatible foreign keys, dangling references and generated-column conversions.

| Code                            | Trigger                                                                                             | Remedy in the message                                                |
| ------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `UnsupportedGeneratedChange`    | `VIRTUAL` ↔ `STORED`, plain → `VIRTUAL`, `VIRTUAL` → plain                                          | Add a new generated column, then remove the old one                  |
| `DanglingColumnReference`       | A surviving `CHECK`, generated column or functional key part reads a column absent after the change | Update the expression in the same schema change                      |
| `IncompatibleForeignKey`        | Foreign-key columns whose `after` types differ in size, sign, charset or collation                  | Give both columns compatible types                                   |
| `UnresolvedCharset`             | A database, table or column loses its resolved charset and collation                                | Declare `CHARACTER SET` and `COLLATE` explicitly                     |
| `DerivedNameTooLong`            | A derived `CHECK` or foreign-key name exceeds 64 characters                                         | Name the constraint                                                  |
| `DerivedNameCollision`          | A derived `CHECK` or foreign-key name equals another constraint name in its database                | Name the constraint                                                  |
| `RetainedForeignKey`            | A foreign key references a dropped or renamed table                                                 | Update `REFERENCES`, then refresh decisions with `--merge-decisions` |
| `ViewReferencesMissingRelation` | A view reads a relation absent from the `after` model                                               | Update the view query                                                |
| `ViewCycle`                     | Views read each other in a cycle                                                                    | Break the cycle                                                      |
| `UnsupportedNamespace`          | A namespace with a catalog, an unknown option or a system database name                             | Remove it                                                            |
| `UnsupportedTableOption`        | A table option other than `mysql:charset` and `mysql:collation`                                     | Remove the option                                                    |
| `UnsupportedTrigger`            | Any trigger procedure                                                                               | Triggers are outside the MySQL subset                                |
| `ReservedName`                  | A name starting with `__uncutsql_`                                                                  | Rename the object                                                    |

Model values that the subset cannot write keep failing with `EncodeError` from the shared helpers. PostgreSQL's position, order and type-change diagnostics have no MySQL counterpart: `MODIFY` and `AFTER` express those changes, and data that does not convert fails its statement atomically.

## Decision 2 — Dependency ordering

`lowerMigration` returns statements in these phases. Each phase depends only on earlier ones.

1. **Guards** (Decision 4), before anything else.
2. **Create and alter databases.**
3. **Drop affected views**, dependents first, in one `DROP VIEW` statement. A view is affected when it is dropped or replaced, or when it reads, directly or through views, a relation that the migration drops, renames or alters in any column (added, removed, renamed or changed). The definition is frozen at creation (`SELECT *` included), so adding a column also affects readers.
4. **Drop foreign keys**, one `ALTER TABLE` per table. This covers foreign keys that are removed, changed or recreated, that use a retyped column on either side, that reference a key being dropped or changed, or that connect dropped tables in a cycle.
5. **Drop tables**, in one `DROP TABLE` statement, children first.
6. **Rename tables**, in one `RENAME TABLE` statement.
7. **Alter surviving tables**, one `ALTER TABLE` per table in model order, with every non-foreign-key action of Decision 1. The action order is checks, indexes and the primary key dropped; columns dropped, renamed, added and modified; defaults; then the primary key, indexes and checks added; then the default charset.
8. **Create tables**, in foreign-key topological order. Foreign keys to tables that exist by then are inline, including self-references.
9. **Add foreign keys**, one `ALTER TABLE` per table. These are the deferred ones (cycles among new tables), the ones added to existing tables, and the ones recreated or temporarily dropped in phase 4.
10. **Create views**, dependencies first, including every view dropped in phase 3 that the `after` model still has.
11. **Drop databases**, after everything they contained.

No statement relies on cascading. Foreign keys, indexes and checks that a change would remove implicitly are removed explicitly, so the server never decides what disappears.

## Decision 3 — Implicit commits: script protocol, progress, partial failure and resumption

### The script has no transaction envelope

Every statement a MySQL migration needs commits implicitly (fact 1, `implicit-commit.html`). A `BEGIN`/`COMMIT` envelope would claim an atomicity MySQL does not give. `encodeMigration` therefore writes:

```sql
-- MySQL commits each statement: a failed apply keeps the statements before it and resumes at the failed one.
-- WARNING: Dropping table audit removes all its data.
ALTER TABLE `audit` ADD CONSTRAINT `__uncutsql_guard_1` CHECK (FALSE);
CREATE DATABASE app CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE TABLE app.account (id BIGINT NOT NULL AUTO_INCREMENT, email VARCHAR(255) NOT NULL, PRIMARY KEY (id), UNIQUE KEY email (email));
DROP TABLE audit;
```

- An empty plan encodes to `""`. Otherwise the fixed first comment line, the warnings, then one statement per line, each ending with `;`.
- Names are written by the dialect's name codec: bare or in backticks, never `"`. Strings use `'…'` with the escapes of ADR 0009 Decision 3.
- The script never contains transaction control, `SET`, `USE`, `LOCK TABLES`, `DELIMITER`, version comments or optimizer hints. This format is documented in `libs/mysql/README.md` under "Migration script format" (ADR 0007 Decision 4).

### What the driver checks before executing anything (`libs/mysql-driver/src/script.ts`)

1. **Split** the whole text with a scanner built on `skipMysqlTrivia` from `@uncutsql/mysql/tokens`. It recognizes `'…'` with backslash escapes and `''`, and `` `…` `` with doubled backticks. `"`, an unterminated token, `/*!` and `/*+` are errors. The CLI's `-- ` header lines are trivia (ADR 0007 Decision 4).
2. **Allowlist** by leading key words:
   - allowed: `CREATE DATABASE`, `ALTER DATABASE`, `DROP DATABASE`, `CREATE TABLE` (no `TEMPORARY`, `LIKE` or `SELECT`), `DROP TABLE` (no `TEMPORARY`), `RENAME TABLE`, `ALTER TABLE`, `CREATE VIEW`, `DROP VIEW`, and the guard forms of Decision 4;
   - refused: everything else, including transaction control (`START TRANSACTION`, `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `XA`), `SET`, `USE`, `LOCK`/`UNLOCK TABLES`, `FLUSH`, `DELIMITER`, `CALL`, `DO`, `PREPARE`, DML and grants.
3. **Reserved names.** No identifier is `__uncutsql_migrations` or `__uncutsql_progress`, and no other `__uncutsql_` identifier appears outside the guard forms.
4. **Execution** runs one statement at a time with `multipleStatements` off.

As for SQLite and PostgreSQL, this protocol targets trusted, checksummed, generated migrations. It is not a sandbox.

### Per-statement progress

The driver keeps a progress table next to the history table (Decision 7), with at most one row:

```sql
CREATE TABLE `__uncutsql_progress` (
  id INT NOT NULL PRIMARY KEY,          -- the migration being executed
  sha256 CHAR(64) NOT NULL,
  direction VARCHAR(4) NOT NULL,        -- 'up' or 'down'
  statements_total INT NOT NULL,
  statements_done INT NOT NULL,
  database_json LONGTEXT NOT NULL,      -- canonical live model after statements_done
  catalog_json LONGTEXT NOT NULL,       -- catalog fingerprint after statements_done
  last_error TEXT NULL,
  updated_at DATETIME(6) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
```

For each file, under the migration lock:

1. Insert the progress row with `statements_done = 0` and the verified live state. Skip this when resuming.
2. For each statement `k` after `statements_done`:
   - execute it;
   - inspect the live model and fingerprint;
   - `UPDATE` the row to `k` with that state, in its own `START TRANSACTION … COMMIT`.
3. After the last statement: on the last file, verify the desired model. Then, in one transaction, insert the history row (up) or delete it (down), and delete the progress row.

A file is in the history table only when all its statements ran and the result was verified. `checkpoint` keeps reading only the history table. Per-statement inspection costs a few `INFORMATION_SCHEMA` queries (fact 11), which the execution slice measures.

### Partial failure

**A statement fails with a server error.** MySQL rolled that statement back (fact 2), and the earlier ones are committed (fact 1). The driver:

- records `last_error`;
- leaves `statements_done` at the last committed statement;
- fails with this message:

> Migration 3 stopped at statement 4 of 9 (`ALTER TABLE account ADD UNIQUE KEY email (email)`): Duplicate entry 'a@example.com' for key 'account.email'. Statements 1–3 are committed, because MySQL commits each DDL statement. Fix the cause, then run apply again to resume at statement 4. Migrations 1, 2 were committed before this failure.

A failure inside the guard prefix is the exception (Decision 4).

**The process stops between a statement and its progress update.** This happens on a crash, Ctrl-C or a lost connection. The server finishes or rolls back that statement atomically, and only then ends the session and releases the lock (`locking-functions.html`). So the next run cannot inspect a half-executed statement: it waits on the lock (Decision 7).

**Verification fails after the last statement.** The file is not recorded. The progress row stays at `statements_total` with the verification error. A later `apply` verifies again. That can only result from drift during the run or a lowering defect, and the message names the differing objects.

### Resumption

At the start of every run, after the lock and the history check, a progress row means a migration is unfinished. The driver checks the row against the run:

- **Its migration must be the next file in the run's direction.** For `up`, the row's `id` is the history tip plus one, and the run is `apply`. For `down`, the row's `id` is the tip, and the run is `rollback`. Otherwise:
  - "Migration 3 is partly applied (statements 1–3 of 9); run apply to complete it before rolling back";
  - or "The rollback of migration 3 stopped at statement 2 of 5; run down again to complete it".
- **The file's checksum must equal `sha256`.** Otherwise: "Migration 3 was partly applied from a different file; restore the file with checksum …".

The driver then compares the live state with the recorded state at `statements_done = c` (`src/progress.ts`, a pure function over fingerprints):

1. **Equal** canonical model and fingerprint: statement `c + 1` had no effect. Resume at `c + 1`.
2. **Different only in the entries of the relations that statement `c + 1` names**: the statement took effect (atomic, fact 2), and only its progress update was lost. The relations are the table of an `ALTER TABLE`, both sides of a `RENAME TABLE`, the tables of a `DROP TABLE`, the view of a `CREATE`/`DROP VIEW`, or the database of a database statement, plus foreign keys that reference them. Record `c + 1` with the live state, and resume at `c + 2`.
3. **Otherwise**, refuse:

   > Migration 3 stopped after statement 4 of 9, and the database differs from the recorded state beyond statement 5: <entries>. Restore those objects, then run apply again.

Case 2 could misread drift on exactly the relation of statement `c + 1` as that statement. If so, the final desired verification still reports any structural difference. The README documents this residual case.

**No abandonment.** A partly applied migration can only be completed forward, by `apply`, or for a down migration by `down`. Its own down script assumes a complete up (Decision 5). There is no command to discard a partial migration: restoring from a backup is the documented remedy. A follow-up can add one if users need it.

### Core is unchanged

No member of `ExecutionResult` or `MigrationExecutor` changes. MySQL is the first consumer that can leave a migration partly applied, and it does not need one:

- **Failure details.** A partial migration is a failure. The driver's error type, `MysqlExecutionError { message, migrationId?, appliedIds?, statementNumber?, statementCount? }`, carries the details in the driver's own type, as `PostgresExecutionError` does. The CLI prints only `error.message` (`libs/cli/src/index.ts:17`) and never branches on partiality. `migrationConformance` reads only success results (Context).
- **Successful runs.** A successful run leaves nothing partial. A resumed file is reported in `appliedIds` like any other, so the CLI's "Applied …" stays correct.
- **Checkpoints.** `checkpoint` returns the last completed file. The CLI therefore passes the partly applied file again (`libs/cli/src/apply.ts:151-160`), and `continuesRun` and `nextMigration` (`libs/core/src/executor.ts:114-142`) select it unchanged.

A typed `ExecutionResult.partial` would have no reader. Invariant 7 forbids the CLI from branching on a migration strategy. SQLite and PostgreSQL are unaffected. This answers ADR 0007 Decision 1's "Transactional DDL" row: the difference stays internal to the MySQL dialect and its driver.

## Decision 4 — Drop guards are supported, as CHECK constraints added first

`dialect.supportsDropGuards = true`. Each `DropGuard` becomes one statement in phase 1, named `__uncutsql_guard_<n>` with `n` counted per script:

```sql
ALTER TABLE `audit` ADD CONSTRAINT `__uncutsql_guard_1` CHECK (FALSE);           -- table guard
ALTER TABLE `account` ADD CONSTRAINT `__uncutsql_guard_2` CHECK (`note` IS NULL); -- column guard
```

- **The check is the guard and the lock.** MySQL validates the new `CHECK` against every row and fails on a nonempty table or a non-NULL value (fact 10). Once added, it rejects any write that would put data back. A row committed between the guard and the drop is therefore refused at write time instead of being lost. PostgreSQL needed `LOCK TABLE` for this (ADR 0004 Decision 4), and MySQL cannot hold a table lock across implicit commits.
- **It vanishes with the drop.** `DROP TABLE` removes the table's checks, and `DROP COLUMN` removes a single-column check (fact 10). Lowering emits no cleanup.
- **The whole migration aborts.** Guards form the script's leading statements. If guard `k` fails:
  - the driver drops the guards 1 to `k-1` it already added (`ALTER TABLE t DROP CHECK __uncutsql_guard_i`, from the recognized guard forms);
  - it deletes the progress row and records nothing;
  - it fails with "drop_if_empty: `audit` contains data. Nothing was applied".

  This keeps the promise of `supportsDropGuards`: the migration aborts before any drop. "In the migration's transaction" does not apply to MySQL, so slice 4 rewords the doc comment (`libs/core/src/dialect.ts:34-40`) to "before any other statement of the migration … the migration is not applied". The change is documentation only, and SQLite and PostgreSQL keep their behavior.

- **Driver allowlist.** The two forms are allowed only exactly, with `__uncutsql_guard_<n>` and a plain column. A run that stops after the guards (case 2 of resumption) keeps them, and they are recorded in the progress state like any other object.
- **Why not ADR 0008's scratch-table "guard pattern".** A temporary table with a `CHECK` column, as SQLite and PostgreSQL use, detects data but cannot keep it out until the drop. In MySQL, the drop is a later, separately committed statement. ADR 0008's table keeps guards per dialect, so nothing is shared.

## Decision 5 — Down migrations and rollback

- **Planning is unchanged.** The CLI's `planDownMigration` → `lowerMigration(down, after, before)` path (`libs/cli/src/workflow.ts:91-127`) produces the down script with the same encoder.
  - Guards from `planDownMigration` become Decision 4's checks.
  - A down that lowering refuses, for example `UnsupportedGeneratedChange`, is recorded as `-- uncutsql-down unavailable:` with the diagnostic.
- **Rollback runs a down script like any migration.** `rollback` executes it statement by statement with `direction = 'down'` progress. On completion, it deletes the history row and the progress row in one transaction.
- **A failed up is never reverted automatically.** No transaction exists to roll back, and the down script describes the inverse of the complete migration, not of a prefix. A partly applied up can only be completed by `apply`. `down` refuses it (Decision 3).
- **A failed rollback** resumes with `down`. `apply` refuses it until the rollback completes.

## Decision 6 — The exported `dialect` record

- **`libs/mysql/src/dialect.ts`** exports `dialect: Dialect<readonly Statement[], MigrationPlan, ParseError | EncodeError | SchemaDiffError | MigrationPlanError>` with:
  - `name: "mysql"`;
  - `parse` and `format` over the schema document;
  - `combineSchemas: (parts) => parts.flat()`, which keeps source order for `CREATE DATABASE`;
  - `toDatabaseSchema`, `lowerMigration` and `encodeMigration`;
  - `supportsDropGuards: true`.

  It has no `resolveSemanticSchema`, which belongs to a separate ADR (ADR 0009 Consequences).

- **No `emptyDatabaseSchema`.** ADR 0009 Decision 6 holds. Every MySQL model has `namespaces: []` or declared databases, and core diffs the default baseline `{ tables: [] }` as having no namespaces (`libs/core/src/diff.ts:326-329`). Migration 1 therefore contains only `CreateNamespace` for declared databases, and its down migration is valid. The record omits the member, and the CLI default applies (`libs/cli/src/generate.ts:138-160`).
- **`src/index.ts`** adds `dialect`, `lowerMigration`, `encodeMigration`, `canonicalDatabaseSchema` and the plan, diagnostic and warning types. The record is exported only once lowering is complete (slice 4), so the CLI never loads a MySQL dialect that cannot lower (`libs/cli/src/plugins.ts:55-62`, invariant 10).
- **Conformance.** `libs/mysql/tests/conformance.test.ts` replaces its test-local record (`:517-528`) with the exported `dialect`. `tests/package.test.ts` changes its "no `dialect` export" assertion to the record's members.
- **`official-plugins.json`** gains `{ "dialect": "@uncutsql/mysql", "drivers": ["@uncutsql/mysql-driver"] }` in the CLI slice. `init` offers it without code changes. The CLI gains no dependency.
- **Lock identity.** `"mysql"` is used as `dialect.name`, as `executor.dialect` and in the history `dialect` column (ADR 0007 Decision 5).

## Decision 7 — The driver package `@uncutsql/mysql-driver`

### Package

- **Location.** `libs/mysql-driver`. The manifest mirrors `libs/postgresql-driver/package.json`.
- **Dependencies.**
  - `@uncutsql/core` and `@uncutsql/mysql` (`workspace:*`), `effect` `4.1.4` and `mysql2` `3.24.6`, pinned exactly, the version `libs/mysql` tests with. `mysql2` ships its own types, and the public API exposes none of them.
  - `devDependencies`: `@uncutsql/conformance` (`workspace:*`) and `tsdown`.
- **Exports.** `"."` holds `executor`, `applyMigrations`, `rollbackMigration`, `MysqlExecutionError`, `parseTarget`, `redactTarget`, `splitScript` and `checkScript`.
- **Source layout.**
  - `src/index.ts`: the executor and the loop;
  - `src/connection.ts`: target, session setup, version and redaction;
  - `src/script.ts`: Decision 3;
  - `src/history.ts`: history and progress tables;
  - `src/progress.ts`: the resumption rule;
  - `src/catalog.ts`: the fingerprint;
  - `src/inspect.ts`: the live model;
  - `src/error.ts`.

### Connection configuration and the CLI

- **Target.** `apply <target>` takes `mysql://user[:password]@host[:port]/database[?socket=/path&ssl=true]`.
  - The path names the connection's database, which receives unqualified objects and the history tables. It is required, and it may not be a system database.
  - `socket` selects a Unix socket (mysql2 `socketPath`). `ssl=true` enables TLS with certificate verification. Any other parameter or scheme is refused: "expected mysql://user@host/database".
  - The password comes from the URL or from `UNCUTSQL_MYSQL_PASSWORD`. Every error redacts it, as the PostgreSQL driver does.
- **One connection per call**, with these mysql2 options:
  - `flags: ["-IGNORE_SPACE"]`;
  - `multipleStatements: false`;
  - `charset: "utf8mb4_0900_ai_ci"`.
- **Session setup** after connecting, verified by reading the values back:
  - `SET SESSION sql_mode = 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'`, ADR 0009 Decision 1's value. The driver sets the mode instead of checking the global one, so `ANSI_QUOTES` and `NO_BACKSLASH_ESCAPES` are off for the migration session, whatever the server configuration. The scripts contain no `"` and depend on backslash escapes only in strings (ADR 0009 Decision 3), and strict mode makes data conversions fail instead of truncating. The global mode affects applications only and is not checked.
  - `SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci`, so literals in expressions get one charset.
  - `SET SESSION foreign_key_checks = 1`.
  - `SET SESSION lock_wait_timeout = 5` when the session value is the server default `31536000` (fact 11). This mirrors the 5 s bound of both other drivers, and a value configured on the server is kept.
- **`lower_case_table_names`.** It is read once per connection.
  - `0` and `2` report declared spelling (fact 11 and `identifier-case-sensitivity.html`), and the subset is case-stable (ADR 0009 Decision 3).
  - `1` stores names in lower case. The driver then refuses a desired model with an upper-case letter in a database, table or view name: "lower_case_table_names=1 stores names in lower case; declare database, table and view names in lower case".
- **Version.** The driver refuses a server whose `VERSION()` does not start with `8.4.` (any patch and suffix): "@uncutsql/mysql targets MySQL 8.4 LTS". The native tests pin `serverVersion` '8.4.13' through the harness. The driver accepts the line, because 8.4 patches only fix bugs (ADR 0009 Decision 1). No version contract enters core (ADR 0007 Decision 3). The version is stored in history and named in drift errors when it changed.

### History table and locking

```sql
CREATE TABLE IF NOT EXISTS `__uncutsql_migrations` (
  id INT NOT NULL PRIMARY KEY CHECK (id > 0),
  sha256 CHAR(64) NOT NULL,
  dialect VARCHAR(64) NOT NULL,         -- 'mysql'
  format_version INT NOT NULL,          -- 1
  database_json LONGTEXT NOT NULL,      -- canonical live model
  catalog_json LONGTEXT NOT NULL,       -- catalog fingerprint
  server_version VARCHAR(64) NOT NULL,
  applied_at DATETIME(6) NOT NULL       -- UTC
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
```

- **Location.** Both tables live in the connection's database. They are created after the lock and the emptiness check, before the first migration. `readHistory` validates both tables' columns from `INFORMATION_SCHEMA.COLUMNS`, the latest one or two history rows, `dialect = 'mysql'` and the format version, as the PostgreSQL driver does. Introspection excludes both tables.
- **The lock.** `SELECT GET_LOCK('uncutsql:<32 hex digits>', 5)`, where the digits start the SHA-256 of the connection's database name, lower-cased unless `lower_case_table_names = 0`. The name is 41 characters, within the 64-character limit.
  - The lock is held by the session for the whole run, across implicit commits (fact 3), and released by `RELEASE_LOCK` or the end of the session.
  - A result of `0` fails with "Another uncutsql run, or a statement of an interrupted run, holds the migration lock for database d; retry when it has finished". After an interruption, the next run therefore waits until the server has finished the interrupted statement (Decision 3).
  - The tip read by the CLI is rechecked under the lock (`libs/core/src/executor.ts:42-43`).
  - **Amended (2026-12-04, SCR-15-1)** by [ADR 0039](0039-migration-lock-wait.md): `GET_LOCK` waits with no timeout, the run says once which database it waits for, and the 5-second failure above is removed.

### Live introspection: a canonical model and a fingerprint

As for PostgreSQL (ADR 0004 Decision 5), the server's deparsed text is outside the subset. MySQL writes `_utf8mb4'…'` introducers and backticks in `CHECK_CLAUSE`, `GENERATION_EXPRESSION` and `VIEW_DEFINITION`. So the driver compares two derived forms instead of parsing:

1. **Canonical model.** The dialect exports `canonicalDatabaseSchema(model, defaults)` (`libs/mysql/src/migration/canonical.ts`). It is pure, and `defaults` is `{ server: CharsetPair, connection: CharsetPair }`.
   - **Charsets.** It completes the charset resolution that ADR 0009 Decision 5 stops at: databases without options take `server`, unqualified tables without options take `connection`, and columns take their table's pair. A declared default and an omitted one then compare equal, because they are the same server state.
   - **Ordering.** Namespaces and tables are sorted, and columns keep their order.
   - **Columns.** Each column keeps its data type, then `NotNull` (explicit or implied by the primary key), the form of its `Default` (`literal`, `now` with fsp, or `expression`), `OnUpdate`, `AutoIncrement` and the storage of `Generated`. An explicit `DEFAULT NULL` has no `Default`, because the server stores it like an omitted default (`COLUMN_DEFAULT` NULL, empty `EXTRA`; observed in DIA-10-25).
   - **Constraints.** The physical constraint set of Decision 1 with resolved names. Absent referential actions become `NO ACTION` (fact 11), and each `Check` is reduced to its name.
   - **Indexes.** `indexes ∪ supportIndexes`, sorted by name. An expression term is reduced to `{ expression: null }`.
   - **Views.** Each view is reduced to its identity, with `query: null`.

   `src/inspect.ts` reads `SCHEMATA`, `TABLES`, `COLUMNS`, `STATISTICS`, `TABLE_CONSTRAINTS`, `KEY_COLUMN_USAGE`, `REFERENTIAL_CONSTRAINTS`, `CHECK_CONSTRAINTS` and `VIEWS` into that shape. It parses `COLUMN_TYPE` against the closed type list of ADR 0009 Decision 4. `fromDatabaseSchema` refuses canonical models.

2. **Catalog fingerprint** (`src/catalog.ts`). It holds the `INFORMATION_SCHEMA` text that the canonical model drops: `CHECK_CLAUSE`, `GENERATION_EXPRESSION`, `COLUMN_DEFAULT` with `EXTRA`, `STATISTICS.EXPRESSION` and `VIEW_DEFINITION`. Values are relativized to the connection's database as `libs/mysql/tests/native/catalog.ts:59-82` does. It excludes the history tables and view `DEFINER`/`SECURITY_TYPE`. Superseded in part by ADR 0021 Decision 5: `SECURITY_TYPE` and `CHECK_OPTION` are in the canonical model. Moving the test snapshot into the driver as runtime code follows ADR 0008, which kept PostgreSQL's two copies apart.

**Which databases are introspected.** The server may hold databases of other applications. The driver introspects:

- the connection's database;
- every database named by the desired model, the last history snapshot or the progress snapshot.

Other databases are ignored. On a first apply, a declared database that already exists, or one equal to the connection's database, is refused: "uncutsql creates the databases it declares; d already exists".

**Unsupported live objects** fail introspection with "Unsupported live schema object <kind> <db.name>". In introspected databases, that covers:

- tables with an engine other than InnoDB, and partitioned tables;
- triggers, routines and events;
- `FULLTEXT` and `SPATIAL` indexes;
- invisible columns and indexes;
- `NOT ENFORCED` checks;
- column types outside the closed list.

Comments, grants, `AUTO_INCREMENT` counters, `CREATE_OPTIONS` and view definers are outside the model and ignored.

**Verification per stage.**

- **`applied`.** `verifySchema(live, snapshot, "applied")`, then exact fingerprint equality, against the progress row's state when one exists and otherwise against the history tip. A fingerprint-only difference fails with "Database catalog differs from the last applied migration: <entries>", plus the server version change when there was one.
- **`desired`.** `verifySchema(live, canonicalDatabaseSchema(desired, defaults), "desired")`. The defaults are read from `@@character_set_server`, `@@collation_server` and the connection database's `SCHEMATA` row.
- **Empty database.** On a run with no history, the connection's database must contain no table or view, and no declared database may exist. Otherwise: "Refusing to apply to a nonempty database without migration history; apply to an empty database (adopt is not available for MySQL)".

### Execution loop and executor operations

`apply` and `rollback` follow the PostgreSQL loop (`libs/postgresql-driver/src/index.ts:191-344`), with these differences:

- the lock is the session-level `GET_LOCK` (not a per-transaction lock), held for the whole run;
- each file runs as Decision 3's statement sequence with progress, not as one transaction;
- a progress row selects resumption first.

Earlier files stay committed when a later one fails, and the error lists them.

| Operation    | In scope     | Reason                                                                                                                                                                                                                                      |
| ------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apply`      | Yes          | DIA-10 item 1                                                                                                                                                                                                                               |
| `checkpoint` | Yes          | Read-only and lock-free. It reads only `__uncutsql_migrations`; a missing table is `{ id: 0, sha256: null }`                                                                                                                                |
| `rollback`   | Yes          | Decision 5                                                                                                                                                                                                                                  |
| `adopt`      | Not exported | Replaying a prefix needs a scratch database (`CREATE` privilege on a new database), and intermediate snapshots cannot be read back. The CLI reports "Driver does not support adoption" (`libs/cli/src/apply.ts:187-191`)                    |
| `compact`    | Not exported | Needs a data dump and a restore check                                                                                                                                                                                                       |
| `extract`    | Not exported | Deparsed text is outside the subset (introducers), and the canonical model has no expressions, so no schema file can be produced. The CLI reports "Driver does not support schema extraction" (`libs/cli/src/commands/database.ts:142-144`) |

`executor: MigrationExecutor<MysqlExecutionError> = { apply, checkpoint, rollback, dialect: "mysql" }`.

### Harness reuse

The driver's tests import `@uncutsql/mysql/native-testing`, a development export of a package they already depend on, as PostgreSQL's driver does (ADR 0004 Decision 7). The harness gains:

- **`target(database)`.** For the embedded server it returns `mysql://root@localhost/<database>?socket=<path>`. For an external one, it returns `UNCUTSQL_MYSQL_URL` with the database as its path.
- **`withTarget(body)`.** It runs `body` on a fresh database, with `withDatabase`'s cleanup of every database the check created (`server.ts:325-344`). Together with `skip`, it gives the suite's `NativeTargets` (`libs/conformance/src/migration.ts:23-28`).

The harness keeps resolving `mysql2` from `libs/mysql`, keeps one server per process, and keeps `UNCUTSQL_MYSQL_URL` and `UNCUTSQL_MYSQL=off` (ADR 0009 Decision 7).

## Decision 8 — Native test plan

**Dialect (`libs/mysql/tests/`).**

- `migration.test.ts`, without a server:
  - every diagnostic of Decision 1 has an `unsupported/<case>` fixture;
  - every phase of Decision 2 has an ordering assertion, and each table gets one statement per phase;
  - an empty plan encodes to `""`;
  - warnings and the first comment line are rendered;
  - guards come first and are numbered.
- `names.test.ts` and `canonical.test.ts`:
  - positional names and renumbering recreation;
  - the post-rename name rule (fact 6);
  - supporting indexes:
    - survival under a covering key before or after the foreign key, a longer or later equal foreign key, a covering `CREATE INDEX`, and `DESC`, prefix and expression parts;
    - naming order with unnamed `UNIQUE` keys in both orders, and `_2` suffixes;
  - in `database.test.ts`:
    - derived `UNIQUE` names after foreign-key keys (`FOREIGN KEY (a, b), UNIQUE (a)` gives `a_2`);
    - `DuplicateIndex` for a foreign key's name that collides with a key name, and none when that foreign key is covered;
    - `ReservedIndexName` for `primary`;
    - `FormDependentIndexName` for the form-dependence case of fact 5.
  - charset completion with `defaults`;
  - the canonical form is stable under JSON restoration.
- `native.test.ts` (one server per process), with the cases in `tests/native/migrations.ts`:
  1. **Derived names.** For every valid fixture, the `CHECK`, foreign-key and supporting-index names MySQL assigns in a fresh database from `format(parse(fixture))` equal `names.ts`'s. Three more cases come from DIA-10-14's divergences:
     - **Survival.** `fa`+`ib` on `(a)`, `FOREIGN KEY (d)` with `(d, e)` in both orders, and a `CREATE INDEX` that covers a foreign key. The server's names equal `names.ts`'s.
     - **Naming order.** `FOREIGN KEY (a, b)` with `UNIQUE (a)` in both orders. The model's index names and `supportIndexes` equal the catalog's.
     - **Refusals.** Each schema for which `toDatabaseSchema` reports `DuplicateIndex` or `ReservedIndexName` on a foreign key fails natively, with `ER_DUP_KEYNAME` or `ER_WRONG_NAME_FOR_INDEX`. Each `FormDependentIndexName` schema builds a database whose names differ from `supportIndexes`.
  2. **Corpus migrations.** Empty → fixture → empty. The statements execute one at a time through the harness client, and the catalog snapshot of the migrated database equals the fresh one.
  3. **Pair cases.** Each case lives in `tests/fixtures/migrations/<case>/`, with `before.sql`, `after.sql`, optional `decisions.json`, `seed.sql` and `check.sql`, and a golden `expected.sql`.
     - The up script turns the seeded before database into the fresh after snapshot, and `check.sql` confirms data survived.
     - When a down exists, it restores the before snapshot.
     - The cases cover every `TableAlteration`, the combined statements of facts 5–7, renumbering, table renames with derived names, charset changes, and the closure of views over column additions.

**Driver (`libs/mysql-driver/tests/`).**

- **Without a server.**
  - Splitting: strings with backslash escapes, backticks, `#`, `-- ` and `--x`; `"`, `/*!` and `/*+` refused.
  - Allowlist and guard-form refusals, and reserved names.
  - Target parsing and password redaction.
  - The version check.
  - `progress.ts`'s three cases over synthetic fingerprints.
- **Native, in one file `native.test.ts`.**
  - The canonical live model of every valid fixture database equals `canonicalDatabaseSchema(toDatabaseSchema(fixture), defaults)`.
  - Unsupported live objects are refused, and unrelated databases are ignored.
  - The history and progress tables are created and validated, and malformed ones are rejected.
  - Apply, no-op and rollback.
  - Drift: a structural change is reported through `verifySchema`, and an expression-only one through the fingerprint.
  - An untracked nonempty database is refused.
  - The session settings hold under a server whose global `sql_mode` adds `ANSI_QUOTES` and `NO_BACKSLASH_ESCAPES`: a migration with a backslash in a default is applied and verified. The test restores the global mode afterwards.
  - Two concurrent `apply` calls record each migration once.
  - `GET_LOCK` times out against a held lock with the message above.
  - `migrationConformance("MySQL", { dialect, executor, schemas, targets })` with the harness's `NativeTargets`.
- **Partial-failure tests**, the DIA-10 acceptance, also native:
  1. **Data-dependent stop and resume.**
     - A file of three statements adds a table, then a `UNIQUE` key on seeded duplicates, then a column.
     - `apply` fails naming statement 2 of 3. `checkpoint` is unchanged, the progress row is at 1, and the live state equals it.
     - Removing the duplicate and running `apply` again resumes at statement 2 without re-running statement 1, which would fail if re-run. It records the file and removes the progress row.
  2. **Earlier files stay committed.** With files 1–3 where 3 stops, the error lists 1 and 2 and the history tip is 2.
  3. **Lost progress update.** A test hook in `src/index.ts`, not exported from the package entry, ends the connection after statement `k` executes and before its update. The next `apply` records `k` (case 2) and continues. With the hook before execution, the next `apply` resumes at `k` (case 1).
  4. **Drift during a stop.** As in test 3, plus a change to an unrelated table. The run is refused with case 3's message, listing that table.
  5. **Changed file.** A partly applied file whose checksum changed is refused.
  6. **Direction errors.** `down` is refused after a partial up. After a partial down, caused by a down that re-adds a `UNIQUE` key over duplicates, `apply` is refused, and `down` resumes once the data is fixed.
  7. **Verification after the last statement.** Drift injected by the hook before verification leaves the file unrecorded and the progress row in place.
  8. **Guard prefix.** With two guards where the second fails, the first guard's check is removed, nothing is recorded, and `checkpoint` is unchanged. A guarded drop that succeeds refuses a concurrent insert between the guard and the drop.
  9. **Interrupted statement holds the lock.** A second run waits on `GET_LOCK` while a session that holds it runs `DO SLEEP(2)`, and proceeds after it ends.

**CLI end-to-end (`apps/demo/tests/mysql.test.ts`).** It runs the sequence of `apps/demo/tests/postgresql.test.ts`: `generate`, `apply`, an alteration, `apply`, drift then a failing `apply`, and `down`. Then a partial failure through the CLI: seeded duplicates make `apply` print the statement message, the data is fixed, and `apply` prints "Applied …". It also checks the "does not support" messages of `adopt`, `compact` and `extract`. `apps/demo/tests/coexistence.test.ts` gains MySQL.

## Decision 9 — Package boundaries

- **New edge.** `scripts/check-codegen-boundaries.ts` gains `"mysql-driver": ["conformance", "core", "mysql"]`. Any SQLite, PostgreSQL or CLI import is then an error, and conformance stays a test-only edge (`:52-58`, `:97-99`).
- **Dialects never import drivers (invariant 8).** `mysql` keeps its list `["codec", "conformance", "core"]`, so importing `@uncutsql/mysql-driver` from it is an error. The existing ban keeps `mysql2` out of `libs/mysql/src` and `libs/conformance` (`:101-111`). The driver's `src` imports `mysql2`, which the ban does not cover, as `pg` in the PostgreSQL driver.
- **CLI.** `cli: ["codec", "core"]` is unchanged. `libs/cli/package.json` gains no MySQL dependency, which the closure slice checks.
- **Demo.** The demo depends on `@uncutsql/mysql` and `@uncutsql/mysql-driver` as dev dependencies. Apps are outside the boundary list, as today.

## Decision 10 — Implementation slices

Each slice fits one session and ends with `pnpm check` green. It updates:

- the DIA-10 progress in `docs/roadmaps/dialects.md`;
- the checklists in `libs/mysql/README.md` and, from slice 5, `libs/mysql-driver/README.md`;
- a subsection of a "DIA-10: MySQL migrations and driver" section in `docs/dialects-poc.md`, with the `libs/mysql` type-check instantiation count measured as in earlier sections.

Paths are relative to the repository root. No slice changes `libs/sqlite`, `libs/postgresql` or their drivers. Core changes in slice 4 only, and only as a doc comment.

1. **Derived names, supporting indexes and the canonical form.**
   - Files:
     - `libs/mysql/src/model/indexes.ts`, `tables.ts` and `src/database.ts`: the model fix. `toDatabaseSchema` follows the server's candidate rule, which gives derived `UNIQUE` names that account for foreign-key keys. It also reports `DuplicateIndex`, `ReservedIndexName` and `FormDependentIndexName` for foreign-key keys and `CREATE INDEX`. `supportIndexes` and the coverage test live in `indexes.ts`.
     - `libs/mysql/src/migration/names.ts`: positional `CHECK` and foreign-key names, the post-rename rule, and a re-export of `supportIndexes`.
     - `libs/mysql/src/migration/canonical.ts`: the physical constraint set and `canonicalDatabaseSchema(model, defaults)`.
     - `libs/mysql/src/index.ts`, `libs/mysql/tests/native.test.ts` and `tests/native/migrations.ts`.
   - Tests: `libs/mysql/tests/names.test.ts`, `libs/mysql/tests/canonical.test.ts`, the `database.test.ts` cases of Decision 8, and native item 1 of Decision 8 with its three divergence cases.
   - Docs: README checklist, `docs/dialects-poc.md`.
2. **Plan, encoder and whole-object lowering.**
   - Files: `libs/mysql/src/migration/plan.ts`, `lower.ts` and `encode.ts`. `libs/mysql/src/grammar.ts` publishes the column-definition, table-element and alter codecs the encoder needs.
   - Scope:
     - databases (create, alter, drop) and `CreateTable` with topological order and deferred foreign keys;
     - `DropTables`, views with their closure, and the first comment line and warnings;
     - `MigrationPlanError` with the namespace, option, trigger, reserved-name, derived-name, retained-foreign-key and view diagnostics.
     - `AlterTable` and `RenameTable` fail with a temporary `UnsupportedAlteration` diagnostic. No `dialect` export yet.
   - Tests: `libs/mysql/tests/migration.test.ts`, native item 2, and pair cases for create and drop.
   - Docs: README, `docs/dialects-poc.md`.
3. **Columns, renames, charsets and indexes.**
   - Files: `libs/mysql/src/migration/lower.ts`, `encode.ts`, and a new `alter.ts` for per-table action grouping and column positions.
   - Scope:
     - `RenameTable`, with the post-rename constraint rule;
     - `ColumnAdded`, `ColumnRemoved`, `ColumnRenamed`, `ColumnChanged` (type, defaults, `NOT NULL`, `AUTO_INCREMENT`, generated, charset and collation) and `ColumnOrderChanged`;
     - `TableOptionsChanged`, and index add, drop, rename and change;
     - view closure for column changes;
     - the `UnsupportedGeneratedChange`, `DanglingColumnReference` and `UnresolvedCharset` diagnostics.
   - Tests: pair cases with seeds, checks and down migrations, natively.
   - Docs: README, `docs/dialects-poc.md`.
4. **Constraints, drop guards and the `dialect` export.**
   - Files: `libs/mysql/src/migration/*`, `libs/mysql/src/dialect.ts`, `libs/mysql/src/index.ts`, `libs/mysql/tests/conformance.test.ts` (exported record), `libs/mysql/tests/package.test.ts`, and `libs/core/src/dialect.ts` (Decision 4's doc comment only).
   - Scope:
     - the primary key, `CHECK` and foreign-key physical set with phases 4 and 9;
     - renumbering recreation, supporting-index diffs and `IncompatibleForeignKey`;
     - guards, and `supportsDropGuards: true`.
   - Tests: pair cases for every constraint change, guard success and failure natively, and the record's members.
   - Docs: README with a "Migration script format" section (ADR 0007 Decision 4), `docs/dialects-poc.md`.
5. **Driver scaffold, connection and script protocol.**
   - Files:
     - `libs/mysql-driver/` (`package.json`, `tsconfig.json`, `tsdown.config.ts`, `README.md`, `src/index.ts`, `src/connection.ts`, `src/script.ts`, `src/error.ts`);
     - `scripts/check-codegen-boundaries.ts`;
     - `pnpm-lock.yaml`;
     - `libs/mysql/tests/native/server.ts` (`target`, `withTarget`).
   - Tests: non-native script and connection tests. Native: session settings under a modified global `sql_mode`, the version check and `lower_case_table_names`. A package test asserts the dependencies and that `mysql2` stays a dev dependency of `@uncutsql/mysql`.
   - Docs: driver README (scope, target, supported version and where it is enforced).
6. **Live introspection and fingerprint.**
   - Files: `libs/mysql-driver/src/inspect.ts` and `src/catalog.ts`.
   - Tests: native canonical equality for every valid fixture, unsupported live objects, unrelated databases ignored, exclusions, and fingerprint stability. The slice records the per-statement inspection time on the largest fixture.
   - Docs: driver README, `docs/dialects-poc.md`.
7. **Execution: history, lock, apply, checkpoint and rollback.**
   - Files: `libs/mysql-driver/src/history.ts` (both tables) and `src/index.ts`.
   - Scope: the loop without resumption. A progress row fails with "resumption is not implemented".
   - Tests: the driver's native list of Decision 8 except the partial-failure tests, and `migrationConformance`.
   - Docs: driver README, `docs/dialects-poc.md` (native run time).
8. **Partial failure and resumption.**
   - Files: `libs/mysql-driver/src/progress.ts`, `src/index.ts` (resumption, guard-prefix cleanup and the test hook) and `src/history.ts`.
   - Tests: partial-failure tests 1–9 of Decision 8, and `progress.ts` unit tests.
   - Docs: driver README section "Partial failure and resumption" (messages, remedies, the residual case of Decision 3, and no abandonment).
9. **CLI connection and end-to-end.**
   - Files: `libs/cli/src/official-plugins.json` and its init tests, `apps/demo/package.json`, `apps/demo/tests/mysql.test.ts`, `apps/demo/tests/coexistence.test.ts`, `pnpm-lock.yaml`, and `docs/architecture.md` (one paragraph under "Migration execution" on implicit commits and resumption).
   - Tests: Decision 8's end-to-end sequence, and a check that `libs/cli/package.json` has no MySQL dependency.
10. **Closure.**
    - Files: `docs/roadmaps/dialects.md` (the implicit-commit item can be ticked; the first item still needs semantic resolution), `docs/architecture.md` ("Portable engine and dialect adapters").
    - Checks: the full `pnpm check` and native timings, plus greps confirming that:
      - `libs/core/src` contains no `mysql`, `charset` or `collation` token;
      - `libs/mysql/src` imports no client;
      - `libs/mysql` contains no `mariadb`;
      - `libs/cli` depends on no MySQL package.

If a slice does not fit, it returns `rescope` with the split point. The natural splits are inside slices 3 (charsets) and 8 (tests 6–9).

## Rejected alternatives

- **A `BEGIN`/`COMMIT` envelope**, as in PostgreSQL. MySQL commits before and after each DDL statement (fact 1), so the envelope would promise an atomicity that does not exist.
- **An `ExecutionResult.partial` member, or a `transactionalDdl` flag.** No consumer reads either (Decision 3). The CLI must not branch on migration strategy (invariant 7).
- **Resuming from a counter alone.** A lost progress update would re-run a committed statement, or skip one. The recorded state at each statement makes resumption check the database itself.
- **Automatic revert of a partial migration with its down script.** The down script inverts the complete migration, not a prefix.
- **One action per statement**, as in PostgreSQL. Every extra statement is an extra partial state. Grouping per table keeps each statement atomic and attributable.
- **Letting the server name `CHECK` and foreign-key constraints, or leaving foreign-key indexes implicit.** The names depend on creation history (`max + 1`, implicit indexes silently dropped), and a pure lowering could not drop them later.
- **Content-hash constraint names.** They would differ from a fresh database built from the formatted schema, and RENAME TABLE would rewrite them only when they carry the table prefix.
- **`CONVERT TO CHARACTER SET`.** It promotes `TEXT` types and converts columns that declare their own charset (fact 9).
- **`CREATE OR REPLACE VIEW` and `CREATE INDEX` in scripts.** They are outside the subset's codecs, and drop-and-create plus `ALTER TABLE … ADD INDEX` express the same changes.
- **ADR 0008's scratch-table guard, or `LOCK TABLES`.** A scratch table cannot keep data out until the separately committed drop. `LOCK TABLES` restricts every later statement of the session to the locked tables.
- **Checking the global `sql_mode` and refusing `ANSI_QUOTES`.** Setting the session mode makes the migration independent of server configuration without asking users to change it.
- **Introspecting every database on the server.** Other applications' databases would read as drift.
- **A predefined namespace or `emptyDatabaseSchema`.** See ADR 0009 Decision 6.
- **`adopt`, `compact` and `extract` now.** See Decision 7.

## Consequences

- **Core and CLI.** No core type or signature changes. The only core edit is the wording of `supportsDropGuards`'s doc comment. The CLI gains one `official-plugins.json` entry and no dependency or code path. ADR 0007's "Transactional DDL" row is closed: implicit commits stay inside the MySQL dialect and its driver.
- **Partial application is visible and resumable.** A failed MySQL migration leaves its committed prefix in place. The driver names the statement, records progress, resumes after the cause is fixed, and refuses `down` until the migration is complete. There is no abandonment command, and restoring a backup is the documented way back.
- **Lowering prevents predictable server refusals** with diagnostics, because a refusal after the first statement costs a partial migration.
- **Names.** Migrated and freshly created databases have identical constraint and index names. Removing or inserting an unnamed `CHECK` or foreign key can recreate later ones, with a warning. Users who want stable names declare them.
- **Run-time cost.** Each statement is followed by an `INFORMATION_SCHEMA` inspection and a progress update. The execution slice measures it.
- **Privileges.** The migration user needs `CREATE`, `ALTER`, `DROP`, `REFERENCES`, `INDEX` and `CREATE VIEW` on the connection's database and declared databases, `CREATE` for new databases, and `SELECT` on `INFORMATION_SCHEMA`. The driver README lists them.
- **DIA-08 extraction candidates** (named only):
  - the history and progress protocol, if a second implicit-commit engine (MariaDB, DIA-11) needs it;
  - the statement-level resumption rule;
  - the per-table action grouping.
- **Follow-ups:** MySQL semantic resolution and code generation, and the language service, as listed in ADR 0009.
