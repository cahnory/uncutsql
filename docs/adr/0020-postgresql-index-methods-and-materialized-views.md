# ADR 0020 — PostgreSQL index methods, operator classes, INCLUDE and materialized views in the model

**Accepted (PGA-08-1, 2026-12-01).** This ADR makes the model decisions that [ADR 0019](0019-postgresql-adoption-priorities.md) Decision 2 and its Consequences defer to PGA-08: `USING` access methods, operator classes, `INCLUDE` and materialized views. It also fixes their migrations, drift and implementation slices. Statements about PostgreSQL behavior are hypotheses. The slice that implements each one confirms it with native probes on the pinned PostgreSQL 18.7 server. Corpus counts come from the [corpus report](../postgresql-corpus-report.md) or from corpus inspection (an `rg` count over `apps/postgresql-corpus/corpus`).

## Context

- **Core model.** `DatabaseIndex` has only `key`, `name`, `terms`, `unique` and `where` (`libs/core/src/model.ts:30-36`). `DatabaseTable.options` (`:44-45`) and `DatabaseNamespace.options` (`:73-74`) are namespaced maps "without teaching core their meaning". Their keys use a dialect prefix: `sqlite:STRICT`, `mysql:charset`, `postgresql:predefined`. `DatabaseView` has `columns`, `identity`, `name` and `query`, and no options (`:48-53`).
- **Strict decoding.** `decodeDatabaseSchema` lists the allowed fields of an index (`libs/core/src/decode.ts:91-101`) and of a view (`:120-129`), and rejects every other field. `IndexChanged` compares `unique`, `terms` and `where` (`libs/core/src/diff.ts:296-305`). `ViewChanged` compares `columns` and `query` (`:375-384`). The CLI lock embeds a core-decoded model under `formatVersion: 2` (`libs/cli/src/lock.ts:17`, `:52`).
- **PostgreSQL today.** `CREATE INDEX` rejects `USING` (`libs/postgresql/src/codecs/create-index.ts:86-88`), an operator class after a term (`:147-150`), and `INCLUDE`, `NULLS [NOT] DISTINCT`, `WITH (…)` and `TABLESPACE` (`:91-97`). `CREATE VIEW` rejects `MATERIALIZED` (`libs/postgresql/src/codecs/create-view.ts:56`). Index terms drop the default `ASC` and nulls ordering (`libs/postgresql/src/model/indexes.ts:22-32`). `indexSyntax` refuses a term with an unknown key (`:48-59`).
- **Comparison.** `sameIndexDefinition` compares `terms`, `unique` and `where` (`libs/postgresql/src/migration/canonical.ts:374-378`). `canonicalIndex` reduces a term to its column or `{ expression: null }` with order, nulls and collation, and reduces `where` to presence (`:525-542`). `canonicalView` keeps only the identity (`:568-572`). Lowering drops and recreates an `IndexChanged` index unless it is equal after renames (`libs/postgresql/src/migration/lower.ts:984-1005`). It also drops an index that reads a removed column (`:1007-1010`). Views are ordered by `viewReferences` (`:88`).
- **Driver.** The index query already reads `am.amname`, `indnkeyatts`, `indnatts` and `pg_get_indexdef` (`libs/postgresql-driver/src/inspect.ts:91-119`). `indexModel` refuses any method other than btree, any `INCLUDE`, any `NULLS NOT DISTINCT` and any text left after a term, which includes an operator class (`:439-501`). Relation kind `m` is refused as "materialized view" (`:506-514`). The migration script format accepts body statements by their leading keywords (`libs/postgresql/DEVELOPMENT.md`, [Migration script format](../../libs/postgresql/DEVELOPMENT.md#migration-script-format); `libs/postgresql-driver/src/script.ts:174`).
- **Other dialects.** MySQL rejects `USING BTREE | HASH` (`libs/mysql/src/codecs/create-table/table-elements.ts:69-75`) and the view characteristics `ALGORITHM`, `SQL SECURITY` and `WITH CHECK OPTION` (`libs/mysql/src/codecs/create-view.ts:90-96`). The index writers handle unknown index fields differently:
  - MySQL and MariaDB `indexSyntax` refuses any index field outside its list (`libs/mysql/src/model/constraints.ts:341-357`).
  - DuckDB `indexSyntax` checks individual fields (`libs/duckdb/src/model/indexes.ts:62-90`), and its `fromDatabaseSchema` refuses any model that does not read back as itself (`libs/duckdb/src/database.ts:295-315`).
  - SQLite `indexesFromDatabaseSchema` copies the known fields and ignores the rest. Nothing checks that the indexes read back (`libs/sqlite/src/indexes.ts:23-56`). SQLite migrations reuse that function (`libs/sqlite/src/migration.ts:184`), so an unknown index field would be dropped silently today.
- **Corpus.** `USING method` blocks 10 of 15 schemas (605 occurrences, rank 1). Corpus inspection finds 557 `USING btree`, 74 `gin`, 3 `gist` and 1 `hnsw`, and no `hash`, `brin` or `spgist`. Operator classes found: `uuid_ops` 38, `text_ops` 33, `gin_trgm_ops` 19, `jsonb_path_ops` 13, `text_pattern_ops` 7, `timestamp_ops` 2, `enum_ops` 2 and `vector_cosine_ops` 1. The explicit `uuid_ops` and `text_ops` are Drizzle output on btree columns of their own types (`dittofeed`). `INCLUDE`: 1 schema, 3 occurrences, columns only. `MATERIALIZED VIEW`: 1 schema (`pagila`). It is written `… WITH NO DATA` and carries `CREATE UNIQUE INDEX rental_category ON public.rental_by_category USING btree (category)`. Storage parameters `WITH (…)`: 3 occurrences.

## Decision 1 — `USING btree` is kept in the AST and has no model value

- **AST.** `CreateIndex` gains an optional `method`: the folded access method name, present exactly when `USING` was written (`USING btree`, `USING GIN` → `gin`). Formatting writes `USING method` when it is present and nothing when it is absent. `format(parse(x))` stays a fixed point, and pg_dump files keep `USING btree`. `IF NOT EXISTS` sets the precedent: it is kept in the AST and has no model meaning (ADR 0003 Decision 3).
- **Model.** `btree` is the default and is never stored. `USING btree` and no `USING` give the same `DatabaseIndex`, without the `postgresql:method` option of Decision 2. Live introspection also omits `btree`, so drift and `pg_get_indexdef` agree. `fromDatabaseSchema` writes no `USING` for a btree index, so extracted files have one deterministic spelling (invariant 7).
- **Rejected: store `"btree"` in the model.** Every model would then need an explicit default, or the diff would have to equate absence with `btree`. Core would then know a PostgreSQL default.
- **Rejected: drop `USING btree` from the AST.** Formatting would rewrite 557 corpus lines that it parsed, which is against ADR 0019 Decision 3 ("the formatter encodes the AST it parsed").

## Decision 2 — Non-default access methods and the index options map

**Accepted methods.** `btree`, `hash`, `gist`, `spgist`, `gin` and `brin`, which are the index access methods built into PostgreSQL (hypothesis: `pg_am` of a fresh 18.7 cluster with `amtype = 'i'`). `spgist` is included even though the corpus has none. It needs no extension, and leaving it out would draw an arbitrary line inside the built-in set. Method names are bare identifiers that fold to lower case. A quoted name that is not one of the six is rejected as unknown.

**Method capabilities.** `toDatabaseSchema` gives a diagnostic for a combination that the method's `pg_am` properties forbid: `UNIQUE` without `amcanunique`, more than one term without `amcanmulticol`, `ASC`/`DESC`/`NULLS` without `amcanorder`, and `INCLUDE` without `amcaninclude` (hypothesis: only btree is unique and ordered, `hash` takes one column, and btree, gist and spgist accept `INCLUDE`). PGA-08-3 records the table from native probes. Without it, such an index would fail only when the migration is applied.

**Extension methods** (`hnsw`, `ivfflat`, `bloom`, `rum`) are rejected with their name until PGA-05, for example `USING hnsw (index access methods from extensions are not supported yet)`. PGA-05 decides how a declared extension adds methods. The driver refuses an index of any other method with its name, as `unsupported("index", …)` does today.

**Core field: `DatabaseIndex.options`.**

```ts
export interface DatabaseIndex {
  readonly key: string;
  readonly name: string;
  /** Namespaced keys retain vendor-specific index features without teaching core their meaning. */
  readonly options?: { readonly [key: string]: SchemaValue };
  readonly terms: readonly SchemaValue[];
  readonly unique: boolean;
  readonly where: SchemaValue;
}
```

- **Shape.** The field has the same contract as `DatabaseTable.options`: keys carry a dialect prefix (`postgresql:method`, `postgresql:include`, `mysql:using`), and core never reads their meaning. PostgreSQL writes `postgresql:method` as a string only when the method is not btree.
- **Optional.** An absent `options` and `{}` are the same value. Dialects omit the field when it would be empty. Existing models, JSON snapshots, locks and every dialect's `toDatabaseSchema` output therefore do not change.
- **Decoding and validation.** `decodeDatabaseSchema` adds `options` to the index fields and validates it with `properties()`, as for tables. `validateDatabase` does not change.
- **Diff.** `IndexChanged` also fires when `!schemaValueEqual(old.options ?? {}, index.options ?? {})`.
- **CLI lock.** `formatVersion` stays `2`. Every existing lock decodes unchanged. An older CLI that reads a lock with index options fails with core's unknown-field error, so the newer lock is never misread silently. A bump would invalidate every existing lock for a field that only adds information.
- **Rejected: a typed `method?: string` field.** Each dialect has its own defaults and names (PostgreSQL `btree`, MySQL `BTREE`), so core would either interpret them or store values whose equality is dialect-defined. It would also add a typed field for each later index feature (`INCLUDE`, `NULLS NOT DISTINCT`, storage parameters).
- **Rejected: putting the method in each term.** The method belongs to the index, not to a term, and every term would repeat it.

**Refusal in other dialects (invariant 2).** Each writer refuses an index whose `options` holds a key it cannot write, and names the index and the key, for example `Index users_email of main.users has option postgresql:method, which SQLite cannot write`. The writers are SQLite `indexesFromDatabaseSchema` (also used by D1 and libSQL), MySQL and MariaDB `indexSyntax`, DuckDB `indexSyntax`, and PostgreSQL `indexSyntax` for keys of other dialects. Migration planners reach indexes through these same writers (SQLite `migration.ts:184`, MySQL `lower.ts:432` and `:530`, DuckDB `alter.ts:738`), so `planMigration` refuses as well. PGA-08-2 tests both paths in each dialect. SQLite most needs the refusal, because nothing else would catch the option there today.

**Second consumer (invariant 6, ADR 0003 Decision 3).** MySQL and MariaDB `USING BTREE | HASH`, recorded as `mysql:using`. Hypothesis to confirm: InnoDB builds a BTREE for `USING HASH` while `SHOW CREATE TABLE` keeps the written type. `information_schema.STATISTICS.INDEX_TYPE` says `BTREE`. The slice that implements this decides which value the driver introspects, or rejects `USING HASH` on InnoDB as a form the server does not keep. This consumer is **not** one of the slices listed in Decision 7. A later planning run adds it as a PGA-08 slice in `libs/mysql`, `libs/mariadb` and `libs/mysql-driver`, and PGA-08 does not close before it is done.

## Decision 3 — Operator classes stay in the PostgreSQL index term

- **Place.** `IndexTerm` gains an optional `opclass` after `COLLATE` and before `ASC`/`DESC`, as PostgreSQL orders them. The model term gains an `opclass` key. Terms are dialect-owned `SchemaValue`s, so core does not change.
- **Built-in classes only.** The dialect has a static table of the operator classes of the six built-in methods, with each class's method, input type and `opcdefault`. PGA-08-4 generates it from `pg_opclass` on PostgreSQL 18.7 and checks it in the native suite. Any other name is rejected with its name, for example `operator class gin_trgm_ops (operator classes from extensions are not supported yet)`. That covers `gin_trgm_ops`, `vector_cosine_ops` and `enum_ops` (a user enum, PGA-04). Accepting extension classes by name would put into the model a value that depends on an extension the schema does not declare (invariant 3). PGA-05 revisits this together with extension methods.
- **Qualified names.** `pg_catalog.name` is accepted and stored unqualified. Any other schema is rejected, because user-defined operator classes need `CREATE OPERATOR CLASS`, which is out of scope.
- **Parameters.** Operator class parameters `name(param = value)`, for example `gist tsvector_ops(siglen = …)`, are out of scope and rejected with their name. The corpus has none.
- **Default classes are normalized away.** `pg_get_indexdef` omits an operator class that is the default for the term's type and method (hypothesis). `toDatabaseSchema` drops a written class in two cases:
  - for a column term, when the class is the default for the column's declared type and the index method, because the column type is known when the index is modelled;
  - for an expression term, whose type the dialect does not infer, when the class is the default for some input type of the method (hypothesis: PostgreSQL then accepts it only on a type where it is also the default, or on a binary-coercible one such as `varchar` with `text_ops`).

  PGA-08-4 probes both cases natively. If a counterexample appears, the expression rule narrows and the mismatch shows as drift, never silently. Drizzle's `"workspaceId" uuid_ops` therefore gives the same model as `"workspaceId"`.

- **Comparison.** `canonicalTerm` keeps `opclass`. The driver adds `opcname` and `opcdefault` from `pg_index.indclass` joined to `pg_opclass`, matches ` opclass` in the `pg_get_indexdef` text after the collation, as it does for `COLLATE`, and sets `opclass` only when the definition writes one. It refuses, by name, any class missing from the built-in table.
- **Rejected: keep every written class.** `(a uuid_ops)` and `(a)` would differ in the model and match in the database, so every Drizzle index would drift.
- **Rejected: store the resolved class on every term.** Each `fromDatabaseSchema` output would grow by a class that users never write, and models that already exist would change.

## Decision 4 — `INCLUDE` is an index option

- **Model.** `INCLUDE (column [, …])` is stored as `postgresql:include` in `DatabaseIndex.options`: an array of column keys in written order, omitted when empty. Only plain columns are allowed, as in PostgreSQL. Among UncutSQL's dialects only PostgreSQL has `INCLUDE`, so a core `include` field would have no second consumer (invariant 6).
- **AST and formatting.** `CreateIndex` gains an optional `include`, written after the term list and before `WHERE`.
- **Semantic keys.** A unique index with `INCLUDE` is unique on its key terms only. `semantic/keys.ts` reads `terms` and does not change.
- **Introspection.** When `indnatts > indnkeyatts`, the driver reads the columns at `indkey` positions `indnkeyatts + 1 … indnatts` and matches ` INCLUDE (…)` in `pg_get_indexdef` before ` WHERE`.
- **Migration.** A renamed column is renamed in `postgresql:include` too (`renameIndex`). An index whose `INCLUDE` reads a removed column is dropped, like an index whose term reads one (`lower.ts:1007-1010`).
- **Out of scope:** `INCLUDE` on `UNIQUE` and `PRIMARY KEY` constraints, which stays rejected with the other constraint index parameters (ADR 0003 Decision 3).
- **Rejected: a core `include` field.** It would have a single consumer.

## Decision 5 — Migrations and drift for Decisions 1 to 4

- A change of method, operator class or `INCLUDE` makes the core diff report `IndexChanged`. Lowering drops the index and creates it again, as for any other `IndexChanged` (`lower.ts:984-1005`). No `ALTER INDEX` form is added.
- `sameIndexDefinition` also compares `options ?? {}`, so a rename-only change still emits no drop and create. Operator classes take part through `terms`.
- `canonicalIndex` keeps `options` (method and include) and each term's `opclass`. A parsed schema and live introspection then give equal canonical models: neither has `btree`, neither has a default operator class, and both keep `INCLUDE` in written order.
- `renameIndex` renames `postgresql:include` columns.
- The driver introspects the method (`am.amname`, omitted for btree), operator classes (Decision 3) and `INCLUDE` (Decision 4). It keeps refusing, by name, what the model does not cover: `NULLS NOT DISTINCT`, storage parameters, extension methods and extension operator classes.
- `NULLS [NOT] DISTINCT` and `WITH (…)` storage parameters stay out of PGA-08's slices. They fit into the same options map later, without a core change.

## Decision 6 — Materialized views

- **Model: `DatabaseView.options`.** A materialized view is a `DatabaseView` whose `options` has `postgresql:materialized: true`. `DatabaseView` gains `options?: { readonly [key: string]: SchemaValue }`, with the same contract as the index map: optional, absent equals `{}`, decoded with `properties()`, and included in `ViewChanged` as `options ?? {}`. Codegen treats a materialized view as a view, since its rows are read-only as far as UncutSQL knows.
- **Second consumer of the view map:** MySQL and MariaDB view characteristics. `SQL SECURITY DEFINER | INVOKER` and `WITH [CASCADED | LOCAL] CHECK OPTION` are both rejected today (`libs/mysql/src/codecs/create-view.ts:90-96`). PostgreSQL's own `WITH CHECK OPTION` and `security_invoker` can use the map later. Like the index consumer, the MySQL slice is outside Decision 7. A later planning run adds it, and PGA-08 does not close before it is done.
- **Rejected alternatives:**
  - A typed `materialized?: boolean` field would have one consumer.
  - A separate `materializedViews` collection would be a new core object kind with no second dialect.
  - Modelling a materialized view as a `DatabaseTable` would give the diff column and constraint operations that PostgreSQL cannot run on a materialized view.
- **`WITH [NO] DATA`.** The AST keeps it as written, and formatting writes it back. pg_dump writes `WITH NO DATA` on every schema-only dump (`pagila`). It has no model value. Population is data state that `REFRESH` changes, and live `relispopulated` would otherwise drift after the first refresh. Migrations create materialized views `WITH DATA`, PostgreSQL's default, so the view can be queried after `apply`. The PostgreSQL README states both facts. `REFRESH MATERIALIZED VIEW` stays the user's job, and it stays rejected in schema files as a data operation.
  - Rejected: storing the population state, for the drift reason above.
  - Rejected: refusing `WITH NO DATA`, which would block every pg_dump file that has a materialized view.
- **Indexes on materialized views: out.** A materialized view has no `indexes` field, and adding one is a core change with no second consumer. `CREATE INDEX` on a materialized view gets a named diagnostic ("indexes on materialized views are not supported yet") instead of `UndeclaredTable`. The driver refuses such an index by name. The `pagila` statement stays blocked. A later planning run may add a slice that decides between `DatabaseView.indexes` and another shape.
- **Migration.**
  - Create and drop: `CREATE MATERIALIZED VIEW` and `DROP MATERIALIZED VIEW`.
  - There is no `OR REPLACE` form, so a change of query or columns (`ViewChanged`) is always a drop and a create. A change between plain and materialized is a drop of one kind and a create of the other.
  - Materialized views join the existing view dependency graph (`viewReferences`, cycle diagnostic), since either kind may read the other. Views that depend on a recreated materialized view are dropped first and created again after it.
  - Each recreate emits a warning: `Materialized view s.v is recreated: its contents are recomputed by the new query inside the migration transaction`. A create emits the same cost warning, without "recreated".
- **Script format contract.** The driver accepts two more leading keywords: `CREATE MATERIALIZED VIEW` and `DROP MATERIALIZED VIEW`. This is a contract change. It goes under [Migration script format](../../libs/postgresql/DEVELOPMENT.md#migration-script-format) and in the breaking changes of `libs/postgresql/DEVELOPMENT.md`: an older driver refuses scripts that contain these statements, so dialect and driver versions move together. `REFRESH` is not added. (Amended by ADR 0061 Decision 5.5, PGO-05-6: the driver also accepts `ALTER MATERIALIZED VIEW` and `REFRESH MATERIALIZED VIEW [CONCURRENTLY]`.)
- **Introspection.** Relation kind `m` leaves the refused kinds. It becomes a `DatabaseView` with `options: { "postgresql:materialized": true }` and `query: null`, as plain views get today. `canonicalView` keeps `options`, so drift detects a change of kind.
- **Other dialects refuse** a view whose `options` holds a key they cannot write, with the view and key named. This applies to SQLite `views.ts`, MySQL and MariaDB `model/views.ts`, and DuckDB `model/views.ts`, in both `fromDatabaseSchema` and `planMigration`. PostgreSQL refuses keys of other dialects.

## Decision 7 — Implementation slices

| Slice     | Scope                                                                                                                                                                     | Files                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PGA-08-2  | `DatabaseIndex.options` (Decision 2): model, decoding, `IndexChanged`; named refusal in every other index writer and planner                                              | `libs/core/src/model.ts`, `decode.ts`, `diff.ts` and their tests, `libs/core/DEVELOPMENT.md`; `libs/sqlite/src/indexes.ts`; `libs/mysql/src/model/constraints.ts` (shared by `libs/mariadb`); `libs/duckdb/src/model/indexes.ts`; `libs/postgresql/src/model/indexes.ts` (refuses every key until PGA-08-3); tests in `libs/sqlite`, `libs/mysql`, `libs/mariadb`, `libs/duckdb` and `libs/postgresql` |
| PGA-08-3  | Access methods (Decisions 1, 2 and 5): `method` in the AST, `postgresql:method`, capability diagnostics, extension methods rejected by name, comparison and introspection | `libs/postgresql/src/codecs/create-index.ts`, `src/model/indexes.ts`, `src/database.ts`, `src/migration/canonical.ts`; `libs/postgresql-driver/src/inspect.ts`; native, migration and driver tests; `libs/postgresql/README.md` and `DEVELOPMENT.md`; corpus report and [adoption record](../postgresql-adoption.md)                                                                                   |
| PGA-08-4  | Operator classes (Decision 3): `opclass` in the term, the built-in class table, default normalization, introspection                                                      | `libs/postgresql/src/codecs/create-index.ts`, new `src/model/operator-classes.ts`, `src/model/indexes.ts`, `src/migration/canonical.ts`; `libs/postgresql-driver/src/inspect.ts`; tests, docs and corpus record as in PGA-08-3                                                                                                                                                                         |
| PGA-08-7  | `INCLUDE` (Decision 4)                                                                                                                                                    | `libs/postgresql/src/codecs/create-index.ts`, `src/model/indexes.ts`, `src/migration/canonical.ts` (`renameIndex`, `canonicalIndex`), `src/migration/lower.ts` (removed columns); `libs/postgresql-driver/src/inspect.ts`; tests, docs and corpus record                                                                                                                                               |
| PGA-08-9  | `DatabaseView.options` in core, other-dialect view refusals, and `CREATE MATERIALIZED VIEW … [WITH [NO] DATA]` syntax and model (Decision 6)                              | `libs/core/src/model.ts`, `decode.ts`, `diff.ts` and tests; `libs/sqlite/src/views.ts`; `libs/mysql/src/model/views.ts`; `libs/duckdb/src/model/views.ts`; `libs/postgresql/src/codecs/create-view.ts`, `src/model/views.ts`, `src/database.ts` (diagnostic for an index on a materialized view); tests and docs in each package; corpus record                                                        |
| PGA-08-10 | Materialized-view migrations, script format and driver (Decision 6)                                                                                                       | `libs/postgresql/src/migration/lower.ts`, `plan.ts`, `encode.ts`, `canonical.ts` (`canonicalView`); `libs/postgresql/DEVELOPMENT.md` (script format, breaking changes) and `README.md`; `libs/postgresql-driver/src/script.ts`, `src/inspect.ts`; migration, native and driver tests                                                                                                                   |

PGA-08-3, -4 and -7 depend on PGA-08-2, and PGA-08-10 on PGA-08-9. PGA-08-4 needs PGA-08-3, because operator classes are found behind `USING` in the corpus and the class table is keyed by method.

**Slices outside this list**, which a later planning run adds:

- the MySQL and MariaDB `mysql:using` consumer of the index map (Decision 2);
- the MySQL and MariaDB view-characteristics consumer of the view map (Decision 6);
- optionally, indexes on materialized views (Decision 6).

PGA-08 does not close before the first two are done.

## Consequences

- Core gains two optional maps, `DatabaseIndex.options` and `DatabaseView.options`, with the contract of `DatabaseTable.options`. Existing models, snapshots and locks stay valid, and the lock format version does not change.
- Every other dialect now refuses index and view options by name. SQLite's index writer gains a check that it lacks today.
- `USING btree`, the most blocking form of the corpus, is accepted with no model change. Its slice should move the report the most. The forms behind it (operator classes, `INCLUDE`, extension methods) then become visible in the re-run report, as ADR 0019 Decision 2 expects.
- `gin_trgm_ops`, `vector_cosine_ops`, `hnsw` and `enum_ops` stay rejected by name until PGA-05 and PGA-04. Indexes on materialized views, `NULLS NOT DISTINCT` and storage parameters stay rejected.
- The PostgreSQL migration script format gains two leading keywords, a recorded breaking change for drivers that read scripts.
- Migrations populate materialized views inside the transaction. On large tables, a create or recreate costs the time of the query, and the warning says so.
