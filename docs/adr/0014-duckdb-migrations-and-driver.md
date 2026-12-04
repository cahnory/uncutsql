# ADR 0014 — DuckDB migration lowering, transactional DDL and the driver package

**Accepted (DIA-14-12, 2026-12-01).** This ADR is the first follow-up ADR of [ADR 0013](0013-duckdb-schema-subset.md) Decision 9. It records the decisions that DuckDB migrations need before implementation starts: lowering, in-place alteration versus table rebuild, statement ordering, the transaction envelope, drop guards, down migrations, the exported `dialect` record, the `@uncutsql/duckdb-driver` package, native tests, package boundaries and implementation slices. The [multi-dialect roadmap](../roadmaps/dialects.md#dia-14--duckdb) tracks implementation status. The decisions are based on the source at `f08810f`, on ADRs [0004](0004-postgresql-migrations-and-driver.md), [0007](0007-engine-version-capability-contracts.md), [0008](0008-shared-components-and-conformance-suite.md), [0010](0010-mysql-migrations-and-driver.md) and [0013](0013-duckdb-schema-subset.md), and on native experiments. Paths are relative to the repository root.

**Revised (DIA-14-14-a, 2026-12-01).** The probes corrected facts 1, 9, 10 and 11; no decision changes. See the revision note before Rejected alternatives.

Semantic resolution and the nested-type vocabulary are the second follow-up ADR (ADR 0013 Decision 9, item 2) and are out of scope here.

## Context

- **The contract.** `Dialect` (`libs/core/src/dialect.ts:9-45`) gives the dialect `lowerMigration(migration, before, after)` (`:23-27`) and `encodeMigration(plan)` (`:21`). `emptyDatabaseSchema` is optional and defaults to `{ tables: [] }` (`:19-20`). `supportsDropGuards` promises a check that runs "before any other statement of the migration", after which "the migration is not applied" (`:34-40`). `planDownMigration` produces the down migration with its guards (`libs/core/src/migration.ts:77`). `TableAlteration` lists column, order, constraint, option and index changes (`libs/core/src/diff.ts:32-64`).
- **The executor.** `MigrationExecutor` has `apply`, `checkpoint`, optional `rollback`, `adopt`, `compact` and `extract`, and `dialect` (`libs/core/src/executor.ts:25-57`). `apply` must recheck the checkpoint "under the write transaction" (`:42-43`). The CLI reports a missing `adopt`, `compact` or `extract` itself (`libs/cli/src/apply.ts:189`, `libs/cli/src/compact.ts:82`, `libs/cli/src/commands/database.ts:143`). It loads a dialect only if it has `lowerMigration` and `encodeMigration` (`libs/cli/src/plugins.ts:61`). `libs/cli/src/official-plugins.json` lists SQLite, PostgreSQL, MySQL and MariaDB.
- **Precedents.**
  - PostgreSQL wraps each file in one transaction under an advisory lock (`libs/postgresql-driver/src/index.ts:51`). Its history row stores the canonical model and the catalog fingerprint (`libs/postgresql-driver/src/history.ts:23-32`). Its dialect sets `emptyDatabaseSchema` to the `public`-only model (`libs/postgresql/src/dialect.ts:29-30`).
  - SQLite targets a file path, refuses `:memory:` (`libs/sqlite-driver/src/index.ts:229-245`), opens the file with a 5000 ms busy timeout (`:257-260`) and runs each file under `BEGIN IMMEDIATE` (`:272-273`). Its lowering rebuilds tables that `ALTER TABLE` cannot change (`libs/sqlite/src/rebuild.ts:16-24`).
  - MySQL commits each DDL statement and therefore records per-statement progress (ADR 0010 Decision 3).
- **The DuckDB model being lowered** (ADR 0013, implemented by DIA-14-2 to DIA-14-11).
  - Namespaces are schemas. `main` is predefined, with the option `duckdb:predefined` (`libs/duckdb/src/model/identity.ts:12,15,33-41`), and `toDatabaseSchema` always seeds it (`libs/duckdb/src/database.ts:76-78`). `temp`, `system`, `pg_catalog` and `information_schema` are reserved (`identity.ts:18-23`).
  - `PRIMARY KEY`, `UNIQUE`, `FOREIGN KEY` and `CHECK` are table constraints whatever their placement, `NOT NULL`, `DEFAULT` and `GENERATED` are column constraints, and no constraint has a name (`libs/duckdb/src/model/constraints.ts:11-20`, ADR 0013 Decision 6). Foreign keys stay in one schema (P9).
  - `fromDatabaseSchema` writes every key and check as a table element after the columns (`libs/duckdb/src/model/tables.ts:301-311`). `indexSyntax`, `namespaceStatement`, `viewSyntax`, `queryRelations` and `viewsInDependencyOrder` give the other objects and the view graph (`libs/duckdb/src/model/indexes.ts:62`, `namespaces.ts:20`, `views.ts:138,176,233`).
  - `dataType` is the structured `DuckdbDataType` of ADR 0013 Decision 5.
- **Lexical layer and harness.** `skipDuckdbTrivia` skips whitespace, `--` and non-nested `/* */` comments, and stops at a nested or unclosed one (`libs/duckdb/src/lexer/trivia.ts:42-59`). The string lexer refuses dollar quotes (`libs/duckdb/src/lexer/strings.ts:10,31-35`). The harness opens one `:memory:` instance per check with autoloading and autoinstalling off (`libs/duckdb/tests/native/engine.ts:61-64,81-97`), and `UNCUTSQL_DUCKDB=off` skips it (`:109-120`). It is exported as `@uncutsql/duckdb/native-testing`, and `@duckdb/node-api` is a dev dependency at `2.0.1-r.1` (`libs/duckdb/package.json`). The test catalog snapshot reads the `duckdb_*` functions (`libs/duckdb/tests/native/catalog.ts:9-30`).
- **Conformance and boundaries.** `migrationConformance` takes `NativeTargets { skip, withTarget }` (`libs/conformance/src/migration.ts:23-37`). `scripts/check-codegen-boundaries.ts` lists `duckdb: ["codec", "conformance", "core"]` (`:12`) and bans `@duckdb/*` from `libs/duckdb/src` and from conformance (`:105-116`). `apps/demo/tests/coexistence.test.ts:1-50` runs SQLite, PostgreSQL, MySQL and MariaDB in one process.

### Facts this ADR relies on

**Probed** on 2026-12-01 against DuckDB `v2.0.1` (`@duckdb/node-api` `2.0.1-r.1`, macOS arm64, Node 24). Each experiment ran through `withInstance` or `bindings` from `libs/duckdb/tests/native/engine.ts`, from scratch scripts that were not committed, on `:memory:` instances unless a file is named. Slice 1 turns them into the probes P17–P32 (Decision 10). Quoted text is the engine's message.

1. **`ALTER TABLE` forms** (P17, P18, P19).
   - One action per statement: `ADD COLUMN x …, ADD COLUMN y …` fails with "Only one ALTER command per statement is supported".
   - `ADD COLUMN` appends the column. It accepts `DEFAULT`, `NOT NULL` and `UNIQUE`. A `NOT NULL` column without a default fails on a nonempty table ("NOT NULL constraint failed: t.c") and succeeds on an empty one. `CHECK`, `PRIMARY KEY` and `REFERENCES` fail with "Adding columns with … constraints is not supported yet", and a generated column with "Adding generated columns after table creation is not supported yet".
   - `ADD PRIMARY KEY (…)` and `ADD UNIQUE (…)` succeed, and fail on duplicates with "Data contains duplicates on indexed column(s)". `ADD CHECK` and `ADD FOREIGN KEY` fail with "No support for adding … constraints with ALTER TABLE". `DROP CONSTRAINT` fails with "No support for that ALTER TABLE option yet!", and `DROP PRIMARY KEY` is a syntax error.
   - `SET DEFAULT` and `DROP DEFAULT` succeed. `SET NOT NULL` fails on a `NULL` row. `DROP NOT NULL` on a primary-key column fails ("column "id" is in a primary key").
   - `SET DATA TYPE` (`TYPE`, optional `USING`) is refused for a column with a `CHECK` ("Cannot change the type of a column that has a CHECK constraint specified"), with a `UNIQUE` or primary key, with a foreign key, read by a generated column, or for a generated column.
   - `RENAME COLUMN` rewrites the `CHECK` and generation expressions that read the column (`CHECK((a2 > 0))`, `GENERATED ALWAYS AS((b2 + 1))`). A foreign-key column, on either side, fails with "Cannot rename column "d" because this is involved in the foreign key constraint".
   - `DROP COLUMN` fails for a column in a primary key, `UNIQUE` or foreign key, or read by a generated column, or read by a `CHECK` that also reads another column. A `CHECK` that reads only the dropped column is dropped with it, silently (corrected in the revision note). It also fails when any key or index covers a column placed after it ("Cannot drop this column: an index depends on a column after it!").
   - `RENAME TO` takes an unqualified name. There is no `SET SCHEMA`, no `ALTER INDEX`, and `DROP TABLE a, b` fails with "Can only drop one object at a time".
2. **Dependents block alterations** with "Dependency Error: Cannot alter entry "t" because there are entries that depend on it." (P20, P21).
   - **An explicit index on the table** blocks `RENAME COLUMN`, `DROP COLUMN`, `SET`/`DROP NOT NULL`, `SET DATA TYPE`, `ADD PRIMARY KEY`, `ADD UNIQUE`, `ADD COLUMN … UNIQUE`, struct field changes and `RENAME TO`. `ADD COLUMN` without `UNIQUE`, `SET DEFAULT` and `DROP DEFAULT` still succeed. An index created earlier in the same transaction blocks too.
   - **A foreign key that references the table** blocks the same actions on the referenced table, and `DROP TABLE` of that table ("Could not drop the table because this table is main key table of the table "c"").
   - A table's own primary key, `UNIQUE`, `CHECK` and generated columns block nothing beyond item 1. With only a primary key on `a`, `RENAME COLUMN a`, `SET NOT NULL`, `DROP NOT NULL` and `DROP COLUMN` of later columns succeed.
3. **Views block nothing** (P23). `ALTER TABLE` and `DROP TABLE` under a view succeed and leave it stale. After `SET DATA TYPE VARCHAR`, `duckdb_columns()` still reports the view column as `INTEGER`. After a column rename the view fails ("Referenced column "a" not found in FROM clause!"), and after a drop or table rename it fails with "Table with name r does not exist!". `DROP VIEW v` leaves a view that reads `v` in place. `DROP SCHEMA` refuses a nonempty schema.
4. **Foreign-key bookkeeping** (P24).
   - Renaming a table that holds a foreign key leaves the parent's record on the old name. `DELETE` or `UPDATE` on the parent then fails with "Table with name c3 does not exist!". The parent cannot be dropped any more, even after the renamed child is dropped ("… main key table of the table "c""). This holds for a child created under a temporary name and renamed.
   - A child created under its final name and filled by `INSERT INTO … SELECT` from a `CREATE TEMPORARY TABLE … AS SELECT` copy is tracked correctly: `DELETE` on the parent reports the reference, and both tables drop.
   - A self-referencing foreign key is accepted. A reference to a table that does not exist yet fails, and no statement adds a foreign key later (item 1), so tables cannot reference each other in a cycle.
   - In one transaction on a file database, a parent, its child and its grandchild were copied to temporary tables, then their view and index were dropped. The tables were dropped children first, recreated parents first with the parent's column retyped, refilled, and the index and view recreated. The transaction committed and the data and foreign keys were intact after reopening the file. Dropping the parent before its children aborted the transaction.
5. **Nested types** (P25).
   - Struct fields have their own actions: `ADD COLUMN s.f T`, `DROP COLUMN s.f` and `RENAME COLUMN s.a TO b`, and `l.element.f` for a list of structs.
   - `SET DATA TYPE` and `CAST` between structs match fields by name, case-insensitively. Kept fields keep their values, cast to the new field type, new fields are `NULL`, removed fields are dropped, and order follows the target. `INSERT … SELECT` applies the same cast. When no field matches, the cast fails statically, even on `NULL` rows ("STRUCT to STRUCT cast must have at least one matching member").
   - Changing a list element type or a map value type, turning an `ARRAY` into a list, and adding `ENUM` values or `UNION` members succeed with data.
   - Some changes depend on the rows, and all of them succeed on an empty table. `INTEGER[]` → `INTEGER[3]` fails on a row of another length. Removing an `ENUM` value fails on a row that holds it. Removing or renaming a `UNION` member fails on a nonempty table, even when no row holds that member.
   - Changing only a field name's case keeps the value and takes the new spelling.
6. **Casts are checked against the data** (P26). On an empty table or on `NULL` rows, every probed `SET DATA TYPE` succeeds, including `INTEGER` → `DATE` and `STRUCT` → `INTEGER[]`. With a value, `INTEGER` → `DATE` fails with "Unimplemented type for cast (INTEGER -> DATE)", and a narrowing fails with an out-of-range conversion error.
7. **Transactions** (P27).
   - Every statement of the subset, `CREATE`/`DROP` of schemas, tables, indexes and views, and every `ALTER TABLE`, runs inside `BEGIN … COMMIT`, and `ROLLBACK` undoes all of them.
   - A failing statement aborts the transaction. Every later statement fails with "Current transaction is aborted (please ROLLBACK)", and **`COMMIT` then returns success but commits nothing**.
   - A process that exits inside a transaction leaves a `.wal` file. Reopening keeps the committed table and discards the uncommitted one.
8. **Guards** (P28).
   - `SELECT error('drop_if_empty: …') FROM main.audit LIMIT 1` fails with "Invalid Input Error: drop_if_empty: …" when the table has a row, and returns no row otherwise. With `WHERE note IS NOT NULL` it checks a column. Inside a transaction, the failure aborts the transaction.
   - Within one instance, a second connection's committed `INSERT` between the guard and the `DROP TABLE` is lost without any conflict. An `INSERT` into a table that an open transaction has altered fails ("Transaction conflict: attempting to insert into table "t" but it has been altered by a different transaction").
9. **Files and locks** (P29).
   - A missing file is created, with a `.wal` file beside it while open. The `.wal` is gone after a clean close. `current_database()` is the file stem.
   - Opening fails for a missing directory ("Cannot open file "…": No such file or directory"), for a non-database file ("exists, but it is not a valid DuckDB database file!") and, read-only, for a missing file ("database does not exist").
   - **Across processes**, a read-write open blocks every other open, read-write or read-only. A read-only open blocks only read-write opens. The error is immediate: "Could not set lock on file "…": Conflicting lock is held in <executable> (PID n) by user u." (macOS; on Linux the message ends at "(PID n).", without the user)
   - **Within one process**, a second `DuckDBInstance.create` on the same file succeeds and is an independent database: it does not see the first instance's new tables, and both write. Closing it releases the process's lock, so another process can then open the file read-write while the first instance is still open. `DuckDBInstance.fromCache` shares one database between handles, and closing one keeps the lock. `fromCache` with other options fails with "Can't open a connection to same database file with a different configuration than existing connections".
10. **Instance options** (P30).
    - `preserve_identifier_case` is accepted at creation and reads back from `duckdb_settings()`. `enable_legacy_parser` is refused ("The following options were not recognized") because its extension is not loaded.
    - With `enable_external_access = false` on a file database, tables and temporary tables work. `ATTACH`, `COPY … TO`, `read_csv` and `INSTALL` fail with "file system operations are disabled by configuration", and `SET enable_external_access = true` fails while the database runs. `SET autoload_known_extensions` and `SET preserve_identifier_case` still succeed.
11. **Introspection** (P31, P32).
    - `duckdb_columns()` has `column_index`, `data_type`, `is_nullable`, `column_default`, `is_generated` and `generation_expression`. `DEFAULT NULL` is stored as `'NULL'`, and a generated column's `column_default` is its cast expression (`CAST((a + 1) AS INTEGER)`).
    - `duckdb_constraints()` derives names from the current table and column names: `p_a_b_check`, `p_check` for `CHECK (true)`, and `c2_x_id_fkey` after `c` is renamed `c2`. `constraint_column_names` lists the columns a `CHECK` reads. `constraint_index` depends on history: the same table numbers its six constraints 6–11 when its keys are added by `ALTER TABLE`, and 0–5 when they are declared in `CREATE TABLE`.
    - `duckdb_indexes()` has `expressions` (`[b, '((a + 1))']`) and `sql`.
    - `duckdb_tables().sql` after `ADD PRIMARY KEY`, `ADD UNIQUE`, `SET NOT NULL`, `SET DEFAULT` and `ADD COLUMN` equals the `sql` of the same table declared with table-level keys. It keeps column-level placement when declared so (P7).
    - A fresh database has no non-internal sequences, types or functions. The six catalog queries of a snapshot over 30 tables, 30 indexes and 30 views take about 3 ms warm and 7 ms on the first read.
12. **Settings of a default instance** (P30). `access_mode` is `automatic` and `enable_external_access` is `true`. The history table's shape, with `TIMESTAMP WITH TIME ZONE`, is accepted without loading an extension, because `icu` is linked in (P15).

**Not probed:** opening a file written by another DuckDB version. The driver reports the engine's error for a file it cannot open (Decision 7).

## Decision 1 — Physical plan, in-place alteration and table rebuilds

### Plan type

`libs/duckdb/src/migration/plan.ts` defines the plan. It is never serialized and leaves the dialect only through `encodeMigration`.

```ts
export interface MigrationPlan {
  readonly statements: readonly PlannedStatement[]; // execution order (Decision 2), one statement each
  readonly warnings: readonly MigrationWarning[];
}
export type PlannedStatement =
  | {
      readonly _tag: "Guard";
      readonly table: TableIdentity;
      readonly column?: string;
      readonly message: string;
    }
  | { readonly _tag: "CreateSchema"; readonly definition: CreateSchema }
  | { readonly _tag: "DropSchema"; readonly name: string }
  | { readonly _tag: "DropView"; readonly view: TableIdentity }
  | { readonly _tag: "DropIndex"; readonly schema: string; readonly name: string }
  | {
      readonly _tag: "CopyOut"; // CREATE TEMPORARY TABLE copy AS SELECT columns FROM table
      readonly copy: string;
      readonly table: TableIdentity;
      readonly columns: readonly string[];
    }
  | { readonly _tag: "DropTable"; readonly table: TableIdentity } // one table per statement
  | { readonly _tag: "RenameTable"; readonly table: TableIdentity; readonly target: string }
  | {
      readonly _tag: "AlterTable";
      readonly table: TableIdentity;
      readonly action: AlterAction;
    }
  | { readonly _tag: "CreateTable"; readonly definition: CreateTable } // keys and foreign keys inline
  | {
      readonly _tag: "CopyIn"; // INSERT INTO table (columns) SELECT values FROM temp.copy
      readonly copy: string;
      readonly table: TableIdentity;
      readonly columns: readonly string[];
      readonly values: readonly Expression[]; // a source column, or CAST(column AS type)
    }
  | { readonly _tag: "DropCopy"; readonly copy: string }
  | { readonly _tag: "CreateIndex"; readonly definition: CreateIndex }
  | { readonly _tag: "CreateView"; readonly definition: CreateView };
export type AlterAction =
  | { readonly _tag: "AddColumn"; readonly column: ColumnDefinition } // DEFAULT and NOT NULL only
  | {
      readonly _tag: "DropColumn" | "SetNotNull" | "DropNotNull" | "DropDefault";
      readonly column: string;
    }
  | { readonly _tag: "RenameColumn"; readonly column: string; readonly target: string }
  | { readonly _tag: "SetDataType"; readonly column: string; readonly type: DataType }
  | { readonly _tag: "SetDefault"; readonly column: string; readonly value: Expression }
  | { readonly _tag: "AddPrimaryKey" | "AddUnique"; readonly columns: readonly string[] };
```

- **One action per statement**, because DuckDB accepts no more (fact 1). Atomicity comes from the transaction (Decision 3), not from grouping.
- **Payloads are ASTs and model values of the dialect.** `CreateSchema`, `CreateTable`, `CreateIndex` and `CreateView` come from the existing per-object helpers, so lowering refuses exactly what `fromDatabaseSchema` refuses. The migration-only statements are written by `src/migration/encode.ts` from the grammar's name, string, type-name and expression codecs, as PostgreSQL's encoder does. They are not grammar rules: no schema document contains them, and the driver only splits and allowlists them (Decision 3).
- **Diagnostics and warnings.** `MigrationPlanError { diagnostics: MigrationDiagnostic[] }` with `{ code, message, table?, column? }`, as in PostgreSQL. `MigrationWarning` has the codes:
  - `TableDataLoss` and `ColumnDataLoss`, including "values of field f of s are dropped" for a removed struct field (fact 5);
  - `RowsMayFail`, for a new `NOT NULL` without a default, `SET NOT NULL`, a new key or check over existing rows, and the `ENUM`, `UNION` and `ARRAY` changes of fact 5;
  - `TypeConversion`, for any other type change: "rows that do not convert fail the migration" (fact 6);
  - `TableRebuilt`, which names the rebuilt tables and the reason, because a rebuild copies every row.

  Warnings are rendered as `-- WARNING:` lines.

### Constraint names: none, and no canonical renaming

DuckDB drops declared constraint names (P7) and derives them when the catalog is read, from the current table and column names (fact 11). No statement addresses a constraint by name, since `DROP CONSTRAINT` does not exist (fact 1). Lowering therefore has no `names.ts`, writes no `CONSTRAINT` prefix, and has no derived-name diagnostic or renaming step. That differs from PostgreSQL and MySQL. A rename changes derived names on its own, and the fingerprint records them (Decision 7).

### Physical constraint set

As in ADR 0004 Decision 1, lowering builds per table the set of `PrimaryKey`, `Unique`, `ForeignKey` and `Check` entries. Before and after entries are matched by definition, after applying the migration's table and column renames to columns and to expressions. DuckDB rewrites `CHECK` and generation expressions on `RENAME COLUMN` (fact 1), so a rename alone changes nothing. The outcome per pair:

- matched: nothing;
- unmatched after `PrimaryKey` (when the before table has none) or `Unique`: `AddPrimaryKey` or `AddUnique` in place, if the table qualifies (below);
- any other unmatched entry, before or after: the table is rebuilt, since DuckDB cannot drop any constraint or add a check or a foreign key (fact 1).

### In place or rebuilt

DuckDB can alter a table in place only within narrow limits (facts 1 and 2), and some limits depend on other objects. Lowering decides per table, in `src/migration/alter.ts`, from the `before` and `after` models. A table is **rebuilt** when any of its changes is outside this table:

| Change                                       | In place                                         | Condition                                                                                                                                               |
| -------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ColumnAdded`                                | `AddColumn`, then the physical set's `AddUnique` | After every existing column. No `CHECK`, primary key, foreign key or generation reads it in the after model                                             |
| `ColumnRemoved`                              | `DropColumn`                                     | In no key, foreign key, `CHECK` or generation of the before table, and no primary key or `UNIQUE` covers a later column (fact 1)                        |
| `ColumnRenamed`                              | `RenameColumn`                                   | Not a foreign-key column on either side                                                                                                                 |
| `ColumnChanged`, data type                   | `SetDataType`                                    | Not in a key, foreign key or `CHECK`, not generated and not read by a generation. Not a struct change that keeps no field (that is a diagnostic, below) |
| `ColumnChanged`, default                     | `SetDefault`, `DropDefault`                      | Always                                                                                                                                                  |
| `ColumnChanged`, `NOT NULL`                  | `SetNotNull`, `DropNotNull`                      | Always, except `DropNotNull` on a primary-key column, which the model cannot express                                                                    |
| `ColumnChanged`, generation                  | none                                             | Always rebuilt                                                                                                                                          |
| `ColumnOrderChanged`                         | none                                             | Always rebuilt                                                                                                                                          |
| `TableConstraintsChanged`                    | `AddPrimaryKey`, `AddUnique`                     | As in the physical set above                                                                                                                            |
| `IndexAdded`, `IndexRemoved`, `IndexChanged` | `CreateIndex`, `DropIndex`, both                 | Always. An index rename is a removal and an addition, because the key is the name and `ALTER INDEX` does not exist                                      |
| `RenameTable`                                | `RenameTable`                                    | The table holds no foreign key (fact 4)                                                                                                                 |

On top of the table, two kinds of dependents block in-place work (fact 2). "Light" changes are `AddColumn` without `UNIQUE`, `SetDefault`, `DropDefault` and index changes. Every other in-place change is "heavy".

- **Explicit indexes of the table.** When a table gets a heavy change, every surviving index of that table is dropped before it (Decision 2, phase 4) and created again after it (phase 11). An ART index is rebuilt from the data, which the README records as a cost.
- **Foreign keys that reference the table.** They cannot be removed without rebuilding their table. So a heavy change, a `RenameTable` or a rebuild of a referenced table extends the rebuild to every table that references it, transitively. This is the **rebuild closure**. Foreign keys stay in one schema (P9), so the closure does too.

`TableOptionsChanged` gives `UnsupportedTableOption`, since a DuckDB model has no table options.

### Rebuild procedure

A rebuild never renames a table that holds a foreign key (fact 4). Each rebuilt table is copied out, dropped, then created under its final name from the after model and refilled. This is the pattern of fact 4, probed on a file database.

1. `CopyOut`: `CREATE TEMPORARY TABLE "__uncutsql_copy_<n>" AS SELECT <columns> FROM s.t`. The columns are the before columns that survive, after renames, without generated columns, which DuckDB computes.
2. `DropTable` for each rebuilt table, children first (Decision 2, phase 6).
3. `CreateTable` with the after definition. Keys, checks and foreign keys are inline, because they cannot be added later. Tables are created parents first.
4. `CopyIn`: `INSERT INTO s.t (<columns>) SELECT <values> FROM temp."__uncutsql_copy_<n>"`, parents first. Each value is the source column, or `CAST(c AS <after type>)` for a retyped one, the cast `SET DATA TYPE` applies (fact 5). Added columns are omitted and take their defaults. A new `NOT NULL` column without a default fails the migration, with the `RowsMayFail` warning.
5. `DropCopy` for each copy, then the indexes and views of phases 11 and 12.

Copies live in the `temp` catalog, which is never persisted. A failure at any step aborts the transaction, so the copy, the drops and the refill are all or nothing (fact 7). The `__uncutsql_copy_` prefix is reserved (below).

### Lowering per procedure

- **`CreateNamespace`** → `CREATE SCHEMA name`. It is skipped for a namespace with `duckdb:predefined`, as `fromDatabaseSchema` does. A catalog, an unknown option or a reserved name gives `UnsupportedNamespace`.
- **`DropNamespace`** → `DROP SCHEMA name`, after every object it contained was dropped explicitly. `DROP SCHEMA` is `RESTRICT` by default (fact 3), so an object unknown to the model, which can only come from drift, fails the migration. Dropping `main` gives `PredefinedNamespace`.
- **`AlterNamespace`** gives `UnsupportedNamespaceChange`. The only option is `duckdb:predefined`, and the key is the name.
- **`CreateTable`** → `CreateTable` with every constraint inline, then one `CreateIndex` per model index. `IF NOT EXISTS` is never written.
- **`DropTable`** → one `DropTable` per table, children first, with `TableDataLoss`. A surviving foreign key that still references a dropped table gives `RetainedForeignKey`.
- **`RenameTable`** → `RenameTable` when the table qualifies, else a rebuild under the new name, with the closure of its referencing tables. Then its `changes` follow, as for `AlterTable`. Core limits renames to one namespace (ADR 0003), which DuckDB requires: there is no `SET SCHEMA` (fact 1). A surviving foreign key or view that still uses the old name gives `RetainedForeignKey` or `ViewReferencesMissingRelation`.
- **`AlterTable`** → the in-place actions of the table above, or a rebuild.
- **`CreateView`** → `CREATE VIEW`. **`DropView`** → `DROP VIEW`. **`ReplaceView`** → drop and create, because `CREATE OR REPLACE` is outside the subset. The graph comes from `queryRelations`, and lowering checks it for `ViewReferencesMissingRelation` and `ViewCycle`.
- **Triggers.** Any trigger procedure gives `UnsupportedTrigger`.
- **Reserved names.** A schema, table, view, column or index name that starts with `__uncutsql_` gives `ReservedName`. The prefix is reserved for the history table and the rebuild copies.

### Unsupported changes and their diagnostics

Invariant 10: each of these fails lowering with `MigrationPlanError` before any SQL is written. Data-dependent failures need no diagnostic: they abort the whole transaction with the engine's message (facts 6 and 7), and a warning announces them.

| Code                            | Trigger                                                            | Remedy in the message                                                |
| ------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------- |
| `UnsupportedTypeChange`         | A struct type change that keeps no field of the column (fact 5)    | Add a new column, then remove the old one                            |
| `ForeignKeyCycle`               | Tables of the after model reference each other in a cycle (fact 4) | DuckDB cannot create the cycle; remove one foreign key               |
| `RetainedForeignKey`            | A foreign key references a dropped or renamed table                | Update `REFERENCES`, then refresh decisions with `--merge-decisions` |
| `ViewReferencesMissingRelation` | A view reads a relation absent from the after model                | Update the view query                                                |
| `ViewCycle`                     | Views read each other in a cycle                                   | Break the cycle                                                      |
| `UnsupportedNamespace`          | A namespace with a catalog, an unknown option or a reserved name   | Remove it                                                            |
| `PredefinedNamespace`           | Dropping `main`                                                    | Keep `main`                                                          |
| `UnsupportedNamespaceChange`    | `AlterNamespace`                                                   | Drop and recreate the schema                                         |
| `UnsupportedTableOption`        | `TableOptionsChanged`                                              | Remove the option                                                    |
| `UnsupportedTrigger`            | Any trigger procedure                                              | Triggers are outside the DuckDB subset                               |
| `ReservedName`                  | A name starting with `__uncutsql_`                                 | Rename the object                                                    |

Model values that the subset cannot write keep failing with `EncodeError` from the shared helpers. PostgreSQL's position, order, cast-table and generated-column diagnostics have no DuckDB counterpart: a rebuild expresses those changes.

## Decision 2 — Dependency ordering

`lowerMigration` returns statements in these phases. Each phase depends only on earlier ones.

1. **Guards** (Decision 4).
2. **Create schemas.**
3. **Drop affected views**, dependents first. A view is affected when it is dropped or replaced, or when it reads, directly or through views, a relation that the migration drops, renames, rebuilds or alters in any column. DuckDB leaves such views stale instead of refusing the change (fact 3), and a view that reads a dropped view keeps its old binding. So the closure is the only way views stay equal to the model, as in MySQL.
4. **Drop indexes** that are removed or changed, and every index of a table that is rebuilt or gets a heavy change (Decision 1).
5. **Copy out** the rebuilt tables.
6. **Drop tables**: dropped and rebuilt tables, one per statement, children before parents.
7. **Rename tables** in place.
8. **Alter tables in place**, per table in model order, one action per statement: `DropColumn`, `RenameColumn`, `SetDataType`, `SetDefault`/`DropDefault`, `SetNotNull`/`DropNotNull`, `AddColumn` in after order, `AddPrimaryKey`, `AddUnique`.
9. **Create tables**, new and rebuilt, in foreign-key order: parents first, self-references inline.
10. **Copy in**, parents first, then drop the copies.
11. **Create indexes**, new, changed and restored.
12. **Create views**, dependencies first, including every view dropped in phase 3 that the after model keeps.
13. **Drop schemas**, after everything they contained.

No statement relies on cascading. Indexes and views that a change would invalidate or remove implicitly are dropped explicitly, so the engine never decides what disappears.

## Decision 3 — Transactional DDL and the script protocol

### The script is one transaction

DuckDB runs every statement a migration needs inside a transaction (fact 7), so a DuckDB migration is all or nothing, as in PostgreSQL. MySQL's per-statement progress (ADR 0010 Decision 3) is not needed. `encodeMigration` writes:

```sql
-- WARNING: Dropping table main.audit removes all its data.
-- WARNING: Rebuilding main.account (column order changed) copies all its rows.
BEGIN;
SELECT error('drop_if_empty: main.audit contains data') FROM main.audit LIMIT 1;
CREATE SCHEMA app;
CREATE TEMPORARY TABLE "__uncutsql_copy_1" AS SELECT id, email FROM main.account;
DROP TABLE main.account;
DROP TABLE main.audit;
CREATE TABLE main.account (email VARCHAR NOT NULL, id BIGINT, PRIMARY KEY (id));
INSERT INTO main.account (email, id) SELECT email, id FROM temp."__uncutsql_copy_1";
DROP TABLE temp."__uncutsql_copy_1";
COMMIT;
```

- An empty plan encodes to `""`. Otherwise the warnings come first, then `BEGIN;`, one statement per line ending with `;`, and `COMMIT;`.
- Every relation is schema-qualified. Names use the dialect's bare-or-`"…"` encoding, never backticks. Strings use `'…'` with `''`. The script contains no block comments, `e'…'` strings or dollar quotes.
- The script never contains `SET`, `RESET`, `PRAGMA`, `ATTACH`, `DETACH`, `USE`, `INSTALL`, `LOAD`, `COPY`, `EXPORT`, `IMPORT`, `CHECKPOINT` or `CALL`. `libs/duckdb/DEVELOPMENT.md` documents the format under "Migration script format" (ADR 0007 Decision 4).
- Down migrations use the same encoder through the CLI's `planDownMigration` → `lowerMigration(down, after, before)` path.

### What the driver checks before executing anything (`libs/duckdb-driver/src/script.ts`)

1. **Split** the whole text with a scanner built on `skipDuckdbTrivia` from `@uncutsql/duckdb/tokens`. It recognizes `'…'` with `''`, and `"…"` and `` `…` `` names with doubled quotes. An unterminated token, a nested or unclosed block comment, an `e'…'` string and a dollar quote are errors. The CLI's `-- ` header lines are trivia (ADR 0007 Decision 4).
2. **Envelope.** The first statement is exactly `BEGIN` and the last exactly `COMMIT`. The envelope is recognized and never executed: the driver owns the transaction.
3. **Allowlist** by leading key words:
   - allowed: `CREATE SCHEMA`, `DROP SCHEMA`, `CREATE TABLE` (no `OR REPLACE`, `TEMP` or `AS`), `DROP TABLE`, `ALTER TABLE`, `CREATE [UNIQUE] INDEX`, `DROP INDEX`, `CREATE VIEW`, `DROP VIEW`, and the exact copy and guard forms: `CREATE TEMPORARY TABLE "__uncutsql_copy_<n>" AS SELECT …`, `INSERT INTO … SELECT … FROM temp."__uncutsql_copy_<n>"`, `DROP TABLE temp."__uncutsql_copy_<n>"` and Decision 4's `SELECT error(…)`;
   - refused: everything else, including transaction control, the statements listed above, other `SELECT`s and DML, and `CREATE SEQUENCE`, `TYPE`, `MACRO` or `SECRET`.
4. **Reserved names.** No identifier is `__uncutsql_migrations`, and no other `__uncutsql_` identifier appears outside the copy forms.
5. **Execution** runs one statement at a time, so an error names its number and an excerpt.

**Stop at the first error.** A failed statement aborts the transaction, and DuckDB then reports success for `COMMIT` while committing nothing (fact 7). The driver therefore sends `ROLLBACK` after any failure and never `COMMIT`. After `COMMIT`, it reads the history tip back and fails if the file's row is missing.

As for the other drivers, this protocol targets trusted, checksummed, generated migrations. It is not a sandbox. The instance options of Decision 7 add defense in depth: the script cannot reach other files or load an extension (fact 10).

## Decision 4 — Drop guards are supported, as `error()` queries

`dialect.supportsDropGuards = true`. Each `DropGuard` becomes one statement in phase 1, inside the transaction:

```sql
SELECT error('drop_if_empty: main.audit contains data') FROM main.audit LIMIT 1;
SELECT error('drop_if_empty: main.account.note contains data') FROM main.account WHERE note IS NOT NULL LIMIT 1;
```

- The query fails on the first row, aborting the transaction with the guard's message (fact 8). Nothing is applied, which keeps the contract of `libs/core/src/dialect.ts:34-40` without a change.
- **No other writer.** The driver holds the file's exclusive lock, which excludes other processes (fact 9), and it opens no second connection, so no row can arrive between the guard and the drop. Within one instance, another connection's insert would be lost (fact 8). An application that shares the database in the driver's process voids that guarantee. The driver README says so, and the CLI never shares it.
- **The message is a string literal**, written by the string codec, with the label in declared spellings. The driver reports the text after "Invalid Input Error: ".
- **Why not the temporary-table check of PostgreSQL and SQLite.** It needs an `INSERT … SELECT` into a checked table, two more statement forms and cleanup. `error()` carries the message in one plain statement.

## Decision 5 — Down migrations and rollback

- **Planning is unchanged.** The CLI's `planDownMigration` → `lowerMigration(down, after, before)` path produces the down script. Its guards become Decision 4's queries. A down that lowering refuses, for example `UnsupportedTypeChange`, is recorded as `-- uncutsql-down unavailable:` with the diagnostic.
- **Rollback runs a down script like any migration**, in one transaction, and deletes the history row in it.
- **A failed up or down leaves nothing behind**, since the transaction is rolled back. There is no partial state, progress table or resumption.

## Decision 6 — The exported `dialect` record

- **`libs/duckdb/src/dialect.ts`** exports `dialect: Dialect<readonly Statement[], MigrationPlan, ParseError | EncodeError | SchemaDiffError | MigrationPlanError>` with:
  - `name: "duckdb"`;
  - `parse` and `format` over the schema document;
  - `combineSchemas: (parts) => parts.flat()`, which keeps source order for `CREATE SCHEMA`;
  - `toDatabaseSchema`, `lowerMigration` and `encodeMigration`;
  - `supportsDropGuards: true`;
  - `emptyDatabaseSchema: { namespaces: [namespaceModel("main")], tables: [] }`. That is the model with only `main`, which carries `duckdb:predefined` (`identity.ts:33-41`). It is the CLI's baseline before the first migration, as for PostgreSQL (ADR 0004 revision DIA-05-9-a). Migration 1 then never contains `CreateNamespace` for `main`.

  It has no `resolveSemanticSchema`, which belongs to the second follow-up ADR.

- **`src/index.ts`** adds `dialect`, `lowerMigration`, `encodeMigration`, `canonicalDatabaseSchema`, `liveDataType` (Decision 7) and the plan, diagnostic and warning types. The record is exported only once lowering is complete (slice 4), so the CLI never loads a DuckDB dialect that cannot lower (invariant 10).
- **Conformance.** `libs/duckdb/tests/conformance.test.ts` replaces its test-local record with the exported `dialect`. `tests/package.test.ts` changes its "no `dialect` export" assertion to the record's members.
- **Lock identity.** `"duckdb"` is used as `dialect.name`, as `executor.dialect` and in the history `dialect` column (ADR 0007 Decision 5).

## Decision 7 — The driver package `@uncutsql/duckdb-driver`

### Package

- **Location.** `libs/duckdb-driver`, with `README.md` and `DEVELOPMENT.md`. The manifest mirrors `libs/sqlite-driver/package.json`.
- **Dependencies.**
  - `@uncutsql/core` and `@uncutsql/duckdb` (`workspace:*`), `effect` `4.1.4`, and `@duckdb/node-api` at exactly `2.0.1-r.1`, the version `libs/duckdb` tests with. It is a runtime dependency here, while it stays a dev dependency of `@uncutsql/duckdb`. The lockfile keeps one copy of the bindings and the platform packages. A package test asserts that both pins are equal, so they move together (ADR 0013 Decision 1).
  - `devDependencies`: `@uncutsql/conformance` (`workspace:*`) and `tsdown`.
  - The public API exposes no `@duckdb/node-api` type.
- **Exports.** `"."` holds `executor`, `applyMigrations`, `rollbackMigration`, `DuckdbExecutionError` (`{ message, migrationId?, appliedIds?, statementNumber? }`), `parseTarget`, `splitScript` and `checkScript`.
- **Source layout.**
  - `src/index.ts`: the executor and the loop;
  - `src/connection.ts`: target, instance options, opening, locking and settings;
  - `src/script.ts`: Decision 3;
  - `src/history.ts`;
  - `src/catalog.ts`: the fingerprint;
  - `src/inspect.ts`: the live model;
  - `src/error.ts`.

### Target, opening and locking

- **Target.** `apply <target>` takes a file path, as for SQLite: `./app.duckdb` or an absolute path.
  - Relative paths resolve against the working directory, and the driver works on the real path.
  - `:memory:`, an empty string and any `scheme:` prefix (`md:`, `s3://`, `duckdb:`) are refused: "expected the path of a DuckDB database file". A Windows drive letter is a path, not a scheme.
  - `apply` creates a missing file. Its directory must exist (fact 9).
  - `checkpoint` on a missing file returns `{ id: 0, sha256: null }` without creating it.
- **Instance options**, set at creation and read back from `duckdb_settings()`:
  - `autoinstall_known_extensions = false` and `autoload_known_extensions = false`, as in the harness, so no script loads or downloads an extension;
  - `enable_external_access = false`, so a script cannot reach another file (fact 10);
  - `preserve_identifier_case = 'preserve_case'`, the setting ADR 0013 Decision 1 assumes.

  `enable_legacy_parser` must be absent from `duckdb_settings()`, because the legacy parser is an extension that is never loaded. `SELECT version()` must be `v2.0.1`. Otherwise the driver fails with "@uncutsql/duckdb targets DuckDB 2.0.1". A file written by an incompatible storage version fails to open with the engine's error, which the driver reports with the path. Slice 6 measures a rebuild larger than `memory_limit` under `enable_external_access = false`. If that setting stops temporary data from spilling to disk, the driver keeps external access enabled and relies on the allowlist, and the slice records the change in this ADR.

- **One writer per file, across processes.** DuckDB locks the file when it opens it read-write and refuses any other process immediately (fact 9). This file lock is the migration lock. It covers the whole run, history creation included, and is released on close or process exit.
  - The driver retries a refused open for up to 5 seconds, which mirrors the 5-second bounds of the other drivers.
  - It then fails with "Another process holds the DuckDB database <path> (DuckDB allows one writing process); retry when it has finished", followed by the engine's message, which names the PID.
  - `checkpoint` opens read-only, with the same retry.
  - **Amended (2026-12-04, SCR-15-1)** by [ADR 0039](0039-migration-lock-wait.md): `checkpoint` and the runs retry until the file lock is released and say once which database they wait for, instead of failing after 5 seconds.
- **One instance per file, within a process.** A second `DuckDBInstance.create` on the same file in one process is an independent database, and closing it releases the lock (fact 9). `src/connection.ts` therefore keeps a map from real path to the running operation, and serializes `apply`, `rollback` and `checkpoint` per path. Two concurrent `apply` calls in one process run one after the other, and the second sees the first's history. The map holds no configuration, and different paths never wait on each other (invariant 5).
  - The driver opens with `DuckDBInstance.create`, not `fromCache`. A cached instance would share the database with application connections, which voids the guard guarantee (fact 8), and it fails when the application chose other options.
  - The README states the limit: no other code in the driver's process may hold the file open during a run. The CLI runs in its own process.
- **Durability.** A run interrupted inside a transaction leaves a `.wal` file. The next open discards the uncommitted work (fact 7), so an interrupted migration is simply not applied.

### History table

```sql
CREATE TABLE main."__uncutsql_migrations" (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  sha256 VARCHAR NOT NULL,
  dialect VARCHAR NOT NULL,                  -- 'duckdb'
  format_version INTEGER NOT NULL,           -- 1
  database_json VARCHAR NOT NULL,            -- canonical live model
  catalog_json VARCHAR NOT NULL,             -- catalog fingerprint
  engine_version VARCHAR NOT NULL,           -- version(), 'v2.0.1'
  applied_at TIMESTAMP WITH TIME ZONE NOT NULL
);
```

- **Location.** `main`, the counterpart of SQLite's `main` and PostgreSQL's `public`. `main` always exists in a DuckDB model, and a dedicated schema would appear as a user namespace. The table is created in the first migration's transaction.
- **Validation.** `readHistory` validates the columns from `duckdb_columns()`, as SQLite validates `table_xinfo`. It reads the latest row for apply and the latest two for rollback, and checks IDs, checksums, `dialect = 'duckdb'` and the format version. Introspection excludes the table, its constraints and its derived constraint names.
- `VARCHAR` rather than `JSON` keeps the stored text byte-exact. `TIMESTAMP WITH TIME ZONE` needs no extension load (fact 12).

### Live introspection: a canonical model and a fingerprint

DuckDB renders expressions in its own form: `CHECK((a > 0))`, `CAST((a + 1) AS INTEGER)`, `count_star()` and `list_value(…)` (fact 11, P12). Parsing that text would not give the declared model, so the driver compares two derived forms, as ADRs 0004 and 0010 do.

1. **Canonical model.** The dialect exports `canonicalDatabaseSchema(model): Effect<DatabaseSchema, EncodeError | MigrationPlanError>` (`libs/duckdb/src/migration/canonical.ts`). It is pure and keeps what the catalog states unambiguously:
   - namespaces as declared, sorted, `main` included with `duckdb:predefined`;
   - tables sorted by identity, with columns in order and their `DuckdbDataType`;
   - per column, in a fixed order: `NotNull` (explicit or implied by the primary key), `Default` (presence only; `DEFAULT NULL` is present, fact 11) and `Generated` (presence only);
   - the physical constraint set, sorted. Keys and foreign keys keep their columns, target and referenced columns, and each `Check` is reduced to the sorted columns it reads, which `constraint_column_names` also reports (fact 11);
   - indexes sorted by name, with `unique`, and each term reduced to its folded column, or to `{ expression: null }`;
   - views reduced to their identity and name, with `query: null`.

   `src/inspect.ts` reads `duckdb_schemas()`, `duckdb_tables()`, `duckdb_columns()`, `duckdb_constraints()`, `duckdb_indexes()` and `duckdb_views()`, filtered on `database_name = current_database()`, into that shape. It turns `data_type` into a `DuckdbDataType` with `liveDataType(text)`, which the dialect exports from the type-name codec and the data-type conversion. P8 and native item 6 make that text equal to the formatted type. The driver never parses SQL itself (invariant 8). `fromDatabaseSchema` refuses canonical models.

2. **Catalog fingerprint** (`src/catalog.ts`). It is the query set of `libs/duckdb/tests/native/catalog.ts`, moved into the driver as runtime code, with these changes:
   - columns add `is_generated` and `generation_expression`;
   - constraints keep `constraint_name`, `constraint_text` and `expression`, and drop `constraint_index`, which depends on history (fact 11);
   - indexes add `sql`;
   - `duckdb_tables().sql` is left out, because it records placement (P7) and a history-dependent constraint order. The fields above carry its content;
   - the history table and the `temp` catalog are excluded.

   The fingerprint covers what the canonical model drops: expressions, defaults, generation, view text and derived constraint names. ADR 0008 keeps the test snapshot and the runtime copy apart. A read takes about 3 ms on 30 tables (fact 11).

**Unsupported live objects** fail introspection with "Unsupported live schema object <kind> <schema.name>". In the file's catalog, that covers:

- sequences, user types and macros (`duckdb_sequences()`, `duckdb_types()` and `duckdb_functions()` without `internal`, all empty in a fresh database, fact 11);
- column types that `liveDataType` refuses, such as `JSON` or `GEOMETRY`.

Comments and tags are outside the model and ignored.

**Verification per stage.**

- **`applied`**: `verifySchema(liveCanonical, row.database_json, "applied")`, then exact equality of the live fingerprint with `row.catalog_json`. A fingerprint-only difference fails with "Database catalog differs from the last applied migration: <entries>", naming the engine version when it changed.
- **`desired`**: `verifySchema(liveCanonical, canonicalDatabaseSchema(desired), "desired")`.
- **Empty database.** On a run with no history, the file must hold no table, view or index and no schema other than `main`. Otherwise: "Refusing to apply to a nonempty database without migration history; apply to an empty database (adopt is not available for DuckDB)".

### Execution loop and executor operations

`apply` and `rollback` follow the PostgreSQL loop, with the file lock in place of the advisory lock:

1. Validate IDs and checksums, refuse a desired model with reserved names, and resolve the target.
2. Wait for the path's in-process turn, then open the file with the options above. Check the version and settings.
3. For each file: `BEGIN`, then create or validate the history and recheck the checkpoint.
4. Inspect. With no history, refuse a nonempty database. Verify the `applied` stage.
5. If no migration is pending, verify `desired` and `COMMIT`.
6. Otherwise check the script (Decision 3), execute it, inspect again, and verify `desired` after the last file or the previous snapshot for rollback.
7. Insert or delete the history row with the canonical model and the fingerprint, then `COMMIT` and read the tip back.

On any failure the driver sends `ROLLBACK`, closes the connection and the instance, and fails with the statement number. Earlier files stay committed, and the error lists them, as in SQLite.

| Operation    | In scope     | Reason                                                                                                                                                                     |
| ------------ | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apply`      | Yes          | DIA-14 item 1                                                                                                                                                              |
| `checkpoint` | Yes          | Read-only. It reads only `__uncutsql_migrations`; a missing file or table is `{ id: 0, sha256: null }`                                                                     |
| `rollback`   | Yes          | Decision 5                                                                                                                                                                 |
| `adopt`      | Not exported | Replaying a prefix needs a scratch database and intermediate snapshots. A follow-up can do it in a `:memory:` instance. The CLI reports "Driver does not support adoption" |
| `compact`    | Not exported | Needs a data dump and a restore check. A follow-up candidate, as for SQLite's `compact`                                                                                    |
| `extract`    | Not exported | The rendered expressions are outside the subset (fact 11), and the canonical model has none. The CLI reports "Driver does not support schema extraction"                   |

`executor: MigrationExecutor<DuckdbExecutionError> = { apply, checkpoint, rollback, dialect: "duckdb" }`. No member of `ExecutionResult` or `MigrationExecutor` changes.

### Harness reuse

The driver's tests import `@uncutsql/duckdb/native-testing`, as the PostgreSQL and MySQL drivers do with their dialect's harness. `tests/native/engine.ts` gains:

- **`withTarget(body)`**, which creates a fresh directory under the system temporary directory, passes `<dir>/target.duckdb` to `body`, and removes the directory afterward. Together with `skip`, it gives the suite's `NativeTargets`.
- **`target(directory)`**, which returns that path for tests that keep their own directory.

The harness keeps loading `@duckdb/node-api` lazily from `libs/duckdb`, and `UNCUTSQL_DUCKDB=off` skips the driver's native tests too.

## Decision 8 — Native test plan

**Dialect (`libs/duckdb/tests/`).**

- `migration.test.ts`, without an engine:
  - every diagnostic of Decision 1 has an `unsupported/<case>` fixture;
  - every row of the in-place table has a case that stays in place and one that rebuilds;
  - the closure covers a child, a grandchild and a self-reference;
  - indexes are restored around heavy changes;
  - every phase of Decision 2 has an ordering assertion;
  - an empty plan encodes to `""`, warnings and the envelope are rendered, and guards come first.
- `canonical.test.ts`: the reductions above, and stability under JSON restoration.
- `native.test.ts`, with the cases in `tests/native/migrations.ts`:
  1. **Corpus migrations.** Empty → fixture → empty, each script executed statement by statement inside one transaction. The canonical model and fingerprint of the migrated database equal a fresh one built from `fromDatabaseSchema(toDatabaseSchema(fixture))`.
  2. **Pair cases** in `tests/fixtures/migrations/<case>/`, with `before.sql`, `after.sql`, optional `decisions.json`, `seed.sql` and `check.sql`, and a golden `expected.sql`.
     - The up script turns the seeded before database into the fresh after state, and `check.sql` confirms data survived.
     - A down, when present, restores the before state.
     - The cases cover every row of the in-place table with and without blocking dependents, the rebuild closure, renames of tables with foreign keys, struct field additions, removals, reorders and case changes, the `ENUM`, `UNION`, `ARRAY` and `LIST` changes of fact 5, and views over altered tables.
  3. **Atomic failure.** A data-dependent failure (`ADD UNIQUE` over duplicates, `SET NOT NULL` over `NULL`, a failing cast) leaves the catalog snapshot unchanged.

**Driver (`libs/duckdb-driver/tests/`).**

- **Without an engine.** Splitting (strings, quoted names, comments, refused `e'…'`, dollar quotes and nested comments), the envelope, allowlist and reserved-name refusals, and target parsing (`:memory:`, schemes, Windows paths).
- **Native, in `native.test.ts`.**
  - The canonical live model of every valid fixture database equals `canonicalDatabaseSchema(toDatabaseSchema(fixture))`.
  - Unsupported live objects are refused.
  - The history table is created and validated, and malformed ones are rejected.
  - Apply, no-op and rollback, with the history and `checkpoint`.
  - Drift: a structural change is reported through `verifySchema`, and an expression-only one through the fingerprint.
  - An untracked nonempty database is refused.
  - A failing statement rolls back the whole file. The history is unchanged and the error names the statement.
  - The guard refuses a nonempty table and nothing is applied.
  - A child process that holds the file makes `apply` fail after the retry, with the message above. Two concurrent `apply` calls in one process record each migration once.
  - A child process that exits inside a migration transaction leaves the database at the previous migration, and the next `apply` succeeds.
  - The instance options hold: `ATTACH` inside a script is refused by the allowlist, and by the engine if executed directly.
  - `migrationConformance("DuckDB", { dialect, executor, schemas, targets })` with the harness's `NativeTargets`.

**CLI end-to-end (`apps/demo/tests/duckdb.test.ts`).** It runs the sequence of `apps/demo/tests/postgresql.test.ts`: `generate`, `apply`, an alteration that rebuilds a seeded table, `apply`, drift then a failing `apply`, and `down`. It also checks the "does not support" messages of `adopt`, `compact` and `extract`. `apps/demo/tests/coexistence.test.ts` gains DuckDB (`dialect`, `fromDatabaseSchema` and the `@uncutsql/duckdb/conformance` corpus).

## Decision 9 — Package boundaries and the CLI entry

- **New edge.** `scripts/check-codegen-boundaries.ts` gains `"duckdb-driver": ["conformance", "core", "duckdb"]`. Any SQLite, PostgreSQL, MySQL or CLI import is then an error, and conformance stays a test-only edge.
- **The dialect never imports `@duckdb/*` (invariant 8).** `duckdb` keeps `["codec", "conformance", "core"]`, so importing `@uncutsql/duckdb-driver` from it is an error. The existing ban keeps `@duckdb/*` out of `libs/duckdb/src` and `libs/conformance`. The driver's `src` imports `@duckdb/node-api`, which the ban does not cover, as `pg` in the PostgreSQL driver.
- **The driver owns the engine.** `@duckdb/node-api` `2.0.1-r.1` is a runtime dependency of the driver only (Decision 7).
- **CLI.** `libs/cli/src/official-plugins.json` gains `{ "dialect": "@uncutsql/duckdb", "drivers": ["@uncutsql/duckdb-driver"] }`, so `init` offers it without code changes. `cli: ["codec", "core"]` is unchanged, and `libs/cli/package.json` gains no DuckDB dependency.
- **Demo.** The demo depends on `@uncutsql/duckdb` and `@uncutsql/duckdb-driver` as dev dependencies.

## Decision 10 — Implementation slices

Each slice fits one session and ends with `pnpm check` green. It updates:

- the DIA-14 progress in `docs/roadmaps/dialects.md`;
- the checklists in `libs/duckdb/DEVELOPMENT.md` and, from slice 5, `libs/duckdb-driver/DEVELOPMENT.md`, and the `README.md` files when users see the change;
- a subsection of a "DIA-14: DuckDB migrations and driver" section in `docs/dialects-poc.md`, with the `libs/duckdb` type-check instantiation count.

Paths are relative to the repository root. No slice changes `libs/core`, `libs/codec`, the other dialects or their drivers.

1. **Probes.**
   - Files: `libs/duckdb/tests/native/probes.ts`, `libs/duckdb/tests/native.test.ts`.
   - Probes, each asserting the observations of the Context: P17 `ALTER TABLE` forms and one action per statement (fact 1); P18 `ADD COLUMN` constraints and `NOT NULL` on empty and nonempty tables (1); P19 key, check and foreign-key `ALTER`s and `DROP CONSTRAINT` (1); P20 blocking by an explicit index (2); P21 blocking by a referencing foreign key (2); P22 column-level refusals and the `DROP COLUMN` position rule (1, 2); P23 stale views (3); P24 foreign-key bookkeeping after renames and the rebuild of a parent with its children on a file (4); P25 nested-type actions and casts (5); P26 data-dependent casts (6); P27 rollback, the aborted transaction and its silent `COMMIT`, and a process that exits inside a transaction (7); P28 the `error()` guard and the same-instance insert (8); P29 file creation, open errors and locks across and within processes (9); P30 instance options (10); P31 the `duckdb_*` columns, derived names and `constraint_index` (11); P32 catalog read time (11).
   - A probe that contradicts this ADR returns the slice as `rescope`, and this ADR gains a dated revision note.
   - Docs: `docs/dialects-poc.md` records the results.
2. **Plan, encoder, canonical form and whole-object lowering.**
   - Files: `libs/duckdb/src/migration/plan.ts`, `lower.ts`, `encode.ts`, `canonical.ts` (with `liveDataType`), and `libs/duckdb/src/index.ts`.
   - Scope:
     - schemas, `CreateTable` in foreign-key order, `DropTable` children first, and indexes;
     - views with their closure, warnings and the envelope;
     - the namespace, trigger, reserved-name, retained-foreign-key, cycle and view diagnostics.
     - `AlterTable` and `RenameTable` fail with a temporary `UnsupportedAlteration` diagnostic. No `dialect` export yet.
   - Tests: `migration.test.ts`, `canonical.test.ts`, native corpus migrations, and pair cases for create and drop.
3. **In-place alterations.**
   - Files: `libs/duckdb/src/migration/alter.ts`, `lower.ts`, `encode.ts`.
   - Scope: the in-place table of Decision 1, the heavy and light split with index restoration, `RenameTable` in place, struct changes with their warnings, and `UnsupportedTypeChange`. A change that needs a rebuild still gives `UnsupportedAlteration`.
   - Tests: pair cases with seeds and checks for every in-place row, natively.
4. **Rebuilds, guards and the `dialect` export.**
   - Files: `libs/duckdb/src/migration/*`, `libs/duckdb/src/dialect.ts`, `libs/duckdb/src/index.ts`, `libs/duckdb/tests/conformance.test.ts` and `tests/package.test.ts`.
   - Scope: the rebuild procedure and closure, the copy statements, guards and `supportsDropGuards: true`, and `emptyDatabaseSchema`. `UnsupportedAlteration` is removed.
   - Tests: pair cases for every rebuild trigger and for renamed tables with foreign keys, guard success and failure natively, and the record's members.
   - Docs: "Migration script format" in `libs/duckdb/DEVELOPMENT.md`, and the user-visible scope in `libs/duckdb/README.md`.
5. **Driver scaffold, target, opening, locking and script protocol.**
   - Files: `libs/duckdb-driver/` (`package.json`, `tsconfig.json`, `tsdown.config.ts`, `README.md`, `DEVELOPMENT.md`, `src/index.ts`, `src/connection.ts`, `src/script.ts`, `src/error.ts`), `scripts/check-codegen-boundaries.ts`, `pnpm-lock.yaml`, and `libs/duckdb/tests/native/engine.ts` (`target`, `withTarget`).
   - Tests: non-native script and target tests. Native: instance options and settings, the version check, the cross-process lock with its retry and message, and in-process serialization. A package test asserts the dependencies and the equal pins.
6. **Live introspection and fingerprint.**
   - Files: `libs/duckdb-driver/src/inspect.ts`, `src/catalog.ts`.
   - Tests: native canonical equality for every valid fixture, unsupported live objects, exclusions, and fingerprint stability. The slice records the inspection time on the largest fixture and the rebuild measurement of Decision 7 in a reduced configuration, with the command for the full one.
7. **Execution: history, apply, checkpoint and rollback.**
   - Files: `libs/duckdb-driver/src/history.ts`, `src/index.ts`.
   - Tests: the driver's native list of Decision 8, including atomic failure, the guard, the interrupted process and `migrationConformance`.
   - Docs: driver `README.md` (target, single-writer rule, the in-process limit, privileges of the file system) and `DEVELOPMENT.md`.
8. **CLI entry and end-to-end.**
   - Files: `libs/cli/src/official-plugins.json` and its init tests, `apps/demo/package.json`, `apps/demo/tests/duckdb.test.ts`, `apps/demo/tests/coexistence.test.ts`, `pnpm-lock.yaml`, and `docs/architecture.md` (one paragraph under "Migration execution" on rebuilds and the file lock).
   - Tests: Decision 8's end-to-end sequence and coexistence, and a check that `libs/cli/package.json` has no DuckDB dependency.
9. **Closure.**
   - Files: `docs/roadmaps/dialects.md` (the first DIA-14 item can be ticked; the second needs semantic resolution), `docs/architecture.md` ("Portable engine and dialect adapters").
   - Checks: the full `pnpm check` and native timings, plus greps confirming that:
     - `libs/core/src` contains no `duckdb` token;
     - `libs/duckdb/src` imports no `@duckdb/` package;
     - `libs/cli` depends on no DuckDB package.

If a slice does not fit, it returns `rescope` with the split point. The natural splits are inside slices 3 (nested types) and 4 (guards and the export).

**Revision note (2026-12-01, DIA-14-14-a).** The probes P17–P32 corrected facts 1, 9, 10 and 11. No decision changes. The results are in [docs/dialects-poc.md](../dialects-poc.md#dia-14-14-migration-and-driver-probes).

- **Fact 1, `DROP COLUMN` of a `CHECK` column.** A column read by a `CHECK` that reads only that column, at column or table level (`CHECK (c > 0)`), is dropped, and the `CHECK` disappears silently from `duckdb_tables().sql`. A `CHECK` that also reads another column still blocks the drop ("Cannot drop column "c" because there is a CHECK constraint that depends on it"). Decision 1 keeps its rule: a `ColumnRemoved` whose column a `CHECK` of the before table reads is rebuilt. That stays correct and keeps the physical-set rule, since an unmatched before `CHECK` means a rebuild. The in-place drop with a single-column `CHECK` is not used.
- **Fact 9, `.wal` timing.** The `.wal` file appears at the first write, not when the file is opened. It is gone after a clean close.
- **Fact 10, `preserve_identifier_case`.** Set to `false` at creation, it reads back as `lowercase`.
- **Fact 11, names and `constraint_index`.** The derived foreign-key name is `<table>_<cols>_<refcols>_fkey`: `c2_x_id_fkey` is column `x` referencing `id`, in table `c2`. The `constraint_index` values are 0–4 in both histories of P31, in a different order, and they shift with the other tables of the same instance. The fingerprint already drops `constraint_index` (Decision 7), so nothing changes.
- **P32, catalog read.** The snapshot of 30 tables, indexes and views took 6.9 ms on the first read and 3.4 ms warm, against a 1000 ms bound.

## Rejected alternatives

- **Rebuilding every altered table.** It is simple, but it copies whole analytical tables for a default or a new column. The in-place table keeps rebuilds to what DuckDB cannot do.
- **Rebuilding under a temporary name and renaming**, as SQLite does. Renaming a table that holds a foreign key corrupts the parent's record (fact 4).
- **Per-statement progress and resumption**, as in MySQL. DuckDB DDL is transactional (fact 7), so a failed migration leaves nothing to resume.
- **Committing after an error**, or trusting `COMMIT`'s result alone. DuckDB reports success and commits nothing (fact 7).
- **Derived constraint names, `CONSTRAINT` prefixes or renaming steps.** DuckDB drops declared names, derives them on read, and never needs one in a statement (P7, fact 11).
- **A cast table with `UnsupportedTypeChange` for every pair**, as in PostgreSQL. DuckDB checks casts against the data (fact 6) and the failure is atomic, so a warning is enough. The one static failure, a struct keeping no field, has its diagnostic.
- **Struct field actions (`ADD COLUMN s.f`, `RENAME COLUMN s.a TO b`).** Core reports a field rename as a changed type, not a rename. `SET DATA TYPE`, which matches fields by name, gives the same result for additions, removals and reorders in one action (fact 5).
- **A guard through a temporary checked table**, or no guards. `error()` is one plain statement inside the transaction (Decision 4).
- **`DuckDBInstance.fromCache`.** It shares the database with application connections in the process, which voids the guard, and fails on differing options (facts 8 and 9).
- **An advisory lock table or a lock file.** DuckDB's own file lock already excludes other processes (fact 9). Only in-process serialization is added.
- **A `duckdb:` URL form.** No query, host or option would follow the scheme. A path, as for SQLite, is what users type.
- **Comparing `duckdb_tables().sql` in the fingerprint.** It depends on placement and on history (P7, fact 11), and the other fields carry its content.
- **`adopt`, `compact` and `extract` now.** See Decision 7.

## Consequences

- **Core, CLI and invariants.** No core type or signature changes, and `libs/core/src/dialect.ts` keeps its wording. In-place alteration, rebuilds and transactional DDL stay inside the DuckDB dialect and driver (invariant 7). The dialect never imports `@duckdb/*` (invariant 8). Every change DuckDB cannot make in place is rebuilt, and the static refusals are diagnostics (invariant 10). The CLI gains one `official-plugins.json` entry and no dependency or code path.
- **Atomic migrations.** A DuckDB migration applies completely or not at all, including rebuilds of several tables.
- **Rebuild cost.** Changes outside the in-place table copy every row of the table and of the tables that reference it, through the `temp` catalog, inside one transaction. A heavy change on a table with explicit indexes rebuilds those indexes. Warnings name both costs, and slice 6 measures them.
- **Single writer.** A migration needs exclusive access to the file. An application process that holds the file blocks `apply` with an actionable message, and an application must not open the file in the driver's own process during a run.
- **Names.** Derived constraint names follow table and column renames on their own. Users cannot name constraints, as ADR 0013 decided.
- **DIA-08 extraction candidates** (named only): the rebuild procedure, if another dialect needs one with copies under final names, and the transaction-envelope script checks shared with PostgreSQL.
- **Follow-ups:** the semantic-resolution ADR (ADR 0013 Decision 9, item 2), `adopt` and `compact` on a `:memory:` scratch instance, and the probes of the next pin (2.1).
