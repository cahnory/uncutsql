# ADR 0054 — PostgreSQL queries and data statements, parsed and modelled

**Accepted (2026-12-11)** ([PostgreSQL queries roadmap](../roadmaps/postgresql-queries.md)). The second step of [ADR 0053 Decision 7](0053-full-grammar-and-statement-outcomes.md#decision-7--order-of-the-work): the PostgreSQL dialect parses every query form and every `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `TRUNCATE`, `CREATE TABLE … AS` and `SELECT … INTO` form of PostgreSQL 18, and models each one: replay checks it and the data-flow model ([ADR 0048](0048-data-flow-model.md)) lowers it. It amends ADR 0048 Decisions 2 and 4. Paths are relative to the repository root.

## Context

- **Coverage.** The [PostgreSQL report](../syntax-coverage/postgresql.md) covers 21.3% of 1856 forms. The sections this ADR covers (`Query statements`, the nine `Query:` sections, `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `TRUNCATE`, `CREATE TABLE AS`) hold 210 forms, of which 51 are covered and 13 partial today. Reaching 100% of them brings the report to about 28%.
- **Real schemas need them.** In the [corpus report](../postgresql-corpus-report.md), `WITH` blocks 3 schemas, and derived tables, `LATERAL`, the comma-separated `FROM` list, table functions and `UPDATE` forms block others.
- **What is modelled today** ([`libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#static-replay-session-data-and-normal-form-adr-0036-s5-6)). `resolveDataStatement` (`libs/postgresql/src/model/data-resolution.ts`) checks names and builds read and write sets for `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE` and `LOCK TABLE`. `toDataFlow` (`libs/postgresql/src/database.ts`) lowers them with `libs/postgresql/src/model/data-flow.ts`, with rows `opaque` for `ON CONFLICT` and, in an `INSERT … SELECT`, for `DISTINCT`, grouping, `LIMIT`, `WITH`, compounds and views as sources. A write to a view is "not supported yet". `TRUNCATE` of several tables has no target. No standalone query parses, apart from the generated identity position copy ([ADR 0047 Decision 6](0047-migrate-answer-and-expand-fill-contract.md#decision-6--down) (j)).
- **One flow per statement.** ADR 0048 Decision 2 gives each data statement one `DataFlow` with one `write` kind. `MERGE` inserts, updates and deletes in one statement; a data-modifying `WITH` writes several tables; `CREATE TABLE … AS` creates a table and fills it.
- **Result types.** View columns are typed only through column references (aliases, joins, CTEs, other views); a computed column is unknown. A table created from a query needs a type for every column.

## Decision 1 — Scope

1. **In scope:** every form of the sections listed above, as the coverage catalog lists them, and the rejection probes this roadmap adds to them (ADR 0053 Decision 1.4). Value expressions, type names and SQL/JSON (`JSON_TABLE`, `XMLTABLE` in `FROM` included) belong to the types and expressions roadmap. `COPY` belongs to the operational roadmap.
2. **Modelled, not parse-only.** Each form gets its class from ADR 0053 Decision 2 (data, or structural for `CREATE TABLE … AS` and `SELECT … INTO`) and an effect in replay and in the data-flow model. `NotModelledYet` is used only for the two forms that need objects of a later roadmap (Decision 7).
3. **Sound before exact.** Where the effect on values or rows cannot be known statically, the lowering says so (`Opaque` values, `opaque` rows, `OpaqueCondition`), which asks (ADR 0048 Decision 7). A fit check never passes because a form is unknown.

## Decision 2 — Several flows per statement, one snapshot

ADR 0048 Decisions 2 and 4 are amended.

1. A statement lowers to an ordered list of flows, all carrying its `statement` index. Most statements still give one.
2. **One snapshot.** Every `Column` read by a flow of a statement refers to the state before the statement, as PostgreSQL runs all parts of a statement on one snapshot. Composition applies a statement's flows after all of them have read.
3. **The same rows written twice.** When two flows of one statement write the same table and PostgreSQL does not keep their rows apart, each of those flows gets rows `opaque` and `Opaque` assignments (PostgreSQL leaves the outcome unpredictable). `MERGE` actions are kept apart (Decision 5), as are the tables of a `TRUNCATE`.
4. **Producers:** `MERGE` (Decision 5), data-modifying `WITH` (Decision 4), `CREATE TABLE … AS` and `SELECT … INTO` (Decision 6), and `TRUNCATE` of several tables, which gives one `truncate` flow per table, each with its `target`.

## Decision 3 — Queries

1. **A top-level query** (`SELECT`, `VALUES`, `TABLE`, a parenthesized or compound query, with any locking clause) is a data statement with `write: none`: names are checked at the statement and its reads are reported. It has no structural effect. The locking clause adds no cost (row locks; ADR 0049 Decision 7 reports none for data statements).
2. **Names and scopes.** Every `FROM` item introduces its columns as PostgreSQL does: `ONLY` and `*` resolve to the table (Amended by ADR 0056 Decision 4.3: without ONLY, a parent reads its descendants); alias column lists rename; `LATERAL` items see the items before them; `NATURAL` and `USING` join columns merge (`USING … AS alias` names the join); a table function or `ROWS FROM` item has the columns of its declared result or its column definition list, plus `ordinality`. A missing name is the existing `UndeclaredTable` / `UndeclaredColumn`.
3. **Rows in the data flow.** A source with `TABLESAMPLE`, a set-returning function, `ROWS FROM`, `LATERAL` other than a scalar subquery, `DISTINCT ON`, grouping sets, `ROLLUP`, `CUBE`, a window, `FETCH … WITH TIES` or a locking clause with `SKIP LOCKED` makes rows `opaque`; a comma list or `NATURAL` join is a join (`may multiply` unless ADR 0048's key rule makes it `filtered`). Values are lowered as today; what is not lowered is `Opaque`.

## Decision 4 — `WITH`

1. **Read-only CTEs.** A CTE that is not recursive lowers as its query placed where it is referenced. `MATERIALIZED` and `NOT MATERIALIZED` lower the same: the values are equal, and volatile calls are already never equal to another call. A recursive CTE (with or without `SEARCH` and `CYCLE`) gives rows `opaque` and `Opaque` values over its reads; `SEARCH` and `CYCLE` columns are typed as PostgreSQL types them.
2. **Data-modifying CTEs.** Each `INSERT`, `UPDATE`, `DELETE` or `MERGE` in a `WITH` gives its own flows (Decision 2), before those of the main statement, all on the statement's snapshot. Name checks of the main statement and of later CTEs see the structure before the statement, as in PostgreSQL. The reads, writes and overwrites of each CTE join the statement's `DataStatementUse`; its `kind` and `target` stay the statement's, and a new `parts` list gives each CTE's kind, target and overwrites (a deliberate change to core's public API, no compatibility layer). Finalize asks once for each destructive part (`delete` or `truncate` kind, or overwrites), naming its table and worded as for a top-level statement of that kind; `HarmlessWrites` stays per statement and does not silence a part, so a part's overwrites always ask (an extra question is acceptable, a missed one is not). The CLI counts a statement with a writing part as a data statement. PostgreSQL's placement refusals are parse errors with its messages: a data-modifying CTE in a view (`views must not contain data-modifying statements in WITH`) or materialized view (`materialized views must not use data-modifying statements in WITH`), in a `WITH` that is not at the top level, a read of one without `RETURNING`, and a self-reference under `RECURSIVE`.
3. **`RETURNING` as a source.** A CTE's `RETURNING` columns read by another part are the values that part writes: the assignments for `INSERT` and `UPDATE` (`new`), the columns before the statement for `DELETE` and `old`. A `RETURNING` value that is not a column of the written row is lowered like any value.

## Decision 5 — `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `TRUNCATE`

1. **Remaining clauses.** Aliases; `ON CONFLICT` targets on index expressions, collations and operator classes, and `ON CONSTRAINT`, each resolved against the declared unique indexes and constraints, refused as PostgreSQL refuses when none matches; row-value `SET (a, b) = (…)` and `= (subquery)`; `RETURNING` with `*`, aliases, `old` / `new` and `WITH (OLD AS …, NEW AS …)`. `RETURNING` adds reads and no write. An assignment to a subfield or subscript (`SET a[1] = …`, `SET c.f = …`) writes the whole column as `Opaque` over its old value and the value's reads.
2. **Writes through views.** A write to a view follows PostgreSQL's rules for automatically updatable views (one `FROM` relation that is a table or an updatable view; no `WITH`, `DISTINCT`, grouping, `HAVING`, `LIMIT`, `OFFSET`, set operation, aggregate, window or set-returning function at the top level). It resolves to the base table, with each written view column mapped to its base column; writing a view column that is not a plain column reference is refused as PostgreSQL refuses it. `WITH CHECK OPTION` sets `may abort`. A view with an `INSTEAD OF` trigger for the operation is written by the trigger: no target, `sideWrites: every table`. Any other view write is refused as PostgreSQL refuses it. This replaces "a write to a view is not supported yet".
3. **`MERGE`.** Names are checked as for `UPDATE … FROM` with the source as the `FROM`. Each action kind gives one flow: one `update` flow whose assignments are a `Case` over the `WHEN MATCHED … UPDATE` branches (conditions `OpaqueCondition` over the join and `AND` reads, `else` the column unchanged), one `delete` flow with rows `filtered` by an `OpaqueCondition`, and one `insert` flow from the source for the `WHEN NOT MATCHED [BY TARGET]` branches (a `Case` per column, omitted columns their default, `DEFAULT VALUES` and `OVERRIDING` as for `INSERT`). `WHEN NOT MATCHED BY SOURCE` actions join the `update` and `delete` flows. `DO NOTHING` gives no flow. Matched and not-matched actions touch different rows, so Decision 2.3 does not apply between them; PostgreSQL refuses a target row matched twice, so the `update` flow does not multiply rows. `merge_action()` in `RETURNING` is a text value.
4. **`TRUNCATE`.** `ONLY` and `*` truncate the named table. Amended by ADR 0056 Decision 4.4: without ONLY, UPDATE, DELETE, MERGE and TRUNCATE also write the descendants. `CASCADE` also truncates every table that references a truncated one by a foreign key, recursively; `RESTRICT` (the default) is refused when such a table is not in the list, as PostgreSQL refuses it. `RESTART IDENTITY` and `CONTINUE IDENTITY` change no column content; the flows are the same.

## Decision 6 — `CREATE TABLE … AS` and `SELECT … INTO`

1. **Structural.** Both create a table (temporary and unlogged forms, `IF NOT EXISTS`, `ON COMMIT`, the column name list) with the query's result columns, nullable, with no default, constraint or identity, as PostgreSQL does. `USING method`, `WITH (storage_parameter)`, `WITHOUT OIDS` and `TABLESPACE` are kept for formatting and have no structural effect, as for `CREATE TABLE`.
2. **Names.** A result column is named as PostgreSQL names it (its alias, its column, its function name, else `?column?`). Two equal names are refused with `DuplicateColumn`, as PostgreSQL refuses them.
3. **Types: query result typing.** The dialect types each result column as PostgreSQL resolves it: column references (with their modifiers), casts, literals (an integer literal as `integer`, `bigint` or `numeric` by size, a decimal as `numeric`, an unknown string literal as `text`), operators and functions with a known or declared result type, `CASE`, `COALESCE`, `NULLIF`, `GREATEST`, `LEAST` and set operations by PostgreSQL's union resolution, aggregates and window functions by their declared result, `VALUES` columns by union resolution. A column the dialect cannot type makes the statement `NotModelledYet`, naming the column, with the hint to add a cast. The typing is one helper in the dialect, which view columns may use later.
4. **Flows.** A `StructureFlow` with `TableCreated` (content `Null`), then, unless `WITH NO DATA`, an `insert` flow from the query (Decision 2).

## Decision 7 — Forms that wait for a later roadmap

`UPDATE … WHERE CURRENT OF` and `DELETE … WHERE CURRENT OF` need a cursor, and `CREATE TABLE … AS EXECUTE` a prepared statement; cursors and prepared statements are operational statements (ADR 0053 Decision 2) that a later roadmap parses. Until then these forms parse and replay refuses them with `NotModelledYet`.

## Code this relies on

| Path                                            | Symbols                                                                        | Relied on for                                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `libs/postgresql/src/model/data-resolution.ts`  | `resolveDataStatement`, `DataFacts`                                            | Name checks, read and write sets, the current view-write refusal (`UnsupportedStatement`).  |
| `libs/postgresql/src/database.ts`               | `toDataFlow`                                                                   | The flows of a script, from the same replay as `toDatabaseSchema`; one per statement today. |
| `libs/postgresql/src/model/data-flow.ts`        | `flowLowering`, `dataFlow`, `queryRows`                                        | Lowering of data statements; `opaque` rows; no `target` for a several-table `TRUNCATE`.     |
| `libs/postgresql/src/model/data-flow-values.ts` | `assignedValue`, `loweredCondition`, `matchesOnce`                             | Values, conditions and the key rule of a join.                                              |
| `libs/postgresql/src/model/views.ts`            | `resolveQuery`, `rewriteReferences`, `viewModel`, `isMaterialized`             | The query of a view and the references in it.                                               |
| `libs/postgresql/src/model/enum-literals.ts`    | column typing in view queries                                                  | The only typing of view columns today, through column references.                           |
| `libs/core/src/data-flow.ts`                    | `StatementFlow`, `DataFlow`, `StructureFlow`, `classifyFlows`, `structuralKey` | The flow contract, classification and the key of a statement's flows.                       |
| `libs/core/src/net-flow.ts`                     | `foldFlows`, `composeFlows`                                                    | Composition, which applies flows one at a time today.                                       |
| `libs/core/src/data-checks.ts`                  | `checkDataFlows`                                                               | Fit and loss checks.                                                                        |
| `libs/core/src/cost-preview.ts`                 | `costPreview`                                                                  | Cost preview.                                                                               |
| `libs/core/src/dialect.ts`                      | `toDataFlow`                                                                   | The dialect contract that returns the flows.                                                |
| `libs/cli/src/data-tables.ts`                   | callers of `toDataFlow`                                                        | Flows of the files of a migration.                                                          |
| `libs/cli/src/rebase.ts`, `rebase-carried.ts`   | flows by statement index, `regeneratedStep`                                    | Carried and regenerated statements.                                                         |
| `libs/cli/src/finalize.ts`                      | flow lookup by statement index                                                 | Takes the first flow of a statement.                                                        |
| `libs/cli/src/generate.ts`, `draft.ts`          | `dialect.toDataFlow`                                                           | Flows exist only for a dialect that lowers them.                                            |
| `libs/core/src/statement-outcomes.ts`           | `NotModelledYet`                                                               | Decisions 6.3 and 7.                                                                        |

`UndeclaredTable`, `UndeclaredColumn` (Decision 3.2) and `DuplicateColumn` are produced by `model/data-resolution.ts`, `model/scopes.ts`, `database.ts` and `model/alterations.ts` under `libs/postgresql/src`.

### Refusals mirrored from PostgreSQL

Codes are those of [ADR 0036 Decision 3](0036-script-semantics.md#decision-3--preconditions-and-diagnostics) (`NotModelledYet`: [ADR 0053](0053-full-grammar-and-statement-outcomes.md)); the language service's list of them is in `libs/postgresql/src/script-diagnostics.ts`.

| Refusal (Decision)                                                                                                        | Code                   | Where the code is defined or produced                                     |
| ------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------- |
| Write to a view column that is not a plain column reference (5.2)                                                         | `IncompatibleChange`   | `libs/postgresql/src/model/alterations.ts`                                |
| Write to a view that is not updatable (5.2)                                                                               | `IncompatibleChange`   | `libs/postgresql/src/model/alterations.ts`                                |
| `TRUNCATE` of a view (5.2)                                                                                                | `WrongObjectKind`      | `libs/postgresql/src/model/temporary-tables.ts` (`undeclared`)            |
| `ON CONFLICT` target with no matching unique index (5.1)                                                                  | `IncompatibleChange`   | `libs/postgresql/src/model/alterations.ts`                                |
| `ON CONSTRAINT` naming no constraint (5.1)                                                                                | `UndeclaredConstraint` | `libs/postgresql/src/model/alterations.ts`                                |
| `ON CONSTRAINT` naming a constraint with no unique index (5.1)                                                            | `IncompatibleChange`   | `libs/postgresql/src/model/alterations.ts`                                |
| `TRUNCATE` without `CASCADE`, referencing table not listed (5.4)                                                          | `DependentObject`      | `libs/postgresql/src/model/alterations.ts`                                |
| Two result columns of one name (6.2)                                                                                      | `DuplicateColumn`      | `libs/postgresql/src/database.ts`, `libs/core/src/diff.ts`                |
| Two `FROM` items exposing one name (`FROM t, t`, a repeated alias) (3.2)                                                  | `DuplicateRelation`    | `libs/postgresql/src/model/scopes.ts`                                     |
| Alias column list longer than the item's columns: table, view, CTE reference, derived table, `VALUES`, joined table (3.2) | `IncompatibleChange`   | `libs/postgresql/src/model/scopes.ts`                                     |
| `LATERAL` reference to an item across a `RIGHT` or `FULL` join (3.2)                                                      | `IncompatibleChange`   | `libs/postgresql/src/model/scopes.ts`                                     |
| Ambiguous column or table reference; a `NATURAL` / `USING` common column appearing twice on one side (3.2)                | `IncompatibleChange`   | `libs/postgresql/src/model/scopes.ts`, `column-uses.ts` (`ORDER BY`)      |
| `WHERE CURRENT OF`, `CREATE TABLE … AS EXECUTE` (7)                                                                       | `NotModelledYet`       | `libs/core/src/statement-outcomes.ts` (a limit, not a PostgreSQL refusal) |
| Result column the dialect cannot type (6.3)                                                                               | `NotModelledYet`       | `libs/core/src/statement-outcomes.ts` (a limit, not a PostgreSQL refusal) |

**FROM-clause reference refusals (decision 2026-12-11, PGQ-04).** PostgreSQL refuses four reference errors that Decision 3.2 implies. Each reuses an existing code, chosen by PostgreSQL's SQLSTATE class in the same way this table maps `ON CONFLICT` with no matching index (SQLSTATE 42P10, invalid_column_reference) to `IncompatibleChange`:

- A duplicate `FROM` name (42712 duplicate_alias, `table name "t" specified more than once`) is `DuplicateRelation`. That is ADR 0036's code for a name already taken in its name space, and the `FROM` clause is a name space.
- Too many column aliases (42P10, `table "x" has 3 columns available but 4 columns specified` and PostgreSQL's wording for `VALUES` and joins) is `IncompatibleChange`.
- A `LATERAL` reference across a `RIGHT` or `FULL` join (42P10, `invalid reference to FROM-clause entry for table "t"`, detail `The combining JOIN type must be INNER or LEFT for a LATERAL reference.`) is `IncompatibleChange`.
- An ambiguous reference (42702, `column reference "a" is ambiguous`, `common column name "a" appears more than once in left table`; 42P09, `table reference "t" is ambiguous`) is `IncompatibleChange`. That is ADR 0036's code for a refusal whose reason the message gives.

A non-`LATERAL` subquery that references an earlier item stays `UndeclaredTable` (42P01). Messages are PostgreSQL 18's, checked on the engine by the implementing task. Ambiguity is checked at PGQ-04 wherever scopes resolve (views, top-level queries, data statements). A reference is refused as ambiguous only when the resolution is certain: the same query level, after PostgreSQL's precedence rules (merged `USING` / `NATURAL` columns, output names first for a bare `ORDER BY` name, input columns first for `GROUP BY`). Where the resolution cannot be certain, it is not refused. Leaving these forms accepted was rejected: refusals mirror PostgreSQL's (roadmap invariant 1). A new code was rejected: no new diagnostic code (roadmap scope).

## Consequences

- `@uncutsql/core`'s data-flow composition and the checks built on it (fit, loss, cost preview) handle several flows per statement on one snapshot. Existing statements keep one flow, so their outcomes do not change, except `TRUNCATE` of several tables, whose flows now name their targets.
- Writes to views stop being refused when PostgreSQL accepts them.
- `CREATE TABLE … AS` in a schema file declares a table; codegen sees its typed columns.
- Generated migrations do not change.

## Rejected alternatives

- **Parse only, `NotModelledYet` for every new form.** Chosen against by the user (2026-12-11): queries and data statements are what data migrations are made of, and a refusal there blocks the migration.
- **One flow per statement with a combined `write` kind.** It cannot state that `MERGE` inserts some rows and updates others, and would force `opaque` everywhere.
- **Reading data-modifying CTEs in sequence** (each part seeing the previous part's writes). PostgreSQL does not, and the checks would trust values the statement never reads.
- **Typing an unknown `CREATE TABLE … AS` column as `text`.** It would declare a type the database does not have.
