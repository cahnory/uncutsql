# ADR 0048 — Data flow model

**Accepted (2026-12-07).** This ADR decides the analysis layer that describes what a migration's data statements do to values and rows: its vocabulary, how dialects produce it, how statements compose, and which checks read it. Finalize's checks ([ADR 0046](0046-data-statements-in-migrations.md), [ADR 0047](0047-migrate-answer-and-expand-fill-contract.md)), fit guards ([ADR 0049](0049-fit-guards-and-cost-preview.md)) and rebase ([ADR 0050](0050-rebase-of-data-migrations.md)) build on it. The [data migrations roadmap](../roadmaps/data-migrations.md) tracks implementation. Paths refer to `roadmap/data-migrations` at `69c426e9`.

## Context

The schema model describes what exists. It is derived from the AST and core diffs it without knowing the dialect:

```
DDL AST ──Dialect.toDatabaseSchema──▶ DatabaseSchema (core) ──diffDatabases──▶ changes
```

Nothing describes what data statements do. The interim checks of ADRs 0046 and 0047 work on statement classes and read/write sets, which cannot tell a fill from a rebuild copy (both `INSERT … SELECT`), cannot see that a conditional `UPDATE` only fills `NULL`s, and cannot see an implicit conversion at an assignment. What exists to build on: `SemanticValueDomain` (`libs/core/src/semantic.ts`: numeric bounds, enum labels, `advisory` / `enforced` / `unconstrained` enforcement, no text length bounds), SQLite name resolution (`libs/sqlite/src/data-resolution.ts`), ADR 0042's per-dialect cast classification (`libs/sqlite/src/type-change.ts`, `libs/postgresql/src/migration/casts.ts`), and the optional-hook pattern of `Dialect.editStatements` (`libs/core/src/dialect.ts:93`).

## Decision 1 — A derived model, stored nowhere

```
DML AST + structure at the statement ──Dialect.toDataFlow──▶ DataFlow (core) ──checks──▶ findings
```

The data flow model is derived from the SQL like the schema model, and stored nowhere. The same statement always yields the same flow, whatever wrote it. Example, a SQLite rebuild copy:

```sql
INSERT OR ROLLBACK INTO "__new_users" (id, age) SELECT id, CAST(age AS INTEGER) FROM users;
```

```
write   insert into __new_users
rows    from users, total, one-to-one
id      ← users.id                                   (integer → integer)
age     ← Convert(users.age, text → integer, sqlite)  may not fit: 'abc' → 0
```

## Decision 2 — Vocabulary

**Per statement:**

- **Write**: `insert`, `update`, `delete`, `truncate`, or none (`SELECT`, `LOCK TABLE`).
- **Target**: the relation written, by schema-model identity.
- **Rows**: source relations and a row shape: `total` (every source row yields exactly one written row), `filtered(cond)` (some rows skipped; for `UPDATE`, the others keep their value), `may multiply` (a join or set-returning call), `opaque`. Orthogonal **`may abort`** flag: `INSERT OR ROLLBACK` meeting a violation, a cast that errors.
- **Assignments**: for each written column, a value expression. An `INSERT` that omits a column assigns its default explicitly.
- **Reads**: every column read, conditions included.
- **Side writes**: tables written by triggers and foreign-key actions the statement fires, at first as `Opaque` side writes on those tables (Decision 7, D2).

**Value expressions**, dialect-neutral:

| Node                                | Meaning                                                                                                                                       |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `Column(relation, column, version)` | A value read; `version` is the state of the column (Decision 4).                                                                              |
| `Literal(value)`, `Null`            | Constants.                                                                                                                                    |
| `Convert(kind, from, to, failure)`  | `kind`: explicit cast, guarded cast, or **implicit** (assignment cast, SQLite affinity). `failure`: error, NULL or garbage, from the dialect. |
| `Call(function, args)`              | A function core knows the value semantics of (`substr`, `lower`, `coalesce`, concatenation…).                                                 |
| `Case(branches, else)`              | Conditionals, including the `UPDATE … WHERE` merge.                                                                                           |
| `Opaque(reads)`                     | Anything not modeled: reads the listed columns, may produce any value.                                                                        |

- **Implicit conversions are explicit nodes**, added at the assignment: text into a SQLite non-STRICT `INTEGER` column, `numeric` into a PostgreSQL `integer` column. This is where the DBMS coerces silently.
- **Erroring is an effect, not a value.** `Convert` and `Call` carry a `may error` flag aggregated into the statement's `may abort`, never into value domains.
- **Volatile values** (`now()`, `random()`, sequences, identity) are `Call` nodes marked volatile: equal to themselves for classification, never "provably lossless".

**Types (decided 2026-12-07).** In `libs/core/src/data-flow.ts`, exported by core: `StatementFlow = DataFlow | StructureFlow`.

- `DataFlow` has:
  - `document?` and `statement`;
  - `write`: `insert` | `update` | `delete` | `truncate` | `none`;
  - `target?: TableIdentity`;
  - `rows: { sources: TableIdentity[]; shape }`, where `shape` is `total` | `filtered` (with a `Condition`) | `may multiply` | `opaque`;
  - `mayAbort: boolean`;
  - `assignments: { column; value: ValueExpression }[]`; an `INSERT` lists every target column, and omitted ones are assigned their default;
  - `reads: "every table" | ColumnRef[]`, conditions included;
  - `sideWrites: "every table" | TableIdentity[]`;
  - `guard?`, set only by the dialect for its own generated check forms, which it recognizes by their exact parsed shape as it would any statement. It is one of:
    - `{ kind: "drop" | "type_change"; table: TableIdentity; column?: string }`, a guard on one table's or column's data;
    - `{ kind: "integrity"; table?: TableIdentity }`, a check the generated migration runs on the database as a whole rather than on one column's data (amended 2026-12-07, see "Generated SQLite forms").
- `ValueExpression` is one of:
  - `Column { table; column; version? }`;
  - `Literal { value: SchemaValue }` and `Null`;
  - `Convert { kind: explicit | guarded | implicit; from; to; failure: error | null | garbage; mayError; value }`, with `from` / `to` printed as the dialect's `typeChange.displayTypes` prints types;
  - `Call { function; args; volatile; mayError }`, where `function` is a neutral name core knows (`substr`, `lower`, `upper`, `trim`, `coalesce`, `concat` for `||`, …); any other function is `Opaque`;
  - `Case { branches: { when: Condition; then }[]; else }`;
  - `Opaque { reads: ColumnRef[] }`.
- `Condition` is one of: `IsNull { value; negated }`, `Compare { op; left; right }`, `And`, `Or`, `Not`, `OpaqueCondition { reads }`.
- `ColumnRef = { table: TableIdentity; column: string }`, with names as they are at the statement.
- Structural statements reach composition (Decision 4) as `StructureFlow { document?; statement; steps }`. The steps are:
  - `TableCreated { table; columns: { column; content }[] }`;
  - `TableRenamed { from; to }` and `TableDropped { table }`;
  - `ColumnAdded { table; column; content }`, where `content` is its default or `Null`;
  - `ColumnRenamed { table; from; to }` and `ColumnDropped { table; column }`;
  - `ColumnConverted { table; column; value; classification? }`, for `USING` or the dialect's in-place conversion, with `classification` from the dialect's `typeChange.classify`;
  - `TypeDropped { type }`;
  - `Opaque { tables: "every table" | TableIdentity[] }`, for a structural statement whose effect on content is not modeled.

  A statement with no effect on content (index, comment, trigger, view, grant…) has no step.

Reason: Decision 4 composes ADD, RENAME, DROP, rebuild copies and `USING` statement by statement; carrying them as steps keeps core free of SQL.

**Generated columns (decided 2026-12-07).** A generated column holds no data of its own: it is a computation. The structural loss check never requires an answer or a read for it — not when it disappears with its table, not when it is rebuilt, not when it is dropped by hand. In PostgreSQL, `SET EXPRESSION` (including the phase 6a generation release) is a recomputation, not `Opaque`. Option B (a generated column passes only when its sources pass) was rejected: the loss of a source is already checked on the source itself, and SQL does not let a generated column reference a dropped source, so B's condition would always hold.

- `TableCreated.columns[]` entries and `ColumnAdded` gain `generated?: { reads: readonly string[] }`, present for a generated column (stored or virtual).
  - `reads` lists the columns of the same table its expression reads, named as at the statement, sorted, deduplicated, without itself.
  - Its `content` stays `Opaque { reads }`.
