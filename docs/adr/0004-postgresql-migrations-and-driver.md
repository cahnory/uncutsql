# ADR 0004 — PostgreSQL migration lowering, transactional execution and driver package

**Accepted (DIA-05-1, 2026-11-30).** This ADR records the design decisions that DIA-05 needs before implementation starts. The [multi-dialect roadmap](../roadmaps/dialects.md#dia-05--postgresql-migration-lowering-and-execution) tracks implementation status. The decisions are based on the source at `1f72b38`, [ADR 0003](0003-postgresql-schema-subset.md) and the [integration-boundary audit](../dialects-audit.md#integration-boundaries). Paths are relative to the repository root. PostgreSQL behavior refers to the PostgreSQL 18 documentation (`ALTER TABLE`, `CREATE TABLE`, `DROP …`, "Explicit Locking — Advisory Locks", "System Catalogs" and the `pg_get_*def` functions) and to the pinned 18.7 server.

**Revised (DIA-05-9-a, 2026-11-30).** The first `generate` has no lock, so the CLI's empty baseline must be a model that the PostgreSQL dialect accepts. An empty PostgreSQL database always declares the predefined `public` namespace, so `{ tables: [] }` is refused. Core's `Dialect` gains one optional member, `emptyDatabaseSchema?: DatabaseSchema`, which the CLI uses as the migration baseline when there is no lock; the PostgreSQL dialect sets it to the public-only model (Decision 6). This replaces the open choice noted in the DIA-05-9 progress entry. The rejected alternative is to accept namespace-less empty models in the PostgreSQL dialect (Rejected alternatives). Core still names no dialect, and SQLite and fixture dialects are unchanged.

## Context

- **The contract.** `Dialect` (`libs/core/src/dialect.ts:9-37`) gives the dialect `lowerMigration(migration, before, after)` (`:21-25`), which returns an opaque `PhysicalPlan`, and `encodeMigration(plan)` (`:19`), which returns the complete migration text including its transaction envelope. `supportsDropGuards` is an optional flag (`:32`). `MigrationProcedure` is logical and unordered (`libs/core/src/migration.ts:9-28`). It has `Create/Drop/AlterNamespace` since DIA-04-3 (`:11-16`). `DatabaseMigration` carries the procedures and the `dropGuards` (`:29-32`). Down migrations are planned in core: `planDownMigration` swaps procedures, guards every added table and column (`:85-86`, `:118-120`), and refuses to invert a removed column or a `dataType` change (`:116-117`, `:130-132`). Table alterations are `TableAlteration` values (`libs/core/src/diff.ts:32-64`). `compareTable` reports added and removed columns with their position, `ColumnChanged` with `dataType`/`constraints` fields, `ColumnOrderChanged`, the whole before/after table constraint lists, options and index changes (`diff.ts:241-309`). `DropGuard` is `{ table, column? }` (`diff.ts:105-109`).
- **SQLite lowering.** SQLite refuses namespace procedures (`libs/sqlite/src/migration.ts:159-176`) and refuses foreign keys that still reference a removed or renamed table (`:201-217`). It drops tables children first and reports cycles (`:242-270`). Any alteration other than `ADD COLUMN` or an index change becomes a `RebuildTable` (`:292-334`, `libs/sqlite/src/rebuild.ts:127-167`). Each drop guard becomes a `CheckDrop` with a scratch `CHECK` table (`migration.ts:451-456`, encoded at `:481-496`). Operations are ordered guards → trigger, view and index drops → table work → index, view and trigger creates (`:457-458`). The envelope is `BEGIN;`/`BEGIN IMMEDIATE;` … `COMMIT;` (`:540-545`), with `PRAGMA foreign_keys=OFF/ON` around rebuilds (`:632-644`). Data-loss warnings are written as `-- WARNING:` lines (`:536-538`).
- **SQLite execution.** `@uncutsql/sqlite-driver` depends on core, the dialect and Effect (`libs/sqlite-driver/package.json:31-35`). History lives in `main."__uncutsql_migrations"` (`libs/sqlite-driver/src/index.ts:25-27`). `readHistory` validates the table's columns and the latest one or two rows, including `dialect = 'sqlite'` (`:86-175`, `:142`). Each iteration runs `PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;` (`:295`) and rechecks the checkpoint under that writer lock (`:299-318`). It refuses an untracked nonempty database (`:320-327`) and calls the consumer's `verifySchema` against the last snapshot (`:328`). It then executes the script body (`:352-354`), checks foreign keys (`:355-364`), verifies the desired model after the last file (`:374-376`), and records the inspected snapshot and commits in one step (`:377-380`). Live introspection parses the SQL stored in `sqlite_schema` with the dialect's own grammar (`:47-84`). This is exact because SQLite stores the declared text. `executeScriptBody` uses an authorizer to require exactly one `BEGIN`/`COMMIT` envelope (`libs/sqlite-driver/src/script.ts:20-27`) and to deny history access (`:57-62`). It splits statements with `prepare`/`sourceSQL` and `skipSqliteTrivia` (`:66-107`), and never executes the envelope itself. `adopt` replays a prefix in a scratch `:memory:` database (`index.ts:445-525`), and `compact` dumps rows and replays them (`compact.ts:42-106`). The executor exposes all six operations (`index.ts:527-536`).
- **CLI.** A dialect must export `name`, `parse`, `format`, `toDatabaseSchema`, `lowerMigration` and `encodeMigration`. A driver must export `dialect`, `apply` and `checkpoint` (`libs/cli/src/plugins.ts:15-20,50-62`). `renderUp` fails when guards are requested from a dialect without the flag (`libs/cli/src/workflow.ts:70-77`), and the review prompt offers `drop_if_empty` only when the flag is set (`libs/cli/src/prompts/generate.ts:19`). Down rendering degrades to `-- uncutsql-down unavailable:` (`workflow.ts:101-109`). `generate` records `dialect.name` in the lock (`libs/cli/src/generate.ts:274`). `apply`, `down`, `adopt` and `compact` read the lock with `executor.dialect` and reject a mismatch (`libs/cli/src/apply.ts:155,192`, `libs/cli/src/compact.ts:79`, `libs/cli/src/lock.ts:66-72`). `verifySchema` diffs two models and describes namespace drift too (`apply.ts:112-135`). Missing optional executor members already produce messages: "Driver does not support adoption" (`apply.ts:187-191`), "…compaction" (`compact.ts:80-84`) and "…schema extraction" (`libs/cli/src/commands/database.ts:142-144`). The database target is a free string (`commands/database.ts:15-20`). `official-plugins.json` lists only SQLite (`libs/cli/src/official-plugins.json:1-6`), and `init` offers that list (`libs/cli/src/prompts/init.ts:8,115-133`). The CLI depends on no dialect or driver ([audit Integration §2](../dialects-audit.md#2-cli-adapter-and-plugin-loading), `scripts/check-codegen-boundaries.ts:9`).
- **The PostgreSQL model being lowered.** Identities have no catalog, `schema` is the namespace, and `public` is always present with `postgresql:predefined` (`libs/postgresql/src/model/identity.ts:13-34`, ADR 0003 lines 318–322). Column constraints keep their declared placement, optional names, order and `Null` markers (`libs/postgresql/src/model/constraints.ts:98-136`). Table constraints are `Check`, `PrimaryKey`, `Unique` and `ForeignKey` (`:139-167`), and the allowed property sets are closed (`:189-206`). Expressions, index terms and view queries are AST values (`libs/postgresql/src/model/indexes.ts:35-41`, `libs/postgresql/src/model/views.ts:37-42`). Data types are `{ name, modifiers?, dimensions? }` with `format_type` names (`libs/postgresql/src/model/data-type.ts:15-19`). `fromDatabaseSchema` writes namespaces, then tables, each followed by its indexes, then views (`libs/postgresql/src/database.ts:483-487`). It writes foreign keys inline, so a table that references a later table fails natively. That is acceptable for a materialization helper but not for migrations. The per-object conversions `namespaceStatement`, `tableSyntax`, `indexSyntax` and `viewSyntax` (`database.ts:307-334,368-407`, `indexes.ts:73-103`, `views.ts:56-96`) already refuse values the subset cannot write.
- **Package boundaries and native tests.** The dialect may depend only on codec and core, and its `src` may not import `pg` or `embedded-postgres` (`scripts/check-codegen-boundaries.ts:13,88-97`). `pg` 8.23.1 and `embedded-postgres` 18.7.0-beta.19 are exact dev dependencies of the dialect (`libs/postgresql/package.json:41-46`). `tests/native/server.ts` starts one cluster per process, honors `UNCUTSQL_POSTGRES_URL` and `UNCUTSQL_POSTGRES=off` (`libs/postgresql/tests/native/server.ts:29-49,189-232`), and pins `server_version_num = 180007` (`:13`). `tests/native/catalog.ts` reads a catalog snapshot (`libs/postgresql/tests/native/catalog.ts:10-73`). Its column position is `attnum` (`:12`), which keeps gaps after `DROP COLUMN`. ADR 0003 assigns `src/dialect.ts`, the `dialect` export and the official-plugins entry to DIA-05 (line 33). It also assigns lowering, transactional DDL, dependency ordering, live introspection, drift detection and the driver package to DIA-05, which reuses `server.ts` until the driver has its own harness (line 365).

## Decision 1 — Physical plan and lowering per procedure

### Plan type

`libs/postgresql/src/migration/plan.ts` defines the plan. It is not serialized and never leaves the dialect, except through `encodeMigration`.

```ts
export interface MigrationPlan {
  readonly operations: readonly MigrationOperation[]; // already in execution order (Decision 2)
  readonly warnings: readonly MigrationWarning[];
}
export type MigrationOperation =
  | { readonly _tag: "LockTable"; readonly table: TableIdentity } // drop guards only
  | { readonly _tag: "CheckEmpty"; readonly table: TableIdentity; readonly column?: string }
  | { readonly _tag: "CreateSchema" | "DropSchema"; readonly name: string }
  | { readonly _tag: "CreateTable"; readonly definition: CreateTable } // no foreign keys, all constraints named
  | { readonly _tag: "DropTables"; readonly tables: readonly TableIdentity[] }
  | { readonly _tag: "RenameTable"; readonly table: TableIdentity; readonly target: string }
  | {
      readonly _tag: "AlterTable";
      readonly table: TableIdentity;
      readonly action: AlterTableAction;
    }
  | { readonly _tag: "CreateIndex"; readonly definition: CreateIndex }
  | { readonly _tag: "DropIndex"; readonly index: TableIdentity }
  | { readonly _tag: "CreateView"; readonly definition: CreateView }
  | { readonly _tag: "DropView"; readonly view: TableIdentity };
export type AlterTableAction =
  | { readonly _tag: "AddColumn"; readonly column: ColumnDefinition } // no REFERENCES
  | {
      readonly _tag: "DropColumn" | "DropDefault" | "SetNotNull" | "DropNotNull";
      readonly column: string;
    }
  | { readonly _tag: "DropIdentity" | "DropExpression"; readonly column: string }
  | { readonly _tag: "RenameColumn"; readonly column: string; readonly target: string }
  | {
      readonly _tag: "AlterColumnType";
      readonly column: string;
      readonly type: TypeName;
      readonly collation?: string;
    }
  | {
      readonly _tag: "SetDefault" | "SetExpression";
      readonly column: string;
      readonly expression: Expression;
    }
  | {
      readonly _tag: "AddIdentity";
      readonly column: string;
      readonly generation: Generation;
      readonly options: readonly SequenceOption[];
    }
  | {
      readonly _tag: "SetIdentity";
      readonly column: string;
      readonly generation?: Generation;
      readonly options: readonly SequenceOption[];
    }
  | { readonly _tag: "AddConstraint"; readonly constraint: TableConstraint } // always named
  | { readonly _tag: "DropConstraint"; readonly name: string }
  | { readonly _tag: "RenameConstraint"; readonly name: string; readonly target: string };
```

- Each operation encodes to exactly one statement, except `CheckEmpty` (Decision 4). One statement per `ALTER TABLE` action keeps errors attributable. Grouping actions to save table rewrites is a later optimization with no model impact.
- Payloads are ASTs of the dialect's own codecs, so names, types and expressions are written by the same encoders as `format` (ADR 0003 Decision 2). The assembly publishes the `columnDefinition`, `tableConstraint` and `typeName` codecs that `encodeMigration` needs. They already exist inside the `createTable` factory.
- Model values are converted with the per-object helpers of `fromDatabaseSchema` (Context), moved to `src/model/` where needed, so lowering refuses exactly what materialization refuses.
- `MigrationPlanError { diagnostics: MigrationDiagnostic[] }` mirrors SQLite's (`libs/sqlite/src/migration.ts:59-76`), with `{ code, message, table, column? }`. Every message names the object and the remedy. `MigrationWarning` has the codes `TableDataLoss`, `ColumnDataLoss`, `RowsMayFail` and `TypeConversion`, and is rendered as `-- WARNING:` lines.

### Constraint names are always explicit

PostgreSQL names unnamed constraints itself, and granular lowering must later address them by name (`DROP CONSTRAINT`, `RENAME CONSTRAINT`). Lowering therefore never lets the server choose:

- **Derived names.** `src/migration/names.ts` implements PostgreSQL 18's default naming for every constraint the model leaves unnamed: `<table>_pkey`, `<table>_<columns>_key`, `<table>_<columns>_fkey`, `<table>_<column>_check` when the expression reads exactly one distinct column, otherwise `<table>_check`, and `<table>_<column>_not_null`. PostgreSQL 18 records NOT NULL in `pg_constraint`, including the NOT NULL implied by `PRIMARY KEY` and identity columns. Column lists are joined with `_`. The rule includes `makeObjectName`'s truncation to 63 bytes on a UTF-8 character boundary. Lowering writes every derived name explicitly (`CONSTRAINT <derived> …`). A database built by migrations therefore has the same names as one built from the formatted schema.
- **No collision numbering.** PostgreSQL resolves a collision by appending a counter that depends on creation history. Lowering does not emulate it. If a derived name equals another constraint or relation name in the same namespace of the `after` model, lowering fails with `DerivedNameCollision` and asks for an explicit `CONSTRAINT name`.
- **The invariant.** For every unnamed constraint in a model, the live name equals its derived name. Renaming a table or a column changes derived names, and PostgreSQL does not rename constraints. Lowering therefore emits `RENAME CONSTRAINT old TO new` for each affected unnamed constraint. For `PRIMARY KEY` and `UNIQUE`, this renames the backing index too.
- **Identity sequences are not maintained.** Their names (`<table>_<column>_seq`) are server-chosen and absent from the model. PostgreSQL appends a counter on collision instead of failing, and the catalog fingerprint ignores them (Decision 5). Lowering diagnoses `ImplicitSequenceNameCollision` when a relation in the `after` model has the derived sequence name of an identity column in the same schema. A sequence left behind by an earlier rename can still collide with a relation created later. That case fails natively and atomically. It is a documented limit, not a silent one.

### Definitions are compared modulo renames

For each table, lowering builds the **physical constraint set**: the `Check`, `Unique`, `PrimaryKey` and `ForeignKey` entries of both column and table constraints, with resolved names. NOT NULL stays a column property (`SET`/`DROP NOT NULL`), and only its name goes through `RenameConstraint`. Column-level `REFERENCES` becomes a one-column foreign key, and omitted referenced columns are resolved to the target's primary key. Placement, declaration order and `Null` markers are dropped. The before set is matched to the after set by resolved name, after applying the migration's table and column renames. CHECK, index, default and generation expressions, and index predicates, are compared after rewriting column references through the same renames. The outcome per pair:

- equal definition and name: nothing;
- equal definition, different name: `RenameConstraint`;
- different definition: `DropConstraint` + `AddConstraint`;
- unmatched before entry: drop; unmatched after entry: add.

This avoids rewrites that only reflect a rename (for example `IndexChanged` after a column rename, or `SET EXPRESSION` on a stored generated column). It also treats moving a constraint between column and table level as no change. `canonicalDatabaseSchema` uses the same set (Decision 5).

### Lowering per procedure

- **`CreateNamespace`** → `CREATE SCHEMA name`. It is skipped for a namespace with `postgresql:predefined`, as `fromDatabaseSchema` does (`database.ts:323-333`). A catalog or an unknown option gives `UnsupportedNamespace`.
- **`DropNamespace`** → `DROP SCHEMA name`, `RESTRICT` by default. A predefined namespace gives `PredefinedNamespace`, because `public` cannot leave a PostgreSQL model.
- **`AlterNamespace`.** The only option is `postgresql:predefined`, and the key is the name, so any change gives `UnsupportedNamespaceChange`.
- **`CreateTable`** → `CreateTable` without foreign keys (added later, Decision 2). It is followed by one `CreateIndex` per model index. `IF NOT EXISTS` is never written, as in SQLite (`libs/sqlite/src/migration.ts:282`).
- **`DropTable`** → its views and foreign keys from surviving tables are handled by ordering (Decision 2). All dropped tables then go in one `DROP TABLE a, b, …` statement, so self-references and cycles among dropped tables need no special case (SQLite's `ForeignKeyCycle` does not apply). Each table gets a `TableDataLoss` warning. A surviving foreign key that still references a dropped table gives `RetainedForeignKey`, as in SQLite.
- **`RenameTable`** → `ALTER TABLE s.t RENAME TO u`, the derived-name renames, then its `changes` as for `AlterTable`. Core limits rename candidates to the same namespace (ADR 0003 line 306), so `SET SCHEMA` is never needed. A surviving foreign key or view that still uses the old name gives `RetainedForeignKey` or `ViewReferencesMissingRelation`.
- **`AlterTable`**, per `TableAlteration`:
  - `ColumnAdded` → `ADD COLUMN` with its non-foreign-key constraints and explicit names. If its `position` is not after every existing column, it gives `UnsupportedColumnPosition`: "PostgreSQL appends columns; declare `c` after the last existing column of `s.t`". A `NOT NULL` column without a default, identity or generation gets a `RowsMayFail` warning.
  - **Amendment (2026-12-07, data migrations DMG-10, maintainer; replaced 2026-12-08):** A column retyped through a `migrate` answer, and a column re-added by an enum type rebuild (ADR 0047 Decision 4), keeps its declared position. Up re-creates the table's tail the way down does ([ADR 0047 Decision 3](../adr/0047-migrate-answer-and-expand-fill-contract.md#decision-3--temporary-names), amended 2026-12-07), and down uses the tail re-creation of [ADR 0047 Decision 6](0047-migrate-answer-and-expand-fill-contract.md#decision-6--down). The only accepted reordering is a move of such columns.
  - `ColumnRemoved` → `DROP COLUMN` with a `ColumnDataLoss` warning. Indexes, constraints and views that use the column are dropped explicitly first (Decision 2), so the drop never relies on implicit cascading.
  - `ColumnRenamed` → `RENAME COLUMN`, the derived-name renames, then its `fields` as for `ColumnChanged`.
  - `ColumnChanged` with `dataType` → `ALTER COLUMN c TYPE t [COLLATE x]` without `USING`, which applies the assignment cast. It is lowered only when PostgreSQL 18 has an implicit or assignment cast between the canonical types, or the type name is the same and only modifiers change. Arrays follow their element types when the dimension count is unchanged. `src/migration/casts.ts` holds that table for the closed type list (ADR 0003 Decision 3). A native test asserts it equals `pg_cast`. Other pairs give `UnsupportedTypeChange`: "no assignment cast from text to integer; add a new column, copy the data outside uncutsql, then remove the old column". Narrowing changes get a `TypeConversion` warning. Retyping a column read by a generated column gives `GeneratedDependency`, because PostgreSQL refuses it.
  - `ColumnChanged` with `constraints`. The column-level properties are diffed by kind:
    - **Collate.** A change → `ALTER COLUMN TYPE <same type> COLLATE x`. Removal uses `COLLATE "default"`.
    - **NotNull.** Added → `SET NOT NULL` (`RowsMayFail` warning). Removed → `DROP NOT NULL`, unless a primary key or identity still implies it.
    - **Default.** Added or changed → `SET DEFAULT`. Removed → `DROP DEFAULT`.
    - **Identity.** Added → `SET NOT NULL` if needed, then `ADD GENERATED … AS IDENTITY (options)`, with a warning that existing values do not move the sequence. Removed → `DROP IDENTITY`, then `DROP NOT NULL` if the after model has no NOT NULL. Generation or options changed → `SET GENERATED …` and `SET START`/`INCREMENT`/`[NO] MINVALUE`/`[NO] MAXVALUE`/`CACHE`/`[NO] CYCLE`.
    - **Generated.** Expression changed → `SET EXPRESSION AS (expr)`. Removed from a `STORED` column → `DROP EXPRESSION`. Removed from a `VIRTUAL` column, added to an existing column, or a change between `STORED` and `VIRTUAL` gives `UnsupportedGeneratedChange`: "PostgreSQL cannot convert an existing column; add a new generated column at the end of the table".
    - **Check, Unique, PrimaryKey, References.** These go through the physical constraint set.
    - **Names.** `DEFAULT`, `NULL`, `GENERATED` and identity names are not stored by PostgreSQL, so changing only those names emits nothing.
  - `ColumnOrderChanged` gives `UnsupportedColumnOrder`: "PostgreSQL cannot reorder columns; keep the existing order". The only accepted reordering is the move of retyped and rebuilt columns to their declared position (see the amendment on `ColumnAdded`). In a down migration, the parent's column order is restored by re-creating the table's tail ([ADR 0047 Decision 6](0047-migrate-answer-and-expand-fill-contract.md#decision-6--down)).
  - `TableConstraintsChanged` → the physical constraint set. A new or changed `UNIQUE`, `PRIMARY KEY`, `CHECK` or `FOREIGN KEY` on existing rows gets no warning. It either succeeds or fails the transaction with the server's violation message.
  - `TableOptionsChanged` gives `UnsupportedTableOption`. A PostgreSQL model has no table options (`database.ts:390-394`).
  - `IndexAdded` → `CREATE INDEX`. `IndexRemoved` → `DROP INDEX s.i`. `IndexChanged` → drop and create, unless equal modulo renames. PostgreSQL has no `ALTER INDEX` for definitions, and an index rename is seen as removed plus added because the key is the name.
- **`CreateView`** → `CREATE VIEW`. **`DropView`** → `DROP VIEW`. **`ReplaceView`** → drop and create, never `CREATE OR REPLACE`, which only allows appending columns. Dependent views are recreated (Decision 2).
- **`CreateTrigger`, `DropTrigger`, `ReplaceTrigger`** give `UnsupportedTrigger`. The subset has no triggers (`database.ts:469-473`).
- **Reserved names.** Any relation, constraint or namespace whose name starts with `__uncutsql_` gives `ReservedName`. It is reserved for the history table and the drop guard (Decisions 4 and 5).

### Unsupported changes and their diagnostics

Invariant 10: each of these fails lowering with `MigrationPlanError` before any SQL is written.

| Code                            | Trigger                                                                                                                     | Remedy in the message                                                |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `UnsupportedColumnPosition`     | `ColumnAdded` before an existing column                                                                                     | Declare the column after the last existing column                    |
| `UnsupportedColumnOrder`        | `ColumnOrderChanged`                                                                                                        | Keep the existing column order                                       |
| `UnsupportedTypeChange`         | No implicit or assignment cast, a changed array dimension count, or a type or domain change PostgreSQL cannot make in place | Add a new column, copy data outside uncutsql, remove the old one     |
| `GeneratedDependency`           | Retyping a column read by a generated column                                                                                | Change the generated column first, in a separate migration           |
| `UnsupportedGeneratedChange`    | Making a column generated, switching `STORED`/`VIRTUAL`, removing generation from a `VIRTUAL` column                        | Add a new column at the end of the table                             |
| `DerivedNameCollision`          | A derived constraint name collides in its namespace                                                                         | Name the constraint explicitly                                       |
| `ImplicitSequenceNameCollision` | A relation takes an identity column's derived sequence name                                                                 | Rename the relation                                                  |
| `RetainedForeignKey`            | A foreign key references a dropped or renamed table                                                                         | Update `REFERENCES`, then refresh decisions with `--merge-decisions` |
| `ViewReferencesMissingRelation` | A view reads a relation absent from the `after` model                                                                       | Update the view query                                                |
| `ViewCycle`                     | Views read each other in a cycle                                                                                            | Break the cycle                                                      |
| `UnsupportedNamespace`          | A namespace with a catalog or unknown option                                                                                | Remove it (PostgreSQL has one catalog per connection)                |
| `PredefinedNamespace`           | Dropping `public`                                                                                                           | Keep `public`                                                        |
| `UnsupportedNamespaceChange`    | `AlterNamespace`                                                                                                            | Drop and recreate the namespace                                      |
| `UnsupportedTableOption`        | `TableOptionsChanged`                                                                                                       | Remove the option                                                    |
| `UnsupportedTrigger`            | Any trigger procedure                                                                                                       | Triggers are outside the PostgreSQL subset                           |
| `ReservedName`                  | A name starting with `__uncutsql_`                                                                                          | Rename the object                                                    |

Model values that the subset cannot write keep failing with `EncodeError` from the shared conversion helpers.

## Decision 2 — Dependency ordering

`lowerMigration` returns operations in this order. Each phase only depends on the phases before it:

1. **Guards.** `LockTable` for every guarded table, then `CheckEmpty` (Decision 4), evaluated on the before state, as SQLite does (`libs/sqlite/src/migration.ts:451-457`).
2. **Create namespaces**, so that every later object can be placed.
3. **Drop affected views**, dependents first. A view is affected when it is dropped or replaced, or when it reads, directly or through other views, a relation that the migration drops, renames, retypes, drops a column of, or renames a column of. That conservative closure covers every case where PostgreSQL refuses (`ALTER COLUMN TYPE` and `DROP COLUMN` under a view) and every case where the model's query text would no longer resolve. The view graph comes from the FROM references of the model queries, which are always schema-qualified (`views.ts:17-34`).
4. **Drop indexes** that are removed, changed, or on a column that is dropped.
5. **Drop foreign keys** that are removed or changed, that reference a key being dropped or changed, that use a retyped column on either side, or that come from a surviving table and point at a dropped table. A foreign key depends on the referenced unique index, so this phase precedes phase 6.
6. **Drop other constraints** (`CHECK`, `UNIQUE`, `PRIMARY KEY`) that are removed or changed.
7. **Drop tables**, in one `DropTables` statement.
8. **Renames.** Tables, then columns, then the derived-name `RenameConstraint`s.
9. **Column work on surviving tables**, per table in model order: `DropColumn`, then `AddColumn` in position order, then `AlterColumnType`, collation, `NOT NULL`, default, identity and generation actions. Identity ordering: `SET NOT NULL` before `ADD IDENTITY`, and `DROP IDENTITY` before `DROP NOT NULL`. Identity columns replace standalone sequences, as in ADR 0003. A sequence is owned by its column and follows it, so no sequence operation exists.
10. **Create tables**, in model order, without foreign keys.
11. **Add constraints.** First the non-foreign-key constraints of existing tables, then every foreign key: from created tables, added, changed or temporarily dropped. All referenced keys exist by then, so creation order between tables never matters.
12. **Create indexes**, then **create views**, dependencies first, including every view dropped in phase 3 that the `after` model still has. The view graph is checked for `ViewReferencesMissingRelation` and `ViewCycle`.
13. **Drop namespaces**, after every object they contained.

No statement uses `CASCADE`. Every drop is `RESTRICT`, PostgreSQL's default. An unknown dependent, which can only come from drift, makes the migration fail atomically instead of silently dropping it.

## Decision 3 — Transaction envelope and script protocol

**`encodeMigration` output.** An empty plan encodes to `""`. Otherwise:

```sql
-- WARNING: Dropping table public.audit removes all its data.
BEGIN;
CREATE SCHEMA app;
CREATE TABLE app.account (id bigint CONSTRAINT account_id_not_null NOT NULL GENERATED ALWAYS AS IDENTITY, …, CONSTRAINT account_pkey PRIMARY KEY (id));
ALTER TABLE app.account ADD CONSTRAINT account_owner_fkey FOREIGN KEY (owner) REFERENCES app.person (id);
COMMIT;
```

- Every name is schema-qualified, with the dialect's bare-or-quoted identifier encoding.
- Every statement used is allowed inside a transaction block. The plan never contains `CONCURRENTLY`, `VACUUM`, `CREATE DATABASE` or other non-transactional commands, so the whole migration is one transaction. PostgreSQL DDL is transactional: no implicit commit exists (unlike SQLite's `PRAGMA foreign_keys` boundary), and a failing statement rolls back all of it.
- No `SET`, `RESET`, `DO`, function body or dollar-quoted string is emitted.
- Down migrations use the same encoder through the CLI's existing `planDownMigration` → `lowerMigration(down, after, before)` path (`libs/cli/src/workflow.ts:101-126`).

**What the driver checks before executing anything** (`libs/postgresql-driver/src/script.ts`). This mirrors `executeScriptBody`, without an authorizer, which PostgreSQL clients do not have:

1. **Split** the whole text with a scanner built on `skipPostgresTrivia` from `@uncutsql/postgresql/tokens` (nested block comments). It recognizes `'…'`, `E'…'`, `"…"` and dollar-quoted strings, so it splits correctly around forms the server accepts outside our grammar (ADR 0003 Decision 2). An unterminated token is an error.
2. **Envelope.** The first statement is exactly `BEGIN`, the last is exactly `COMMIT`, and nothing but trivia surrounds them. The envelope is recognized and never executed. The driver owns the real transaction, as the SQLite driver does (`libs/sqlite-driver/src/script.ts:86-97`).
3. **Allowlist** by leading key words. Allowed: `CREATE SCHEMA`, `CREATE TABLE`, `CREATE [UNIQUE] INDEX` without `CONCURRENTLY`, `CREATE VIEW`, `DROP SCHEMA`, `DROP TABLE`, `DROP INDEX` without `CONCURRENTLY`, `DROP VIEW`, `ALTER TABLE`, `LOCK TABLE`, and the drop-guard forms of Decision 4. Everything else is refused, including transaction control, savepoints, `SET`/`RESET`, `DO`, `COPY`, `CALL`, `GRANT` and other `CREATE`/`ALTER` objects.
4. **Reserved names.** No identifier token is `__uncutsql_migrations`, and no other `__uncutsql_` identifier appears outside the guard forms.
5. **Execution.** Body statements run one at a time, so an error names its statement number and an excerpt. After the body, the driver checks that its session's temporary schema is empty, as SQLite checks `temp` (`libs/sqlite-driver/src/index.ts:64-71`).

As for SQLite, this protocol targets trusted, checksummed, generated migrations. It is not a sandbox for arbitrary SQL.

## Decision 4 — Drop guards are supported

`dialect.supportsDropGuards = true`, so the CLI offers `drop_if_empty` for PostgreSQL as for SQLite (`libs/cli/src/prompts/generate.ts:19`, `libs/cli/src/workflow.ts:70-77`). For each `DropGuard`, lowering emits a `LockTable` and a `CheckEmpty` in phase 1:

```sql
LOCK TABLE public.audit IN ACCESS EXCLUSIVE MODE;
CREATE TEMPORARY TABLE "__uncutsql_drop_guard" (reason text NOT NULL, violation integer NOT NULL CHECK (violation = 0)) ON COMMIT DROP;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.audit contains data', 1 FROM public.audit LIMIT 1;
INSERT INTO pg_temp."__uncutsql_drop_guard" (reason, violation) SELECT 'drop_if_empty: public.audit.note contains data', 1 FROM public.audit WHERE note IS NOT NULL LIMIT 1;
DROP TABLE pg_temp."__uncutsql_drop_guard";
```

- **The lock comes first.** Otherwise, under `READ COMMITTED`, a row committed between the check and the `DROP` would be lost. SQLite gets the same guarantee from `BEGIN IMMEDIATE` (`libs/sqlite/src/migration.ts:540-542`).
- **The message is in the failing row.** On data, PostgreSQL's check-violation error reports the failing row in `DETAIL`, so the reason keeps its full length. A constraint name would be truncated to 63 bytes. The driver includes `DETAIL` in its error.
- **Why not plpgsql.** A `DO … RAISE` block was rejected because it needs plpgsql and a procedural body. The temporary-table check mirrors SQLite's `CheckDrop` pattern (`libs/sqlite/src/migration.ts:481-496`) with plain SQL. Temporary tables need only the `TEMP` privilege, which PostgreSQL grants to `PUBLIC` by default.
- **Driver allowlist.** The guard forms are allowed only with this exact table name: `CREATE TEMPORARY TABLE "__uncutsql_drop_guard"`, `INSERT INTO pg_temp."__uncutsql_drop_guard"` and `DROP TABLE pg_temp."__uncutsql_drop_guard"`.

## Decision 5 — The driver package

### Package

- **Name and location.** `@uncutsql/postgresql-driver` in `libs/postgresql-driver`. The manifest mirrors `libs/sqlite-driver/package.json`.
- **Dependencies.** `@uncutsql/core` and `@uncutsql/postgresql` (`workspace:*`), `effect` 4.1.4 and `pg` at the exact version `8.23.1`, the version the dialect's tests already pin. `devDependencies`: `@types/pg` 8.23.1 and `tsdown`. The public API exposes no `pg` type, so the types stay a dev dependency.
- **Boundaries.** `scripts/check-codegen-boundaries.ts` gains `"postgresql-driver": ["core", "postgresql"]`, so any SQLite import or CLI dependency is a lint error. Dependencies point driver → dialect → codec/core, and the dialect never imports the driver (invariant 8; the existing `src` ban stays).
- **Exports.** `"."` holds `executor`, `applyMigrations`, `rollbackMigration` and `PostgresExecutionError` (`{ message, migrationId?, appliedIds? }`, as `SqliteExecutionError`, `libs/sqlite-driver/src/index.ts:20-24`).
- **Source layout.**
  - `src/index.ts`: the executor and the loop;
  - `src/connection.ts`: target parsing, session setup and redaction;
  - `src/script.ts`: Decision 3;
  - `src/history.ts`;
  - `src/catalog.ts`: the fingerprint;
  - `src/inspect.ts`: the live model.

### Connection configuration

- **The target.** `apply <target>` takes a `postgres://` or `postgresql://` URI, parsed by `pg`'s connection-string support. That includes `?host=/socket/dir` for Unix sockets, `sslmode` and libpq `options`. Other targets are refused: "expected a postgres:// or postgresql:// URL".
- **Credentials.** A password may be omitted from the URI and supplied through `PGPASSWORD` or `~/.pgpass`, which `pg` reads. The README recommends this so that passwords stay out of shell history. Every driver error redacts the password from the target.
- **Session setup.** One `pg.Client` per call, no pool. Each migration transaction sets these with `SET LOCAL`:
  - `search_path = public`. This is ADR 0003's assumption (line 106); `pg_catalog` stays implicitly first.
  - `standard_conforming_strings = on` (ADR 0003 Decision 2).
  - `lock_timeout = '5s'` when the session value is `0`. This mirrors the SQLite driver's 5000 ms busy timeout (`libs/sqlite-driver/src/index.ts:279-282`), and a value set through the URI's `options` is kept.
  - `client_encoding` is `UTF8`.
- **Server version.** The driver refuses a server whose `server_version_num` is not `18xxxx`: "@uncutsql/postgresql targets PostgreSQL 18". The subset relies on PostgreSQL 18 behavior (`VIRTUAL` default, catalogued NOT NULL). Version ranges belong to DIA-07.

### History table

`public."__uncutsql_migrations"`, the counterpart of SQLite's `main."__uncutsql_migrations"`. `public` always exists in a PostgreSQL model, and a dedicated schema would need `CREATE` on the database and appear as a user namespace.

```sql
CREATE TABLE public."__uncutsql_migrations" (
  id integer CONSTRAINT "__uncutsql_migrations_pkey" PRIMARY KEY CHECK (id > 0),
  sha256 text NOT NULL,
  dialect text NOT NULL,              -- 'postgresql'
  format_version integer NOT NULL,    -- 1
  database_json text NOT NULL,        -- canonical live model (below)
  catalog_json text NOT NULL,         -- catalog fingerprint (below)
  server_version_num integer NOT NULL,
  applied_at timestamptz NOT NULL
);
```

- The table is created in the first migration transaction, after the lock.
- `readHistory` validates its columns from `pg_attribute`, as SQLite validates `table_xinfo` (`libs/sqlite-driver/src/index.ts:104-123`). It reads the latest row for apply and the latest two for rollback, and validates IDs, checksums, `dialect = 'postgresql'` and the format version.
- `text` rather than `jsonb` keeps the stored JSON byte-exact.
- Introspection excludes the table, its constraints and its index.

### Locking

Each migration transaction starts with `BEGIN ISOLATION LEVEL READ COMMITTED` and `SELECT pg_advisory_xact_lock(8461810105991786860)`. The key is the 64-bit value whose bytes spell `uncutsql`, `0x756E63757473716C`.

- PostgreSQL scopes advisory locks to the current database, so different databases never contend.
- The lock is released with the transaction, so a crash cannot leave it held.
- `lock_timeout` bounds the wait.

**Amended (2026-12-04, SCR-15-1)** by [ADR 0039](0039-migration-lock-wait.md): `apply` and `down` wait for the migration lock until it is released. `lock_timeout` bounds table-lock waits only (and `adopt`'s wait for the migration lock).

The lock serializes uncutsql processes, including the creation of the history table. The checkpoint read by the CLI is rechecked under it, as the executor contract requires (`libs/core/src/executor.ts:41-43`). DDL concurrency with applications is left to PostgreSQL's own table locks, bounded by the same timeout. A table lock on the history table alone was rejected, because it cannot serialize the table's creation.

### Live introspection: catalogs read directly into a canonical model

Reading the live schema back through `fromDatabaseSchema`/`parse` was rejected. PostgreSQL does not store the declared text. Its deparsers emit forms outside the subset: `pg_get_indexdef` writes `USING btree`, `pg_get_constraintdef` turns `IN (…)` into `= ANY (ARRAY[…])` and adds `::text` casts, and `pg_get_viewdef` qualifies and aliases columns. A declared model also keeps placement, order, optional names and `Null` markers that the catalog erases. No reconstruction of the declared model can be exact, so the driver compares two derived forms instead:

1. **Canonical model.** The dialect exports `canonicalDatabaseSchema(model): Effect<DatabaseSchema, EncodeError | MigrationPlanError>` (`src/migration/canonical.ts`). It is pure and has no driver. It keeps every fact the catalog states unambiguously and drops what it cannot:
   - namespaces as declared, sorted;
   - tables sorted by identity, with columns in order;
   - column data types as in the model;
   - per column, in a fixed order: `Collate` (unless `default`), `NotNull` (explicit or implied by a primary key or identity), `Default` (presence only), `Identity` (generation and options, with the type's defaults removed) and `Generated` (storage only);
   - the physical constraint set of Decision 1 as table constraints sorted by resolved name, with `Check` reduced to its name;
   - indexes sorted by name, with each term reduced to its column, or to `{ expression: null }`, plus order, nulls and collation, and `where` reduced to `true` or `null`;
   - views reduced to their identity and name, with `query: null`.

   `src/inspect.ts` reads `pg_namespace`, `pg_class`, `pg_attribute`, `pg_attrdef`, `pg_constraint`, `pg_index`, `pg_sequence` and `pg_collation` into exactly that shape. It parses `format_type` against the closed type list. Canonical models are for comparison only, and `fromDatabaseSchema` refuses them.

2. **Catalog fingerprint.** `src/catalog.ts` runs the query set of `libs/postgresql/tests/native/catalog.ts`, moved into the driver as runtime code and extended:
   - `search_path` is set to `pg_catalog` while it runs, so deparsed names are always qualified the same way;
   - positions are ordinal instead of `attnum`;
   - the history table and the session's temporary schema are excluded;
   - names of implicit identity sequences are left out.

   The fingerprint covers what the canonical model drops: expressions, view definitions and every constraint name, including server-named NOT NULL constraints.

**Unsupported live objects** fail introspection with "Unsupported live schema object <kind> <schema.name>", as SQLite does (`libs/sqlite-driver/src/index.ts:50-63`). This covers, in user namespaces:

- relations other than ordinary tables, views, indexes and identity-owned sequences;
- non-internal triggers and rules other than view rules;
- policies or row-level security, inheritance or partitioning (amended: the driver reads inheritance and partitioning since [ADR 0056](0056-postgresql-tables.md) Decisions 4.6 and 5.11);
- user functions, types and domains (amended: the driver reads composite, range and shell types, domains and collations since [ADR 0057](0057-postgresql-types-and-expressions.md) Decision 5.10; base types stay refused).

Ownership, grants and comments are outside the model and ignored.

**Verification per stage.**

- **`applied`**: `verifySchema(liveCanonical, row.database_json, "applied")`, then exact equality of the live fingerprint with `row.catalog_json`. A fingerprint-only difference fails with "Database catalog differs from the last applied migration: <changed entries>". It names the catalog entries and mentions a server upgrade when `server_version_num` differs.
- **`desired`**: `verifySchema(liveCanonical, canonicalDatabaseSchema(desired), "desired")`. The CLI's messages ("Database schema differs from the generation lock: …") therefore stay meaningful and describe tables, columns, constraints, indexes, views and namespaces. Expression-level fidelity of lowering is guaranteed by the native oracle (Decision 7), not rechecked at run time.
- **Rollback of migration 1**: compares against the empty canonical model (`public` only) and the fingerprint of an empty database.

Exact run-time verification of the desired model by materializing it was rejected for DIA-05. Materializing it in a scratch database needs `CREATEDB`. Materializing it in renamed scratch namespaces inside the transaction needs schema remapping inside expressions and text substitution in deparsed output. Either can be revisited later without changing the history format, since `catalog_json` is already recorded.

### Execution loop and executor operations

`apply` and `rollback` follow `runMigrations` (`libs/sqlite-driver/src/index.ts:216-413`) step for step:

1. Validate IDs and checksums, and refuse a `desired` model with reserved names.
2. Connect, then for each iteration: `BEGIN`, `SET LOCAL`, the advisory lock, then create or validate history and recheck the checkpoint.
3. Inspect. With no history, refuse a database that has any user namespace other than `public` or any user relation: "Refusing to apply to a nonempty database without migration history; apply to an empty database (adopt is not available for PostgreSQL yet)".
4. Verify the `applied` stage.
5. If no migration is pending, verify `desired` and commit.
6. Otherwise check and execute the script (Decision 3), inspect again, and verify `desired` after the last file or the previous snapshot for rollback.
7. Insert or delete the history row with the canonical model and fingerprint, then `COMMIT`.

Cleanup rolls back any open transaction and ends the client. Earlier files stay committed when a later one fails, and the error lists them, as in SQLite.

| Operation    | DIA-05       | Reason                                                                                                                                                                                                                        |
| ------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apply`      | In scope     | Roadmap item 3                                                                                                                                                                                                                |
| `checkpoint` | In scope     | Read-only, no lock. A missing history table is `{ id: 0, sha256: null }`, as in SQLite (`libs/sqlite-driver/src/index.ts:177-197`)                                                                                            |
| `rollback`   | In scope     | Same loop with down SQL                                                                                                                                                                                                       |
| `adopt`      | Not exported | Replaying a prefix needs an empty scratch database (`CREATEDB`), and intermediate snapshots cannot be read back from the catalog. The CLI reports "Driver does not support adoption" (`libs/cli/src/apply.ts:187-191`)        |
| `compact`    | Not exported | Needs a data dump (`COPY`) and a restore check. The CLI reports "Driver does not support compaction" (`libs/cli/src/compact.ts:80-84`)                                                                                        |
| `extract`    | Not exported | The canonical model has no expressions, and deparsed text is outside the subset, so no schema file can be produced. The CLI reports "Driver does not support schema extraction" (`libs/cli/src/commands/database.ts:142-144`) |

The three omitted operations are follow-up candidates. Leaving them out of the executor record uses the CLI's existing diagnostics and needs no CLI change.

## Decision 6 — CLI connection

- **Dialect record.** `libs/postgresql/src/dialect.ts` exports `dialect: Dialect<readonly Statement[], MigrationPlan, ParseError | EncodeError | SchemaDiffError | MigrationPlanError>` with:
  - `name: "postgresql"`;
  - `parse` and `format` over the schema document with trivia (`libs/postgresql/src/database.ts:451`);
  - `combineSchemas: (parts) => parts.flat()`, which keeps source order, which namespace declaration relies on;
  - `toDatabaseSchema`, `lowerMigration` and `encodeMigration`;
  - `emptyDatabaseSchema` (see Empty baseline below);
  - `supportsDropGuards: true`.

  It has no `resolveSemanticSchema`, which is DIA-06. `src/index.ts` adds `dialect`, `lowerMigration`, `encodeMigration`, `canonicalDatabaseSchema` and the plan, diagnostic and warning types. As ADR 0003 line 33 requires, the record is exported only once lowering is complete (slice 5).

- **Empty baseline.** `Dialect` (`libs/core/src/dialect.ts`) gains the optional readonly member `emptyDatabaseSchema?: DatabaseSchema`, documented as "the model of an empty database, used as the migration baseline before the first migration; defaults to `{ tables: [] }`". When there is no lock, the CLI's `readBaseline` (`libs/cli/src/generate.ts:132-160`, line 145) uses `dialect.emptyDatabaseSchema ?? { tables: [] }` and validates it with core's `decodeDatabaseSchema`. A malformed value fails with a `GenerationError` that names the dialect. The default stays in the CLI, so `libs/core/src` still contains no `postgres`, `pg_` or `public` token. The PostgreSQL `dialect` record sets the value to the public-only model `{ namespaces: [{ identity: { name: "public" }, name: "public", options: { "postgresql:predefined": true } }], tables: [] }`, which must deep-equal `toDatabaseSchema(parse(""))` (the same value as `emptySchema` in `libs/postgresql-driver/src/history.ts:46-51`). Consequences: migration 1's diff against this baseline contains no namespace procedure for `public`, so its down migration is valid. SQLite and fixture dialects do not set the field and behave as before. The plugin loader (`libs/cli/src/plugins.ts`) does not require the member.
- **Driver record.** `executor: MigrationExecutor<PostgresExecutionError> = { apply, checkpoint, rollback, dialect: "postgresql" }`.
- **Lock dialect string.** `"postgresql"` is used in three places: `dialect.name` (written to the lock by `libs/cli/src/generate.ts:274`), `executor.dialect` (checked by `libs/cli/src/lock.ts:66-72`) and the history `dialect` column.
- **`official-plugins.json`** gains `{ "dialect": "@uncutsql/postgresql", "drivers": ["@uncutsql/postgresql-driver"] }`. `init` offers it without code changes (`libs/cli/src/prompts/init.ts:115-133`). Only its tests change, to expect the second entry.
- **No new CLI dependencies.** `libs/cli/package.json` gains no dependency, and the boundary list `cli: ["codec", "core"]` stays. The CLI's only code change for PostgreSQL is the baseline default in `readBaseline` (Empty baseline). The workflow, lock format (version 2), decisions, down rendering and messages are unchanged. Adapter selection (`dialect`/`driver` in the configuration) and the target string are the only differences from SQLite. The command examples (`project.sqlite`) stay generic examples.

## Decision 7 — Native test plan

**Harness reuse.** `libs/postgresql/tests/native/server.ts` stays where it is and gains `url(database)`, a `postgresql://` URI for the cluster's socket or the external server. The dialect's development `exports` gain `"./native-testing": "./tests/native/server.ts"`. `publishConfig.exports` does not list it, and `files` is `dist` only, so it is never published. Workspace consumers get it from `@uncutsql/postgresql`, a dependency they already have:

- the driver's tests, through the allowed `postgresql` dependency;
- the demo app's end-to-end test.

It keeps resolving `pg` and `embedded-postgres` from `libs/postgresql`. Moving it to a shared test package is left to DIA-08 (ADR 0003 line 365). Every native file keeps one cluster per process, asserts `server_version_num = 180007` first, and honors `UNCUTSQL_POSTGRES_URL` and `UNCUTSQL_POSTGRES=off`, without skipping silently (ADR 0003 Decision 6).

**Dialect lowering oracle** (`libs/postgresql/tests/native.test.ts`, with the cases in `tests/native/migrations.ts` so that one cluster serves the file):

1. **Corpus migrations.** For every valid schema fixture, the oracle lowers empty (`public` only) → fixture. It executes the script, and the catalog snapshot must equal a fresh database built from the fixture. Fixture → empty must give the empty snapshot.
2. **Pair cases.** Cases live in `tests/fixtures/migrations/<case>/` with `before.sql`, `after.sql`, an optional `decisions.json`, `seed.sql` and `check.sql`, and a golden `expected.sql`. For each case:
   - the up script turns the seeded before database into the fresh after snapshot, and `check.sql` confirms data survived;
   - when `planDownMigration` yields a down, it restores the before snapshot;
   - the encoded SQL equals `expected.sql`, kept for review.
3. **Derived names.** For every valid fixture, the constraint names PostgreSQL assigns in a fresh database equal `names.ts`'s derived names. This includes truncated multibyte names and the NOT NULL constraints implied by primary keys and identity columns.
4. **Cast table.** `casts.ts` equals `pg_cast` (contexts `i` and `a`) restricted to the closed type list.
5. **Canonical form.** `canonicalDatabaseSchema(toDatabaseSchema(fixture))` is stable under JSON restoration. Native equality with the driver's live model is checked in the driver's tests.

`tests/native/catalog.ts` switches column positions to ordinals (Context), so that a migrated table with a dropped column compares equal to a fresh one.

**Non-native dialect tests** (`tests/migration.test.ts`):

- every diagnostic code of Decision 1 has an `unsupported/<case>` fixture;
- every phase of Decision 2 has an ordering assertion;
- an empty plan encodes to `""`;
- warnings are rendered.

**Driver tests** (`libs/postgresql-driver/tests/`):

- **Without a server.** Script splitting (strings, `E''`, dollar quotes, nested comments), envelope and allowlist refusals, reserved names, URI parsing and password redaction.
- **Native, in one file `native.test.ts`:**
  - the canonical live model of every valid fixture database equals `canonicalDatabaseSchema(toDatabaseSchema(fixture))`;
  - unsupported live objects are refused;
  - history is created, validated and rejected when malformed;
  - apply, resume and no-op;
  - a failing statement rolls back its whole migration, and earlier ones stay committed;
  - rollback;
  - drift: a structural change is reported through `verifySchema`, and an expression-only change through the fingerprint;
  - an untracked nonempty database is refused;
  - two concurrent `apply` calls on one database record each migration once, under the advisory lock;
  - `lock_timeout` expires against a held table lock;
  - drop guards abort on data with the `DETAIL` reason.

**CLI end-to-end** (`apps/demo/tests/postgresql.test.ts`). `apps/demo` gains dev dependencies on `@uncutsql/postgresql` and `@uncutsql/postgresql-driver`. The test runs the same command sequence as `apps/demo/tests/apply.test.ts`, with the PostgreSQL dialect and driver selected in `uncutsql.config.json` and a URI target. That sequence is: `generate`, `apply`, `generate` again with an alteration, `apply`, drift outside migrations then a failing `apply`, and `down`. It also checks that `adopt`, `compact` and `extract` report the CLI's "does not support" messages. This is the roadmap's acceptance: generated migrations run against native PostgreSQL, with the same workflow apart from adapter selection.

## Decision 8 — Implementation slices

Each slice fits one session and ends with `pnpm check` green. It updates the DIA-05 roadmap status, and the package README checklists once the driver exists. Paths are relative to the repository root.

1. **DIA-05-2 — Derived names and canonical form.**
   - Files: `libs/postgresql/src/migration/names.ts` (derived names and `makeObjectName` truncation) and `src/migration/canonical.ts` (physical constraint set and `canonicalDatabaseSchema`). The model helpers `tableSyntax`/`namespaceStatement` move from `src/database.ts` to `src/model/` where lowering needs them. Also `src/index.ts`, `tests/native/catalog.ts` (ordinal positions) and `tests/native.test.ts`.
   - Tests: `tests/names.test.ts` and `tests/canonical.test.ts` (placement, order, `Null`, implied NOT NULL, identity defaults, modulo-rename comparison helpers), plus native item 3 of Decision 7.
2. **DIA-05-3 — Plan, encoder and whole-object lowering.**
   - Files: `src/migration/plan.ts`, `lower.ts` and `encode.ts`. The assembly publishes `columnDefinition`, `tableConstraint` and `typeName`.
   - Scope: namespaces, `CreateTable` with deferred foreign keys, `DropTables`, indexes, views (create, drop, replace, dependency closure) and the phases of Decision 2 for these operations. Also the envelope, warnings, `MigrationPlanError`, the namespace, trigger, option and reserved-name diagnostics, and `RetainedForeignKey`/`ViewReferencesMissingRelation`/`ViewCycle`. `AlterTable` changes fail with a temporary `UnsupportedAlteration` diagnostic. The `dialect` record is not exported yet.
   - Tests: `tests/migration.test.ts`, plus native items 1 and 2 of Decision 7 for create and drop cases.
3. **DIA-05-4 — Columns and renames.**
   - Files: `src/migration/lower.ts` and `encode.ts`, and `src/migration/casts.ts`.
   - Scope: `RenameTable`; `ColumnAdded`/`Removed`/`Renamed`; type and collation changes with the cast table; defaults and NOT NULL; derived-name renames; views affected by column changes; and the position, order, type and generated-dependency diagnostics.
   - Tests: pair cases with seeded data and down migrations, plus native item 4.
4. **DIA-05-5 — Constraints, identity, generated columns, drop guards; `dialect` export.**
   - Files: `src/migration/*`, `src/dialect.ts` and `src/index.ts`.
   - Scope: the physical-constraint diff with foreign-key phases 5 and 11, identity add, drop and set, generated set and drop expression, `CheckEmpty`/`LockTable`, the remaining diagnostics, and `supportsDropGuards: true`.
   - Tests: pair cases for every `ColumnChanged` constraint kind and `TableConstraintsChanged`, guard success and abort natively, and `tests/package.test.ts` asserting the `dialect` record's members and the unchanged dependency list.
5. **DIA-05-6 — Driver scaffold, connection and script protocol.**
   - Files: `libs/postgresql-driver/` (`package.json`, `tsconfig.json`, `tsdown.config.ts`, `README.md`, `src/index.ts`, `src/connection.ts`, `src/script.ts`), `scripts/check-codegen-boundaries.ts`, `pnpm-lock.yaml`, and `libs/postgresql/package.json` with `tests/native/server.ts` (`./native-testing` entry, `url()`).
   - Tests: non-native script and connection tests, and a package test asserting the dependencies and that `pg` is absent from `@uncutsql/postgresql`'s runtime dependencies.
6. **DIA-05-7 — Live introspection and fingerprint.**
   - Files: `libs/postgresql-driver/src/catalog.ts` and `src/inspect.ts`.
   - Tests: native canonical equality for every valid fixture, unsupported live objects, exclusions, and fingerprint stability across two identical databases and after a no-op transaction.
7. **DIA-05-8 — Execution.**
   - Files: `libs/postgresql-driver/src/history.ts` and `src/index.ts` (`apply`, `checkpoint`, `rollback`, `executor`).
   - Tests: the native driver list of Decision 7. The slice records the run time of the driver's native file.
8. **DIA-05-9 — CLI connection and end-to-end.** Split into DIA-05-9-b (core, CLI and the dialect field) and DIA-05-9-c (end-to-end), after the revision in Decision 6 (Empty baseline).
   - Files: `libs/cli/src/official-plugins.json` and its init tests, `libs/core/src/dialect.ts` (`emptyDatabaseSchema`), `libs/cli/src/generate.ts` (`readBaseline` default), `libs/postgresql/src/dialect.ts` (the public-only value), `apps/demo/package.json`, `apps/demo/tests/postgresql.test.ts`, `pnpm-lock.yaml`, the driver README, and `docs/architecture.md` (one paragraph under "Migration execution").
   - Tests: the end-to-end sequence of Decision 7, and a check that `libs/cli/package.json` still has no PostgreSQL dependency.
9. **DIA-05-10 — Closure.**
   - Files: `docs/roadmaps/dialects.md` (ticks and Outcome) and `docs/architecture.md` ("Portable engine and dialect adapters" and "Plugin loading and package independence").
   - Checks: the full `pnpm check` and the native timings. Greps confirm that `libs/core/src` contains no `postgres`, `pg_` or `public` token, that `libs/postgresql/src` imports no `pg`, and that `libs/cli` depends on no PostgreSQL package.

If a slice does not fit, it returns `rescope` with the split point. The natural splits are inside slices 3 and 5 (views, and constraints).

## Rejected alternatives

- **Table rebuilds, as in SQLite**, for changes that `ALTER` cannot express. Copying into a new table breaks object identifiers that views, foreign keys, grants and identity sequences depend on. It also needs `ACCESS EXCLUSIVE` for a full copy and data-dependent column mapping. Such changes are diagnostics instead (Decision 1), and a rebuild strategy can come later as an explicit, reviewed decision.
- **`DROP … CASCADE`.** It silently drops dependents that the model does not know, for example after drift.
- **`CREATE OR REPLACE VIEW`.** It is limited to appending columns of unchanged types. Drop and create is uniform.
- **Letting the server name constraints.** Lowering could not drop or rename them afterwards without querying the database, which a pure dialect cannot do.
- **One multi-statement query per migration.** The envelope and allowlist could not be enforced per statement, and errors could not be attributed.
- **`NOT VALID`/`VALIDATE` and `CONCURRENTLY`** for online migrations. `CONCURRENTLY` cannot run in a transaction, and both are optimizations beyond the roadmap item.
- **History in a dedicated schema**, a session-level advisory lock, and plpgsql guards. See Decision 5 and Decision 4.
- **Engine or version profiles.** The driver requires PostgreSQL 18, and `supportsDropGuards` stays a plain flag. Capability and version contracts are DIA-07.
- **Namespace-less empty models (option b).** The PostgreSQL dialect accepts a model without `namespaces` in `fromDatabaseSchema`, `lowerMigration` and `canonicalDatabaseSchema`, and ignores `NamespaceAdded`/`NamespaceRemoved` of `public`. It was rejected because it spreads special cases through lowering, weakens model validation and complicates down planning. The optional `Dialect.emptyDatabaseSchema` (Decision 6) keeps the special case in the dialect's own record.

## Consequences

- **Core and CLI.** Core gains one optional `Dialect` member, `emptyDatabaseSchema`, and no PostgreSQL knowledge; lowering strategy stays in the dialect (invariant 7). The CLI gains one JSON entry and the baseline default in `readBaseline`, and no dependency.
- **Explicit constraint names.** The migration path writes explicit derived names, so migrated and freshly created databases have identical catalogs. Models with colliding derived names need an explicit name.
- **Verification depth.** Run-time verification is structural through the canonical model and exact for drift through the fingerprint. Expression fidelity of the desired state is proven by the native oracle instead of being rechecked at each apply.
- **Unsupported operations.** `adopt`, `compact` and `extract` are unavailable for PostgreSQL in DIA-05, so existing nonempty databases cannot be brought under uncutsql yet. They are the first follow-up candidates.
- **DIA-08 extraction candidates** (named only, nothing is shared now):
  - the history-table protocol and the checkpoint/prefix validation of `runMigrations`;
  - the envelope check of `script.ts`;
  - the drop-guard scratch-table pattern;
  - `-- WARNING:` rendering;
  - the view dependency closure (SQLite's `planDeclarations`);
  - the native harness and the catalog snapshot, which exists as a dialect test helper and as driver runtime code.
