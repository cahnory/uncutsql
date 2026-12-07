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

## Decision 3 — Core and dialects

| Core                                        | Dialect                                                                          |
| ------------------------------------------- | -------------------------------------------------------------------------------- |
| The vocabulary, value domains, "fits into"  | `toDataFlow`: AST plus structure at the statement to flows                       |
| Composition, correspondence, classification | Implicit conversions (affinity, assignment casts) and cast failure behavior      |
| The checks and their findings               | Function semantics it can state; everything else is `Opaque`                     |
| Normalization and equivalence               | Evaluation order (`SET` reads), default expressions, rowid and identity behavior |

`Dialect.toDataFlow?` is optional, like `editStatements`. Without it every data statement is `Opaque` with `opaque` rows: still sound, since it only makes everything authored and checked. **Sound over precise**: an unmodeled form is `Opaque`, never a guess; an unknown function returns "anything", never its argument's domain.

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

## Decision 6 — Classification and equivalence

- **Plumbing**: a flow the correspondence explains (identity copies, renames, the conversion the diff calls for, guard reads). Rebase regenerates it.
- **Authored**: everything else (fills, combinations, filters, remappings). Rebase carries it and every check applies to it.

Classification looks at meaning, not text or origin. An edited rebuild copy (a filter, two columns swapped) is authored. **Equivalence is conservative**: two flows are equal only if their normalized expressions are structurally equal; an equivalence that cannot be proven is a difference, so the flow is classified authored and gets more checks, never fewer. Normalization starts **superficial**: two statements are superficially equal when the canonical printer ([ADR 0046 Decision 3](0046-data-statements-in-migrations.md#decision-3--statement-identity)) prints them identically, up to column-list order. Not every rewording is superficial: `CAST(age AS INTEGER)` and a bare `age` into an `INTEGER` column differ under SQLite affinity. Deeper normalization (commutativity, `COALESCE` vs `CASE`, `||` vs `concat`) only removes questions and comes when measured noise asks for it.

**First classification (decided 2026-12-07).** Core's `classifyFlows({ before, after, decisions, flows })` classifies each data flow and each `ColumnConverted` step as `plumbing` or `authored`, using a minimal per-statement correspondence. A guard flow is plumbing. A write is plumbing when its rows are `total` from one source and every assignment is the expected source of its target column. The expected source is one of:

- identity: the same column, through the file's table and column renames, with a rebuild's temporary table counting as the table it is later renamed to;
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

**Coverage**, first useful scope: the shapes `generate` writes (SQLite rebuild copies, drop and type-change guards, PostgreSQL `USING`); same-row fills `UPDATE t SET col = <expression over the same row> [WHERE …]`; `INSERT … SELECT` from one relation; `DELETE … WHERE`, `INSERT … VALUES`; `UPDATE … FROM`, which is `filtered`, and `may multiply` when the source may match a row more than once (nondeterministic in PostgreSQL). `INSERT … ON CONFLICT` stays `Opaque` at first. Joins, subqueries and window functions come later, as `Opaque` until then. An `INSERT … SELECT` with a join into a new table is `may multiply`, and the model stops there: following keys is a project of its own.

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