- New step `ColumnRecomputed { table; column; reads }`. A generated column gets a new expression without stored data being destroyed: PostgreSQL `ALTER COLUMN … SET EXPRESSION AS (…)`, including the phase 6a release `SET EXPRESSION AS (NULL::type)`, whose `reads` is empty. It replaces `Opaque` for `SET EXPRESSION`.
- New step `ColumnMaterialized { table; column }`. PostgreSQL `ALTER COLUMN … DROP EXPRESSION`: the column stops being generated and keeps its current values as its own data. It is needed so that a later drop of that column is checked.
- Core's `generatedColumns(flows)` folds structure steps into the generated columns and their reads:
  - it follows `TableRenamed`, `ColumnRenamed` (the column and the names in reads, as both engines rewrite generated expressions), `ColumnDropped`, `TableDropped`, `ColumnRecomputed` and `ColumnMaterialized`;
  - `TableCreated` and `ColumnAdded` replace any entry of the same name;
  - an `Opaque` step leaves the entries as they are.
- SQLite takes the reads from the helper that `inDependencyOrder` (libs/sqlite/src/phases.ts) already uses. PostgreSQL takes them from the code behind `generatedReaders` (libs/postgresql/src/migration/type-change.ts).

Reason: core reads no SQL and its model has no dialect-neutral generated marker. The flows already carry the replay's knowledge, and one fold serves both the check and the question.

**Generated column content (amendment 2026-12-07, Mirror down).** A generated column's `content` is its expression as the dialect lowers it, at least a bare column reference of the same table, and `Opaque` over its table's other columns otherwise. In the net flow, a write to a column a generated column reads makes the generated column's content `Opaque` over its reads, and `ColumnMaterialized` ends its generation and keeps its content. The tail copy that restores a column's position in a PostgreSQL down (rename to `__uncutsql_old_c`, `ADD COLUMN c … GENERATED ALWAYS AS (__uncutsql_old_c) STORED`, `DROP EXPRESSION`, drop of `__uncutsql_old_c`) therefore composes to `c`'s identity. See [ADR 0047 Decision 6](0047-migrate-answer-and-expand-fill-contract.md#decision-6--down).

## Decision 3 — Core and dialects

| Core                                        | Dialect                                                                          |
| ------------------------------------------- | -------------------------------------------------------------------------------- |
| The vocabulary, value domains, "fits into"  | `toDataFlow`: AST plus structure at the statement to flows                       |
| Composition, correspondence, classification | Implicit conversions (affinity, assignment casts) and cast failure behavior      |
| The checks and their findings               | Function semantics it can state; everything else is `Opaque`                     |
| Normalization and equivalence               | Evaluation order (`SET` reads), default expressions, rowid and identity behavior |

`Dialect.toDataFlow?` is optional, like `editStatements`. Without it every data statement is `Opaque` with `opaque` rows: still sound, since it only makes everything authored and checked. **Sound over precise**: an unmodeled form is `Opaque`, never a guess; an unknown function returns "anything", never its argument's domain. Nominal labels follow the same split: the dialect states them, core combines them (decided 2026-12-08, maintainer).

Findings use the existing diagnostics channel (`DiffDiagnostic`), located at the statement, so the CLI and the editor show them without a parallel channel.

**Hook shape (decided 2026-12-07).** `Dialect.toDataFlow?: (ast: Ast, options?: { readonly externals?: DatabaseExternals }) => Effect.Effect<readonly StatementFlow[], E, R>`. It replays `ast` as `toDatabaseSchema` does, with the same externals semantics and combined documents. It returns one flow per statement of every document, in order, located by `document` and `statement` as in `DataStatementUse`. A document that does not replay fails as it does in `toDatabaseSchema`. The structure at each statement is the dialect's replay state, which only the replay has (the reason ADR 0046 Decision 1 gives for `onDataStatement`). The member therefore replays its input itself, and finalize and `generate` pay for a second replay. D1 and libSQL expose SQLite's. The experimental dialects do not implement it.

**Generated SQLite forms (decided 2026-12-07).** Three statements that `generate` writes for SQLite are neither copies nor data guards. Each is recognized only by its exact generated shape. A statement that differs in any way is an ordinary flow and is classified like any other.

- **Migration guard inserts.** These are the inserts into the scratch `__uncutsql_migration_guard` table (`INSERT OR ROLLBACK`, or the profile's plain `INSERT`). They are the catalog preflights over `sqlite_schema` and `temp.sqlite_schema` and the `SELECT count(*) FROM pragma_foreign_key_check(NULL, schema)` checks. They are guard flows of kind `integrity` with no table. They are recognized only when they read nothing but those catalog relations; an insert into that table that reads a user table is not this form.
- **AUTOINCREMENT rebuild bookkeeping.** These are the `UPDATE` and `INSERT` on `sqlite_sequence` that a rebuild writes to carry the sequence to the replacement table. They give a `StructureFlow` with no step: they change engine bookkeeping, not content, and rowid behavior is a dialect fact (Decision 3). Any other statement that writes `sqlite_sequence` is an ordinary data flow.
- **View verification.** `SELECT * FROM v LIMIT 0`, where `v` is a view at the statement, is a guard flow of kind `integrity` with `v` as its table: it aborts the migration when the view no longer resolves.

Reason: classification must stay by meaning (Decision 6), so these generated forms need flows that the correspondence explains, without core seeing SQL. The option of classifying every `write: none` flow as plumbing was rejected: a PostgreSQL `SELECT` can call a function that writes, and `LOCK TABLE` is also `write: none`. The option of labeling the foreign-key checks as `drop` guards was rejected because no table is drop-guarded. Other dialects follow the same rule for their own generated checks. SQLite's grammar has no `DROP COLUMN`, so the SQLite lowering never produces `ColumnDropped`. `RENAME COLUMN` lowers to `ColumnRenamed`; the generator writes it only in the expand phase of a draft with a `migrate` answer (ADR 0047 Decision 4), and elsewhere renames and drops of columns arrive as rebuilds.

**Generated PostgreSQL lock and SQLite row identity (decided 2026-12-07).**

- **PostgreSQL `LOCK TABLE`.** This is the `LOCK TABLE <table> IN ACCESS EXCLUSIVE MODE` that `generate` writes before a drop guard: one table, no `ONLY`, no `NOWAIT`, exactly as `libs/postgresql/src/migration/encode.ts` writes it. It gives a `StructureFlow` with no step, because a lock changes no content inside the migration's transaction (Decision 4's assumption). Any other `LOCK TABLE` stays a `write: none` data flow. Reason: Decision 2 gives no step to a statement with no effect on content, and the exact-shape rule of the generated SQLite forms applies. An `integrity` guard was rejected because a lock checks nothing. A core rule was rejected because core does not read statement kinds.
- **SQLite row identity.** In a rowid table (not `WITHOUT ROWID`), the `INTEGER PRIMARY KEY` column is the rowid. Its content is the volatile call `Call { function: "identity", args: [], volatile: true, mayError: false }`, following Decision 2's rule that identity values are volatile `Call`s, equal to themselves. This call is that column's content in `TableCreated`, and the value an insert that omits the column assigns.

  A generated rebuild copy holds the rowid pair that `rebuildCopy` (`libs/sqlite/src/rebuild.ts`) adds. Its source is always a hidden rowid alias of the old table (`rowid`, `_rowid_`, `oid`: the first one that no column shadows), never the old table's `INTEGER PRIMARY KEY` by name. Its target is the new table's `INTEGER PRIMARY KEY` or a hidden alias. The pair lowers as follows:
  - a target that is the new table's `INTEGER PRIMARY KEY` is assigned the identity call;
  - a hidden target gives no assignment, because a hidden rowid is not a column of the schema model;
  - in both cases the source stays in `reads`.

  Any other read or write of a rowid or a hidden alias is an ordinary flow. Reason: rowid behavior is a dialect fact (Decision 3) and core stays free of it. The copy carries row identity, which is not content: no column of the parent holds a hidden rowid. So rowid to rowid changes no column. A new `INTEGER PRIMARY KEY` holds the row's identity, as it would if the copy omitted it. A removed `INTEGER PRIMARY KEY` flows into no surviving column, which is what the correspondence expects of a removed column. Teaching core a rowid correspondence was rejected because it would put SQLite facts in core.

  **Rowid pair source (decided 2026-12-07).** Dropping the `INTEGER PRIMARY KEY` `id` and adding an `INTEGER PRIMARY KEY` `key` used to produce the same rebuild copy as renaming `id` to `key` (`SELECT id` into `key`); only a `-- WARNING:` comment differed. The lowering therefore could not tell a carried row identity from a rename. Now `rebuildCopy` writes a hidden alias of the old table as the pair's source. If all three aliases are shadowed in the old table, the rebuild is refused, as it already was for a table without an `INTEGER PRIMARY KEY`. The lowering recognizes the pair only by that exact generated shape: a copied column whose source is a hidden alias of the old table that resolves to no column. A copy from the old `INTEGER PRIMARY KEY` by name is an ordinary column copy, including a copy into the new `INTEGER PRIMARY KEY`. So an unchanged key and a rename answered `rename` are plumbing through Decision 6's identity and rename. A dropped key replaced by a new one is plumbing through the identity call. The copied values are the same either way, because an `INTEGER PRIMARY KEY` aliases the rowid. Reason: rowid behavior stays a dialect fact, and the SQL states which change was meant. Two options were rejected. Classifying drop-and-add as authored contradicts this bullet's rule that a new `INTEGER PRIMARY KEY` holds the row's identity, and it would make a generated migration fail generate's classification check. Letting core accept an `INTEGER PRIMARY KEY`-to-`INTEGER PRIMARY KEY` column copy as identity puts SQLite facts in core, which this bullet already rejects.

