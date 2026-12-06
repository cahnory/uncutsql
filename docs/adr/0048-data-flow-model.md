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

## Decision 3 — Core and dialects

| Core                                        | Dialect                                                                          |
| ------------------------------------------- | -------------------------------------------------------------------------------- |
| The vocabulary, value domains, "fits into"  | `toDataFlow`: AST plus structure at the statement to flows                       |
| Composition, correspondence, classification | Implicit conversions (affinity, assignment casts) and cast failure behavior      |
| The checks and their findings               | Function semantics it can state; everything else is `Opaque`                     |
| Normalization and equivalence               | Evaluation order (`SET` reads), default expressions, rowid and identity behavior |

`Dialect.toDataFlow?` is optional, like `editStatements`. Without it every data statement is `Opaque` with `opaque` rows: still sound, since it only makes everything authored and checked. **Sound over precise**: an unmodeled form is `Opaque`, never a guess; an unknown function returns "anything", never its argument's domain.

Findings use the existing diagnostics channel (`DiffDiagnostic`), located at the statement, so the CLI and the editor show them without a parallel channel.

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

## Open questions

Each is settled, as an amendment here, by the milestone named.

- **D2, triggers and foreign-key actions** (before rebase): lower declared triggers and `ON UPDATE CASCADE` into flows, or keep them as `Opaque` side writes. Side writes must be visible at least as `Opaque` before the rebase overlap pass, which an invisible write would silently break.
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