## Decision 4 — Composition

**Assumption:** every statement of the migration applies exactly once, in order, inside one transaction. Finalize guarantees it ([ADR 0045 Decision 4.3](0045-migration-drafts-and-finalize.md#decision-4--finalize-checks-in-this-roadmaps-first-slice)); a non-transactional statement cannot appear in a net flow.

Replaying a migration keeps, for each column, its **content** as an expression over the parent's columns:

- `ADD COLUMN last_name text` → `last_name = Null` (or its default);
- `UPDATE users SET last_name = f(full_name) WHERE c` → `last_name = Case(c, f(full_name), previous last_name)`;
- `RENAME COLUMN full_name TO first_name` → the content follows the name;
- a rebuild copy then the table swap → each new column's content is its assignment, with `users.x` replaced by the content of `x`;
- `DROP COLUMN full_name` → the content is gone.

At the end each surviving column has a **net value expression** over the parent schema and each table a net row shape. Two plans (expand/fill/contract, column reuse) give the same net flow only when their authored expressions are equivalent. **Evaluation order is a dialect fact**: `SET a = b, b = a` swaps in PostgreSQL and SQLite and not in MySQL; the dialect decides which version each `Column` reads.

**Net flow (decided 2026-12-07, planner, DMG-14).** Core's `composeFlows({ schema, flows })` (`libs/core/src/net-flow.ts`) folds the flows of one file, in order, starting from `schema`, the schema the file starts from (the parent for up, the post-up schema for down). It returns one entry per table that exists after the file, under its final identity: `{ table; origin?; rows; columns; added }`. `origin` is the table of `schema` whose rows the table carries, through renames and copies; it is absent when the table holds none of them. `rows` is the shape of the carried rows relative to `origin`. `columns` gives each column's `content`, an expression over `schema`'s columns, and its `writers`, the locations of the statements that changed it, in order. `added` lists the rows inserted next to the carried ones: per insert, its location, its rows and its assignments as expressions over `schema`'s columns.

- A `Column` in a net content names a column of `schema` by its identity and name there, with no `version`. SQLite and PostgreSQL evaluate every read of a statement, `SET` included, on the row before the statement. Composition therefore replaces each `Column` a statement reads by that column's content before the statement. A read of a table the net flow does not know becomes `Opaque` with no reads.
- Start: each table of `schema` is its own `origin`, with `Total` rows, each column's content the column itself, no writers and nothing added.
- Structure steps: `TableCreated` adds a table with no origin and each column's `content`. `TableRenamed` and `ColumnRenamed` move the entry and keep its content. `TableDropped` and `ColumnDropped` remove it. `ColumnAdded` gives the column its `content` in the carried rows and in each added row. `ColumnConverted` replaces the content with its `value`. `ColumnRecomputed` replaces it with `Opaque` reading the contents of the columns it reads. `ColumnMaterialized` and `TypeDropped` change nothing. `Opaque` makes every column of the tables it names (or of every table) `Opaque`, reading its previous content, and makes their rows `Opaque`. The statement of each step that changes a content is appended to that column's writers; renames are not.
- Data flows: guard flows change nothing. A `none` write changes nothing except through its side writes. An `update` of its own table, its only source, with `Total` or `Filtered` rows, sets each assigned column to the assigned value (`Total`) or to `Case([{ when: condition, then: value }], previous content)` (`Filtered`). It rewrites each added row's assignment of that column the same way, from that row's own assignments. Any other `update` (another source, `MayMultiply`, `Opaque`) sets each assigned column to `Opaque`, reading the value, the condition and the previous content. An `insert` with exactly one source, rows not `Opaque`, into a table that holds no rows yet (no origin and nothing added) makes the copy the table's rows. The source's `origin` becomes its `origin`, its rows are the source's rows composed with the flow's shape, and its contents are the assignments. Each of those columns also takes the writers of the source columns its value reads, since those statements changed its content. Any other `insert` is appended to `added`. An `insert` whose rows are `Opaque` into a table that already holds rows also counts as a side write on that table (conflict handling: rows skipped, replaced or updated). A `delete` with `Total` rows and a `truncate` clear `origin` and `added`. A `Filtered` `delete` composes `Filtered(Not(condition))` into the carried rows and each added row. An `Opaque` `delete` makes them `Opaque`. Side writes, and a write with no known target, make every column of each written table (of all tables for `every table`) `Opaque`, reading its previous content, and make their rows `Opaque`. Every flow that changes a column's content is appended to its writers.
- A step or flow that changes a column's content changes it in the added rows too, from each row's own assignments. A copy takes the source's added rows along with its carried ones.
- Row shapes compose as follows: `Total` is neutral; `Filtered(a)` then `Filtered(b)` gives `Filtered(And(a, b))`; any other pair of non-`Total` shapes gives `Opaque`.

Reason: Decision 4 keeps contents over the parent's columns. Added rows keep a seed or an insert from changing what happened to the existing rows. Every unmodeled effect becomes `Opaque` (sound over precise).

## Decision 5 — Expected correspondence

Computed from (parent schema, target schema, decisions), all in the files; nothing about the generator's output:

| Target column                     | Expected source                                                                 |
| --------------------------------- | ------------------------------------------------------------------------------- |
| Unchanged                         | Identity: the same column                                                       |
| Renamed (answer)                  | Identity from the old name                                                      |
| Type changed                      | Conversion of the same column, as ADR 0042 guards it, unless answered `migrate` |
| New                               | Default, or the author's fill                                                   |
| Removed with `migrate`            | Must flow into something that survives                                          |
| Removed with accept loss or guard | Nothing                                                                         |

**Full correspondence (decided 2026-12-07, planner, DMG-14).** The full correspondence is computed from `before`, `after`, the file's answers and the dialect's `typeChange`. Tables and columns of `after` are matched to `before` through the rename answers, as in the first classification, whose helpers it shares.

- Kept or renamed column: identity.
- Type-changed column not answered `migrate`: the expected conversion of Decision 6.
- Type-changed column answered `migrate`, and a column whose `before` type is an enum with a label removal answered `migrate`: no expected content; its `before` column must be carried.
- New column, or a column of a new table: no expected content.
- A removed table or column with an accepting answer (`drop`, `drop_if_empty`, `accept_loss`, `guard`, `accept_failure`, a `fallback`) expects nothing. One answered `migrate`, or with no answer, must be carried; a removed table counts each of its columns.
- Generated columns are never checked (ADR 0047 Decision 5, A2). For `before`'s columns this follows `generatedColumns` over the flows of the earlier files; for `after`'s columns it also follows the file's own flows.
- Down (Decision 8) uses down's decisions line, plus up's table and column rename answers inverted, as `generate` already classifies a generated down. Up's type-change, enum and `migrate` answers are not carried. Core exports the inversion, moved from `libs/cli/src/generate.ts`.

## Decision 6 — Classification and equivalence

- **Plumbing**: a flow the correspondence explains (identity copies, renames, the conversion the diff calls for, guard reads). Rebase regenerates it.
- **Authored**: everything else (fills, combinations, filters, remappings). Rebase carries it and every check applies to it.

Classification looks at meaning, not text or origin. An edited rebuild copy (a filter, two columns swapped) is authored. **Equivalence is conservative**: two flows are equal only if their normalized expressions are structurally equal; an equivalence that cannot be proven is a difference, so the flow is classified authored and gets more checks, never fewer. Normalization starts **superficial**: two statements are superficially equal when the canonical printer ([ADR 0046 Decision 3](0046-data-statements-in-migrations.md#decision-3--statement-identity)) prints them identically, up to column-list order. Not every rewording is superficial: `CAST(age AS INTEGER)` and a bare `age` into an `INTEGER` column differ under SQLite affinity. Deeper normalization (commutativity, `COALESCE` vs `CASE`, `||` vs `concat`) only removes questions and comes when measured noise asks for it.

**First classification (decided 2026-12-07).** Core's `classifyFlows({ before, after, decisions, flows })` classifies each data flow and each `ColumnConverted` step as `plumbing` or `authored`, using a minimal per-statement correspondence. A guard flow is plumbing. A write is plumbing when its rows are `total` from one source and every assignment is the expected source of its target column. The expected source is one of:

- identity: the same column, through the file's table and column renames, with a rebuild's temporary table counting as the table it is later renamed to; a column the same file added before a rebuild copy is that same column in the copy, so an unedited rebuild copy of it is identity (planner, 2026-12-08, found while testing ADR 0050 Decision 7);
- a rename answered `rename`;
- for a type-changed column, unless it is answered `migrate`: the diff's conversion, that is a `Convert` of that column with the pair's display types (or ADR 0042's fallback `Case` around it when the answer is a fallback), or identity when the dialect classifies the pair lossless or not a conversion;
- for a new column, its default.

Everything else is authored. `superficiallyEqual(a, b)` is structural equality after sorting assignments by column, and is false whenever either flow holds an unmodeled part (an `Opaque` value anywhere in its assignments, an `OpaqueCondition`, an `Opaque` or opaque-filtered row shape, or `every table` reads or side writes): an equivalence that cannot be proven is a difference (Decision 6). `overlappingWrites(a, b)` holds when both write the same target and their assigned columns intersect, or either is a `delete` or `truncate`, or either writes `every table`. Findings are `DiffDiagnostic`s located at the statement, built by one core helper.

**Expected conversion kind (decided 2026-12-07, maintainer, option 1).**

- The expected conversion of a type change includes its `Convert.kind`.
- The dialect states the expected kind of each type change through a new required member of `TypeChangeSupport`: `conversionKind: (change: TypeChange) => "explicit" | "implicit"`. This is a public `Dialect` change, decided by the maintainer.
  - `explicit` when `generate` writes a cast: `USING c::T`, the enum form `c::text::T`, or ADR 0042's fallback `CASE` around the cast.
  - `implicit` for assignment-cast conversions written without `USING`, and for generated columns.
- Core's expected conversion (`isConversion` in `libs/core/src/data-flow.ts`, used by `isExpected` and by the fallback form) requires that kind, so removing or adding a cast is a semantic mutation (Decision 9).
- SQLite always states `explicit`: its rebuild copies `CAST`.

Reason: without the kind, `USING c::T` and a bare `ALTER COLUMN … TYPE` classified alike, so the cast mutations of Decision 9 could not be tested on PostgreSQL. The kind comes from the dialect because only the dialect knows when `generate` writes a cast; core reads no SQL.

## Decision 7 — The checks it enables

| Check                      | Rule on the net flow                                                                                                                                                                                                                                                                                                                      | Replaces              |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| Correspondence             | A kept or renamed column whose content is not its expected source needs an answer.                                                                                                                                                                                                                                                        | —                     |
| Migrate carried            | A column removed with `migrate` appears in some surviving column's content. Still a presence check; the question says so.                                                                                                                                                                                                                 | ADR 0047 Decision 5   |
| Overwrite                  | A write to a column with non-trivial content so far (the parent's data or this migration's earlier write) needs an answer unless the result is `Case(c, …, old)` with `c` implying the old value was `NULL` or default. Syntactic implications (`col IS NULL`, `col = <default literal>`) first, general implications with value domains. | ADR 0046 Decision 4.2 |
| Row loss                   | A plumbing copy must be `total` and one-to-one; an authored `filtered` or `may multiply` needs an answer.                                                                                                                                                                                                                                 | —                     |
| Fit, lossless              | [ADR 0049](0049-fit-guards-and-cost-preview.md).                                                                                                                                                                                                                                                                                          | —                     |
| `Opaque` into a constraint | An `Opaque` value written into a column with a narrower domain gets a guard or a question.                                                                                                                                                                                                                                                | —                     |
| Constraint fit (later)     | A `CHECK` added in contract is compared with the column's net content domain: always holds, may fail (reported), never holds (refused).                                                                                                                                                                                                   | —                     |

**Coverage**, first useful scope: the shapes `generate` writes (SQLite rebuild copies, drop and type-change guards, PostgreSQL `USING`); same-row fills `UPDATE t SET col = <expression over the same row> [WHERE …]`; `INSERT … SELECT` from one relation; `DELETE … WHERE`, `INSERT … VALUES`; `UPDATE … FROM`, which is `filtered`, and `may multiply` when the source may match a row more than once (nondeterministic in PostgreSQL). The rows of `INSERT … ON CONFLICT` stay `Opaque`; its values follow (4) of "Explicit casts over unmodeled operands and in `UPDATE … FROM`". Joins, subqueries and window functions come later, as `Opaque` until then. An `INSERT … SELECT` with a join into a new table is `may multiply`, and the model stops there: following keys is a project of its own.

**Checks on the net flow (decided 2026-12-07, planner, DMG-14).** Core's `checkDataFlows` (`libs/core/src/data-checks.ts`) replaces `checkStructuralLoss` (ADR 0047 Decision 5). It checks one file and returns refusals (`DiffDiagnostic` at a statement) and risks (a statement and a text). It never reads SQL.

1. Carried (refusal). A `before` column that must be carried passes when it appears on the value side of a surviving, non-generated column's net content, or of an added row's assignment. The value side is a `Column` or an `Opaque` read, not a `Case` condition and not a row condition. A converted column whose step is not `lossless` and not collation-only, with no accepting answer and no earlier `type_change` guard flow on it, must be carried too, but only through another column's content: its own converted content does not count, as in the interim check. Removals with an accepting answer, or covered by an earlier `drop` guard flow, pass. Codes are those of the interim check (`UncarriedColumn`, `UncarriedTable`, `UncarriedConversion`), located at the destroying statement, with "no surviving column's content reads it" in place of "no earlier statement assigns a value read from it".
2. Correspondence. A `ColumnConverted` step that `classifyFlows` classifies authored, on a column whose type change is not answered `migrate`, is refused as `UnexpectedContent` at its statement. Otherwise, a surviving column whose net content is not its expected source is a finding: for identity, anything but its `before` column itself; for a conversion, anything `isExpected` does not accept, fallback form included. Each data flow classified authored among the column's writers then gets a risk: "changes `<table>.<column>`, which the schema change keeps as `<expected source>`". When none of its writers is an authored data flow, the column is refused as `UnexpectedContent` at its last writer. The message names the column and its expected source, and says to write the change as a data statement or to answer the type change `migrate`.
3. Row loss. An authored data flow that inserts with at least one row source gets a risk when its rows are `Filtered` ("copies only the rows of `<source>` matching its condition"), `MayMultiply` ("may copy a row of `<source>` more than once") or `Opaque` ("copies an unmodeled selection of the rows of `<source>`").
4. Kept from the interim check: an `Opaque` structure step is refused (`UnmodeledStructure`); without flows, each `migrate` answer is refused (`StructuralLossUnchecked`). Nothing the interim check refused is accepted.
5. Risks are finalize questions. A statement with risks has one `StatementDecision` (ADR 0046 Decision 4.3): the risks are appended to its author-loss question, or form the question when it has none. The key, the file, the only answer `{ "action": "accept" }` and the recording are unchanged. On the direct `generate` path a risk is a generator bug, like any question on generated SQL. A draft being written runs none of these checks.

Reason: ADR 0046 Decision 4 already gives the author's statements one statement-keyed question with one answer, so no new answer or decision-file field is needed. Structure statements have no statement key, so a divergence they cause is refused, as the interim check refused it; a type change keeps `migrate` as its answer. Applying row loss to every authored copy follows this Decision's wording and asks more rather than fewer questions.

**Same-row fills and the overwrite check (decided 2026-12-08, planner, DMG-15).**

1. Conditions. SQLite and PostgreSQL lower the `WHERE` of `UPDATE`, of `DELETE`, and of an `INSERT … SELECT` from one relation into `Condition`. Parentheses are transparent.
   - `x IS NULL` / `x IS NOT NULL` (SQLite also `ISNULL`, `NOTNULL`, `NOT NULL`) become `IsNull`.
   - `=` (SQLite also `==`), `<>` and `!=` (as `!=`), `<`, `<=`, `>` and `>=` become `Compare`.
   - `AND`, `OR` and `NOT` become `And`, `Or` and `Not`.
   - Operands are lowered as values (item 2). A comparison between a column and a literal is lowered only when the dialect can state the literal as a value of that column's type without conversion: in SQLite, the literal's storage class is the one the column's affinity keeps; in PostgreSQL, the literal is a valid input of the column's type and prints back equal. Otherwise the comparison is an `OpaqueCondition` over its reads.
   - Anything else (`IS` between values, `LIKE`, `IN`, `BETWEEN`, subqueries, calls) is an `OpaqueCondition` over its reads.
2. Values. An assigned value of an `UPDATE` without `FROM` is lowered only when it is one of:
   - a bare column of the target row whose type the dialect displays exactly as the target column's (`typeChange.displayTypes`);
   - `NULL`;
   - a literal stated by item 1's rule.
     Any other value stays `Opaque` over the columns it reads. Implicit `Convert`, `Call` and `Case` values come with value domains (DMG-16). Values of an `UPDATE … FROM` stay `Opaque`, except a top-level explicit cast (see "Explicit casts over unmodeled operands and in `UPDATE … FROM`"); `INSERT … SELECT` not from one relation and `ON CONFLICT … DO UPDATE` values follow (4) there.
3. `UPDATE … FROM` rows are `Filtered`, with an `OpaqueCondition` over every column the `WHERE` reads, when both of these hold:
   - the `FROM` clause names exactly one table (no join, subquery, function or view);
   - the top-level `AND` conjuncts of the `WHERE` equate each column of one `PRIMARY KEY` or `UNIQUE` constraint of that table with an expression that reads only the target row. Only constraints on plain columns count, not partial or expression indexes. In SQLite, the `INTEGER PRIMARY KEY` counts too.
     Otherwise they are `MayMultiply`. `DELETE … USING` is unchanged.
4. Defaults. `DataFlow` gains `defaults?: readonly { column: string; value: ValueExpression }[]`, set by the dialect on `update` flows. It holds the target's column defaults at the statement, lowered as for an omitted `INSERT` column: a `Literal` for a constant default. A column without an entry has no default to compare with.
5. Overwrite check. `checkDataFlows` lists, for each data flow with a known target, the written columns that need no answer. It computes them on the content before the flow, in the fold of `composeFlows`. A write needs no answer in these cases:
   - every column, when the target holds no rows before the flow (no origin and nothing added);
   - a column the file created (`TableCreated`, `ColumnAdded`; not a column of the starting schema reached through renames) that no earlier flow wrote and whose table no earlier flow inserted into;
   - on an `update` of its own table with `Filtered` rows, a column `c` when the condition is, or is an `And` holding as a direct conjunct, either `IsNull { value: Column(target, c), negated: false }`, or a `Compare` `=` between `Column(target, c)` and a `Literal` equal (`schemaValueEqual`) to `c`'s default. That default is the flow's `defaults` entry, or the creation content of a column the file created and nobody wrote. A default counts only for a column no earlier flow of the file wrote and whose table no earlier flow inserted into; the `IS NULL` rule is unaffected.

   A data statement the dialect lowers to a structure flow without steps (SQLite's `sqlite_sequence` carry) changes no content, so every column it writes needs no answer.

   `DataChecks` returns `harmlessWrites: readonly { statement: number; columns: "every column" | readonly string[] }[]`. `statementQuestions` takes it in place of the first-write approximation:
   - a column of `use.overwrites` asks unless it is harmless;
   - `"every column"` overwrites ask unless the statement's harmless writes are `"every column"`;
   - without `harmlessWrites` (a dialect without `toDataFlow`), every overwrite asks.

   `DELETE`, `TRUNCATE`, unresolved statements and the question wording are unchanged.

6. Update multiplicity. An authored `update` flow with `MayMultiply` rows gets the risk "may update a row of `<target>` from more than one row of `<source>`, keeping an arbitrary one". This applies this Decision's row-loss rule. Risks are finalize questions on the statement key.
7. Overwrite and correspondence are independent (decided 2026-12-08, planner, DMG-15). Item 5 decides only whether a write needs an answer as an overwrite. It does not change the correspondence check (item 2 of "Checks on the net flow"). An `UPDATE` of a column that the schema change keeps or renames, guarded by `WHERE c IS NULL` or `WHERE c = <c's default>`, still changes that column's content away from its expected source. So its statement gets the correspondence risk "changes `<table>.<column>`, which the schema change keeps as `<expected source>`" and no overwrite wording. A fill asks nothing when it writes a column that has no expected content: a column the file created, or the new column of a type change or enum label removal answered `migrate`. Reason: dropping the correspondence risk for harmless writes would relax a finalize check, which is the maintainer's call, and the planner keeps the option that asks more questions. The roadmap's acceptance ("a `WHERE col IS NULL` fill asks nothing") is about fills in the expand/fill/contract sense, that is writes to columns without expected content, and it holds there.

Reason:

- The roadmap's acceptance asks that a `WHERE col IS NULL` fill of a column without expected content ask nothing (item 7), that a second write destroying a fill ask, and that an `UPDATE … FROM` with a possibly duplicating source ask.
- Core needs the condition and the default to prove the first two, and it reads no SQL, so the dialect gives both.
- Values beyond bare same-typed columns need implicit conversions, which are DMG-16's.
- Leaving such values `Opaque` keeps every read: sound, and still enough for the carried check.
- A unique key equated to the target row is the only cheap proof that a `FROM` source matches at most once.

**Value domains and fit outcomes (decided 2026-12-08, planner, DMG-16).**

1. `SemanticValueDomain`'s `text` variant gains `maxLength?: number`: the most characters (code points) a value may hold, a positive integer. PostgreSQL sets it for `character varying(n)` and `character(n)`; `text` and `varchar` without length have none. SQLite never sets it: SQLite stores any length, so a declared length is not part of a column's valid values. The experimental dialects do not set it.
2. `libs/core/src/value-domain.ts`, exported by core:
   - `ValueDomain = { null: "never" | "maybe" | "always"; values: "anything" | readonly SemanticValueDomain[] }`: the three-state NULL of ADR 0049 Decision 2 and the possible non-null values.
   - `ColumnDomain = { nullable: boolean; values: "anything" | readonly SemanticValueDomain[] }`, like `ValueDomain.values`: a column's valid values, its declared domain when the dialect's semantic type knows a non-null one (an `opaque` kind counts as `anything`), else `anything`; `nullable` is false under `NOT NULL` or a primary key. Common principle (decided 2026-12-08, maintainer): a domain distinguishes everything the engine distinguishes on write. `ColumnDomain` describes what the column keeps intact, not its declared type. SQLite's description was too narrow (false `NeverFits`) and PostgreSQL's too wide (false `Fits`).
   - Nominal labels (decided 2026-12-08, maintainer): a domain may carry `class?: string`, set by the dialect (for example `class: "sqlite:non-numeric"`). Core compares labels without knowing what they mean. A labelled domain is contained in a domain of the same kind with the same class, or with no class. An unlabelled domain is not contained in a labelled one. Different labels prove nothing about disjointness. The mechanism is generic, not SQLite-specific.
   - `domainOf(value, lookup)`:
     - `Column` → the flow's `holds` for that column, else `{ null: maybe, values: anything }`;
     - `Null` → `{ null: always, values: [] }`;
     - `Literal` → `{ null: never, values: [domain] }`, anything when it has no `domain`;
     - `Convert` → its `domain` (anything when absent), plus the input's values when `failure` is `garbage`, with the input's null state, at least `maybe` when `failure` is `null`;
     - `Call` → item 5;
     - `Case` → union of branches and `else`;
     - `Opaque` → anything, maybe.

     Core never derives a domain from the JavaScript type of a `SchemaValue` (a PostgreSQL date literal is a string).

   - `fitsInto(value: ValueDomain, column: ColumnDomain)` returns `Fits`, `MayNotFit { reason }` or `NeverFits { reason }`. A value domain is contained when one listed domain of the column contains it; it is disjoint when it is disjoint from every listed domain.
     - NULL: `always` into a non-nullable column never fits, except in case 1 below; `maybe` into one may not fit.
     - Non-null values fit when each value domain is contained in the column's: same kind, or `integer` into `decimal`; numeric bounds and decimal precision and scale within the column's, integral digits (precision minus scale) included (a bound or precision the column has and the value lacks is not contained); real precision digits not above the column's; text `values` a subset of the column's `values`, text without `values` never contained in a column with `values`; text `maxLength`, or the length of every listed value, not above the column's; `list`, `struct`, `map` and `opaque` values contained only by `anything` or a structurally equal domain.
     - `anything` values may not fit a column that is not `anything`.
     - Never fits only on proof: no possible value fits, that is NULL is `never` (or the column is not nullable) and every value domain is disjoint from the column's (different kinds other than the numeric family, an `opaque` value proving nothing; text `values` none of which the column accepts or all longer than its `maxLength`; disjoint numeric bounds), or the value is always NULL into a non-nullable column in `VALUES` rows (case 1 below). Anything else that is not contained may not fit.
   - Case 1, NOT NULL without a default through a rebuild (decided 2026-12-08, maintainer): the verdict depends on the shape of the written rows, not on who wrote the statement.
     - In `INSERT … VALUES`, "always NULL into NOT NULL" stays `NeverFits`.
     - In `INSERT … SELECT` and `UPDATE`, which can write zero rows, it is `MayNotFit` with the reason "succeeds only if t is empty" (encoding (d)).
     - The same applies to a hand-written rebuild.
     - Options B (no check on the omitted default) and C (refusal) are rejected: the NOT NULL violation is loud and rolls the transaction back ([ADR 0047](0047-migrate-answer-and-expand-fill-contract.md), "Contract is itself a guard").
     - No table-scanning guard for this `MayNotFit`.
     - Only this always-NULL case is affected; every other `NeverFits` stays a refusal whatever the row shape.
   - Planner encodings (decided 2026-12-08, planner, DMG-16):
     - (a) `SemanticValueDomain` (`libs/core/src/semantic.ts`) gains `class?: string` on the `text` variant and on the scalar variant (`binary`, `boolean`, `date`, `json`, `opaque`, `time`, `timestamp`); and `fractionalDigits?: number` on the scalar variant: the most fractional-second digits a value keeps. It is compared like `maxLength`: contained when the column has none, or when the value states it and it is ≤ the column's.
     - (b) An `opaque` domain with a `class` is a nominal domain. As a column domain it is not `anything`. An `opaque` domain without a `class` still counts as `anything`.
     - (c) No new `kind`: semantic kinds are keys of the TypeScript generator's `types.byKind` configuration, so a new kind would change codegen for users.
     - (d) Case 1 reasons: total rows, `'succeeds only if <t> is empty'`, where `<t>` is the insert's single source or the updated table. Other shapes: `'succeeds only if no row of <t> is written'`. The same text becomes a cost preview line ([ADR 0049 Decision 7](0049-fit-guards-and-cost-preview.md#decision-7--cost-preview)).
     - (e) Altered literals (item 4): `Literal` gains `altered?: { written: string; stored: string }`, set only by the dialect. Core refuses it with code `AlteredLiteral` at the statement, with a message like "Writing '0012' into main.t.n would store 12, not '0012'. Write the value as the column stores it." Classification and `superficiallyEqual` ignore `altered`, as they ignore `domain`.
3. Flows carry domains, set by the dialect in `toDataFlow`:
   - `Literal.domain?: SemanticValueDomain`: exactly the literal's value in the type the dialect states it in (numbers: their kind with `minimum` = `maximum` = the decimal; text: `values: [the text]`; other kinds: the kind).
   - `Convert.domain?: SemanticValueDomain`: the domain of the conversion's target type. The dialect states `failure` (Decision 3); core adds the input's values for `garbage`, so a value the engine silently altered or left unconverted never counts as fitting. Silent truncation (PostgreSQL trailing spaces into `varchar(n)`, `character(n)`) and rounding (`numeric(p,s)`, `numeric` into `integer`) are `garbage`; SQLite affinity is `garbage`; SQLite `CAST` is `garbage` (`CAST('abc' AS INTEGER)` is 0); a PostgreSQL cast that raises on invalid input is `error`.
   - `DataFlow.domains?: { reads: { column: ColumnRef; holds: ValueDomain }[]; targets: { column: string; accepts: ColumnDomain }[] }`, at the statement: the values each column the flow reads may hold (the dialect's possible values; NULL `never` under `NOT NULL`, else `maybe`) and the valid values of each target column. Absent: no fit verdict for the flow. PostgreSQL leaves it out when a `BEFORE` row trigger fires on the write, since the trigger may replace the written values.
4. Value lowering (extends DMG-15 item 2). Wherever the dialect lowers values (assignments of an `UPDATE` without `FROM`, rows of `INSERT … VALUES`, `INSERT … SELECT` from one relation, omitted-column defaults), it lowers:
   - a bare column;
   - `NULL`;
   - a literal, which for an assignment is the value the column stores after the engine's conversion, when the dialect evaluates it exactly (SQLite `'12'` into `INTEGER` is the integer 12; `'12abc'` stays the text `'12abc'`), with its `domain`;
   - an explicit cast as an `explicit` `Convert` with the dialect's failure;
   - `CASE` as `Case` with lowered conditions (an unlowerable condition is an `OpaqueCondition`);
   - the core functions of item 5 when the engine's function has exactly that semantics on the argument types (otherwise `Opaque`).

   At the assignment, a non-literal value whose type or storage class may differ from the column's is wrapped in an `implicit` `Convert` (SQLite: the column's affinity; PostgreSQL: the assignment cast). Values of `UPDATE … FROM` stay `Opaque`, except a top-level explicit cast (see "Explicit casts over unmodeled operands and in `UPDATE … FROM`"); `INSERT … SELECT` not from one relation and `ON CONFLICT … DO UPDATE` values follow (4) there.

   PostgreSQL details (decided 2026-12-08, planner, DMG-16-6). Explicit casts that change a value silently are `garbage`. Besides the truncation and rounding of item 3, this covers `timestamp`/`timestamptz` to `date` (the time is dropped) and integer to `boolean` (any non-zero value is true). Rows of `INSERT … VALUES` that differ in a column lower that column to a `Case` whose branch conditions are not lowered (`OpaqueCondition`), as in SQLite. The keyword forms `trim(both … from …)` and `substring(… from … for …)` are not lowered because the PostgreSQL grammar does not parse them. Only the function-call forms are lowered.

**Explicit casts over unmodeled operands and in `UPDATE … FROM` (decided 2026-12-08, planner, DMG-16-21).** (1) An explicit cast whose operand the dialect does not lower is still an `explicit` `Convert`. Its `value` is `Opaque` over the columns the operand reads, its `domain` is the domain of the cast's target type, and its `failure` is `garbage`. SQLite already does this (`from` "no type", `mayError` false, because its `CAST` never raises). PostgreSQL does the same with `from` "unknown" and `mayError` true. The source type is not known, so the dialect can neither prove the cast lossless nor rule out that it raises. `garbage` keeps the input's values (anything), so such a conversion never proves fit when it is nested. (2) In an `UPDATE … FROM`, an assigned value that is an explicit cast at the top is lowered as in an `UPDATE` without `FROM`, but with no row in scope. No column reference binds, so an operand that reads a column becomes `Opaque` over its reads per (1). The assignment conversion to the column's type (an `implicit` `Convert`) applies as usual. Every other value of an `UPDATE … FROM` stays `Opaque`. Reason: ADR 0049 Decision 2 (maintainer, option (b)) says the author answers a no-guard-possible refusal by writing the conversion explicitly, and that the explicit form needs no further fit check (encoding E2: an explicit `Convert` at the top). While casts over unmodeled operands stayed `Opaque`, `floor(x)::integer` or any `CAST` in an `UPDATE … FROM` was refused with advice the author could not follow. Lowering only the top-level cast keeps the DMG-15 reason for leaving `UPDATE … FROM` values `Opaque`: their reads of the `FROM` row are not composed as same-row content. It also keeps every read. Rejected: lowering `UPDATE … FROM` values fully, which would put the `FROM` row's columns into the net content, a composition the model does not define; and keeping the refusal, which leaves the author no explicit form. Consequence: an `UPDATE … FROM` copy `SET c = s.c` into a column whose dialect answers no guard possible for an unknown value is refused until the author writes `SET c = CAST(s.c AS <column type>)`.

(3) SQLite assignment of a top-level cast to the numeric family (decided 2026-12-08, planner, DMG-16-21-b). In a non-STRICT table, when the assigned value is an explicit `CAST` at the top whose target type has INTEGER or NUMERIC affinity, and the column has INTEGER or NUMERIC affinity, the stored value is the cast's `Convert` itself, with no `implicit` `Convert` around it. This covers NUMERIC, DECIMAL, BOOLEAN and DATETIME columns. Parentheses around the cast are transparent. The cast yields an integer or a real. The column keeps both: the maintainer's per-affinity domain lists real among the values INTEGER and NUMERIC affinity leave intact. The column changes only the storage class of an integral real (3.0 is stored as integer 3, probed), never its value. STRICT columns keep the wrap, because a real may raise there. Casts to another affinity also keep it (for example `CAST(x AS TEXT)` into an INTEGER column), because the column's affinity still converts the value. Every other value keeps the assignment rule above. Reason: ADR 0049 Decision 2 (maintainer, option (b)) says the explicit form needs no further fit check (encoding E2: an explicit `Convert` at the top). With the wrap, the explicit `Convert`'s `garbage` failure keeps its operand's values. The outer `implicit` `Convert` then never proves fit, and the hook answered no guard possible for `CAST(v AS NUMERIC)` into a NUMERIC column, which is the form its own refusal advises. Rejected: (b) treating every integer, real or blob value as kept by those columns, which also changes `CASE` and other values that are not the explicit form; (c) core treating an `implicit` `Convert` over an `explicit` one as explicit, which is a core change and would also exempt casts to another affinity.

(4) Other shapes whose values were `Opaque` (decided 2026-12-08, planner, DMG-16-21-c). The `NoFitGuard` refusal ([ADR 0049](0049-fit-guards-and-cost-preview.md) encoding E5) tells the author to write the conversion explicitly. These rules make that form, or a value that is already exact, reachable in three more shapes. Facts found through the CLI: an `INSERT … SELECT` from a join was refused even with a top-level `CAST`, and so were the `DO UPDATE` columns of `INSERT … ON CONFLICT`, because their values stayed `Opaque`. A PostgreSQL insert that omits an identity column was refused on that column, and there was nothing for the author to cast.

(a) `INSERT … SELECT` not from one relation. The query is a single `SELECT` (not a compound query, no `WITH`) whose result columns are all expressions, but the dialect does not lower it from one relation (a join, a subquery or function in `FROM`, no `FROM`, grouping or aggregates). A result column that is an explicit cast at the top (parentheses transparent) is lowered as in (2): no row in scope, its operand `Opaque` over its reads, and the assignment conversion applied as usual, with (3) in SQLite. Every other result column stays `Opaque`. The rows keep their shape (`MayMultiply` for a join, as before).

(b) `INSERT … ON CONFLICT … DO UPDATE`. A column that no `DO UPDATE` assigns keeps the inserted value, as before. A column that a `DO UPDATE` assigns stores either the inserted value (for a new row; the column's default when the insert omits the column) or the `DO UPDATE` value (for a conflicting row):

- `c = excluded.c`, the bare `excluded` reference to the same column, stores what the insert would store. That value is just the inserted value.
- Any other `DO UPDATE` value is lowered like an `UPDATE … FROM` value under (2): a top-level explicit cast with no row in scope, otherwise `Opaque`. A reference to `excluded.x` inside it reads what the inserted value of `x` reads.
- The column's value is a `Case` over the inserted value and each `DO UPDATE` value, each branch with an `OpaqueCondition` that has no reads. The exception: when every one of these values is an explicit `Convert` at the top with the same `to`, the column's value is a single explicit `Convert` over a `Case` of their operands. That `Convert` has their `to` and `domain`; their weakest `failure` (`garbage` over `null` over `error`); `mayError` when any of them may error; and their common `from`, or the dialect's unknown spelling ("no type" in SQLite, "unknown" in PostgreSQL) when they differ. This is exact, because casting one of several values to `T` is casting the chosen value to `T`. So an author who casts both the inserted value and the `DO UPDATE` value gets the explicit-form exemption of ADR 0049 encoding E2.

The rows of an upsert stay `Opaque`. `INSERT OR IGNORE` and `INSERT OR REPLACE` are unchanged.

(c) PostgreSQL identity and sequence defaults. Take a column that an insert omits, or whose supplied value `OVERRIDING USER VALUE` ignores, when the column is an identity column or its default is a bare `nextval` call. It stores core's volatile `identity` call (as SQLite's rowid does), wrapped in an `implicit` `Convert` from `bigint` to the column's type, with `failure` `error` (a value outside the type's range raises) and the domain of the column's type. Its `defaults` entry on update flows is the same value. Reason: `nextval` returns `bigint` and the assignment cast to the column's type raises on overflow, so the column receives a value of its own type or the statement fails loudly. Leaving it `Opaque` refused every insert into an identity or serial table, with no explicit form to write.

Reason for all three: ADR 0049 Decision 2 (maintainer, option (b)) says the explicit form needs no further fit check, and these shapes left the author no way to write it. Each rule keeps every read and every row shape, and none of them lowers the `FROM` row or the conflicting row as same-row content. Rejected: lowering join or upsert values fully, which needs a composition the model does not define (joins beyond `may multiply` are out of scope); and having core treat a `Case` of explicit conversions as explicit, which would change encoding E2 for every `Case`.

SQLite value domains (decided 2026-12-08, maintainer). Non-STRICT SQLite has one domain per affinity. `accepts` = `possibleValues` = what the affinity leaves intact:

- INTEGER, NUMERIC: integer, real, blob, and text SQLite does not read as a number;
- REAL: real, blob, non-numeric text;
- TEXT: text, blob;
- BLOB or no type: anything.

Non-numeric text is marked `class: "sqlite:non-numeric"`. The dialect sets the label on the `possibleValues` of numeric affinities, and on a text literal it evaluated and saw stay text. Literals: if the round trip holds, the value fits. Otherwise (`'0012'`, `' 12 '`, `'1e2'`, `'12.0'` into a numeric affinity) generation refuses it with a message like "SQLite would store 12, not '0012'" (encoding (e)). This applies to assigned literals, omitted-column defaults included. STRICT is unchanged: its declared type is the constraint, and the same round-trip rule applies to literals.

Expected verdicts: `DATETIME DEFAULT '2020-01-01'` Fits; `BOOLEAN DEFAULT 1` and `DECIMAL DEFAULT 0` Fit; a same-affinity copy (DATETIME→DATETIME, INTEGER→INTEGER, TEXT→TEXT) Fits; a TEXT→NUMERIC copy MayNotFit. Implementer choices accepted by the planner (stash bc07c328): `length` and `||`, `substr`, VALUES `Case`, unbounded INTEGER/REAL, rowid NULL = `identity`.

PostgreSQL value domains (decided 2026-12-08, maintainer: option (a), widened; options (b) and (c) rejected). The defect is in `columnTypeDomains` (`libs/postgresql/src/semantic/column-type.ts`). Fixes:

- Precision on time, timestamp and interval: `fractionalDigits` is the modifier, or 6 without one. Finer into coarser is MayNotFit.
- Time zone: `timestamp with time zone` is `class: "postgresql:timestamptz"`; `timestamp without time zone` is `class: "postgresql:timestamp"`; `time with time zone` is `class: "postgresql:timetz"`; `time without time zone` is `class: "postgresql:time"`; so each pair is distinct both ways.
- `jsonb` is `{ kind: "json", class: "postgresql:jsonb" }` and `json` stays unlabelled: json → jsonb MayNotFit, jsonb → json Fits.
- `uuid` is `{ kind: "text", class: "postgresql:uuid", maxLength: 36 }` instead of plain text.
- `interval` is `{ kind: "opaque", class: "postgresql:interval", fractionalDigits }`.
- Stated literals of these types carry the same class, and their own number of fractional digits.

5. Core function table for `Call`:
   - `lower`, `upper`, `trim`, `ltrim`, `rtrim`: text, `maxLength` at most the argument's;
   - `substr(s, start[, len])`: text, `maxLength` at most the argument's and at most `len` when it is a non-negative integer literal;
   - `length`: integer, minimum 0;
   - `concat` (`||` only): text, `maxLength` the sum when all are known, NULL `always` when any argument is, `never` when all are;
   - `coalesce`: union of the arguments' values, NULL `never` when any argument is never NULL, `always` when all are;
   - `nullif(a, b)`: `a`'s values, NULL `maybe`;
   - `identity` (volatile): anything, NULL `never`.

   For the others in this list, NULL follows the arguments (`always` if any is, `never` if all are, else `maybe`). Any other name: anything, maybe. A dialect lowers a function only when its semantics match on those argument types (SQLite `length` and `substr` only on text; PostgreSQL `concat()` ignores NULLs and is not `concat`; `||` only between text operands).

   PostgreSQL function signatures (decided 2026-12-08, planner, DMG-16-6). The core table states dialect-neutral facts, and PostgreSQL adds what its function signatures guarantee. (i) `upper` and `lower` can make a value longer under ICU and builtin collations. The native probe of DMG-16-6 found that `upper('ß')` is `'SS'` and that `lower('İ')` is two code points. So 'maxLength at most the argument's' matches PostgreSQL only for an argument without `maxLength`. PostgreSQL lowers their argument wrapped in an `implicit` `Convert` to `text` (no `maxLength`, failure `error`, `mayError` false), the way PostgreSQL itself resolves `upper(text)`. The call keeps its NULL propagation and its reads, and claims no length bound. Two options were rejected. Lowering them only under `C`/`POSIX` was rejected because a value's collation is not known statically: the database default collation is set outside the schema. Dropping the bound in core was rejected because SQLite's `upper` and `lower` are ASCII-only and keep it. (ii) `length` and `char_length` return `integer`. PostgreSQL wraps the lowered `Call` in an `implicit` `Convert` to `integer` (failure `error`, `mayError` false, `domain` the domain of an `integer` column), so `length(name)` into an `integer` column fits. Two options were rejected. Giving `length` bounds in core was rejected because core does not know the dialect's integer width (SQLite's is 64-bit). Accepting `MayNotFit` was rejected because the value always fits, so a later fit guard would be useless.

6. Fit verdicts. `checkDataFlows` computes, for each data flow that is not a guard and has `domains`, `fitsInto(domainOf(value), accepts)` for each assignment. `NeverFits` is a refusal with code `NeverFits` at the statement, naming the table, the column and the reason. `MayNotFit` has no effect yet (see ADR 0049 Decision 2). `ColumnConverted` steps are not fit-checked in this slice.
7. General implications for the overwrite check (replaces the syntactic recognition of "Same-row fills and the overwrite check" item 5, third bullet; the rest of item 5 and item 7 are unchanged). For a `Filtered` `update` of its own table and a column `c`, core computes the values of `c` for which the condition may be TRUE (`T`) and FALSE (`F`), each a set of `{NULL, literals, any}`:
   - `IsNull(c)`: T = {NULL}, F = any non-null; negated swaps them;
   - `Compare(c = lit)`: T = {lit}, F = any non-null;
   - `Compare(c != lit)`: T = any non-null, F = {lit};
   - `And`: T = intersection of T, F = union of F;
   - `Or`: T = union, F = intersection;
   - `Not(x)`: T = F(x), F = T(x);
   - anything else, including comparisons of other columns, other operators and `OpaqueCondition`: any; inside `And` it constrains nothing.

   The write to `c` needs no answer when T is a subset of {NULL} ∪ {c's default literal}, with the default rule of item 5 unchanged (a default counts only when no earlier flow wrote `c` or inserted into its table; otherwise only {NULL}).

Reason: core reads no SQL, so the dialect states literals, conversion targets, failures and column domains; core combines them (ADR 0048 Decision 3). `garbage` keeps the input's values, so silent coercion never proves fit (invariant 4). Never fits is refused only on proof; may not fit waits for guards. Without `domains` nothing is claimed (sound over precise). The truth sets cover `IS NULL OR = default`, nested `AND` and `NOT` with SQL's three-valued logic.

## Decision 8 — Down

Down's net flow is computed over the post-up schema, against the reverse correspondence (the reverse diff and down's answers). The same checks apply.

## Decision 9 — Testing against the engines

- **Differential tests**: run migration corpora on real SQLite and PostgreSQL and compare predicted net contents and check verdicts with actual outcomes. This is the main defense against guard false positives.
- **Property tests**: a superficial mutation of plumbing never changes its classification; a semantic mutation always does.
- **Traps as tests**: each trap below is a regression test in the slice that makes it reachable.

**Generated migrations (decided 2026-12-07).** `generate` classifies the flows of every pair it writes whose decisions hold no `migrate`. An authored flow is a generator bug (`Generator bug: …`, nothing written), like a finalize question on generated SQL. Running the whole test suite through this check is the exit test "every migration the generator writes classifies as plumbing only". Property tests are table-driven mutations of generated migrations and add no dependency. Superficial mutations: whitespace, comments, keyword case, an `INSERT … SELECT` column list reordered together with its select list. Semantic mutations: a filter, two columns swapped, a `CAST` added or removed. On PostgreSQL, a cast added to or removed from `USING` is semantic through the expected conversion kind (Decision 6). The only retypes `generate` writes without `USING` are those of generated columns, where replay already refuses an added `USING`.

**Down of a generated pair (decided 2026-12-07).** `generate` classifies down against the reverse correspondence of Decision 8. Down's flows run from the target schema to the parent schema. Its decisions are up's rename answers inverted: the reverse diff's removal of the new name is answered as a rename to the old name. Up's type-change answers are not carried. A pair whose up decisions hold `migrate` is classified in neither file. Reason: Decision 8 names the reverse diff and down's answers. A generated down has no decisions line, and its renames are up's renames reversed: `planDownMigration` (`libs/core/src/migration.ts`) keeps the rename pairs. Classifying down with no decisions made every rename copy authored.

## Open questions

Each is settled, as an amendment here, by the milestone named.

- **D2, triggers and foreign-key actions** (before rebase): lower declared triggers and `ON UPDATE CASCADE` into flows, or keep them as `Opaque` side writes. Side writes must be visible at least as `Opaque` before the rebase overlap pass, which an invisible write would silently break.

  **Settled 2026-12-07: `Opaque` side writes.** Declared triggers and foreign-key actions are not lowered into flows. A data flow's `sideWrites` lists:
  - the tables written by the triggers that fire on its write kind and target: the tables a trigger body writes when the dialect resolves them, else `every table`;
  - the child tables whose foreign keys to the written table have `ON DELETE` actions (for `delete` and `truncate`) or `ON UPDATE` actions (for `update`) other than `NO ACTION` and `RESTRICT`.

  A write made by a trigger or an action fires further ones, which are listed too; the rows an upsert updates or a `REPLACE` conflict deletes count as written that way.

  Reason: invariant 7 (sound over precise) and the roadmap's minimum; lowering trigger bodies is deeper modeling nothing needs yet.

- **D5, collations** (value domains milestone): do conditions need collation-aware domains?
  **Settled 2026-12-08 (planner, DMG-16): no collation-aware domains.** A comparison whose truth may depend on a collation stays an `OpaqueCondition`, as both lowerings already do: SQLite lowers comparisons only under `BINARY`; PostgreSQL only under `C`, `POSIX` and `default`, which are deterministic, so `=` there is byte equality. `maxLength` counts characters and does not depend on collations. Native probes record the facts in each dialect's DEVELOPMENT.md (SQLite DMG-16-8, PostgreSQL DMG-16-6). Reason: invariant 7; no check needs a collation-dependent ordering.
- **Data statements in schema files** stay checked and without effect ([ADR 0046 Decision 7.4](0046-data-statements-in-migrations.md#decision-7--compact-adopt-and-schema-files)); whether they should mean something is out of scope.

## Traps

- Classifying by statement class or by text: a fill, a rebuild copy and a guard insert are all `INSERT … SELECT`.
- Guessing in `Opaque`; forgetting implicit conversions; putting "may error" into value domains.
- Proving equivalence optimistically; treating every rewording as superficial.
- Keying the overwrite check on a column's age instead of its content.
- Checking per statement only: column reuse overwrites in place; only the net flow shows the old value reached the new columns.
- Approximating a non-transactional statement in the net flow.
- Turning the flow into intent: the model proves where values come from and whether they fit, not what they mean.

## Rejected alternatives

- **Storing which statements were generated** (a marker, a side file). Violates "SQL is the source of truth", and a generator change would invalidate it.
- **Classifying by diffing against a regenerated draft.** A generator change rewords plumbing and the reworded line would be carried as authored, while a deeper change in meaning would pass unnoticed.
- **Deep normalization from the start.** Too little normalization only adds questions; too much risks calling different flows equal.
