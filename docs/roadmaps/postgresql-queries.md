# PostgreSQL queries roadmap

## Goal and scope

The PostgreSQL dialect parses 21.3% of PostgreSQL 18's grammar ([syntax coverage report](../syntax-coverage/postgresql.md)). Queries and data statements are what data migrations are made of, and the [corpus report](../postgresql-corpus-report.md) shows them blocking real schemas (`WITH`, derived tables, `LATERAL`, the comma `FROM` list, table functions).

This roadmap brings these report sections to 100%, parsed and modelled as [ADR 0054](../adr/0054-postgresql-queries-and-data-statements.md) decides: `Query statements`, the nine `Query:` sections, `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `TRUNCATE` and `CREATE TABLE AS` (210 forms, 51 covered and 13 partial today; the report goes from 21.3% to about 28%). It is the second step of [ADR 0053 Decision 7](../adr/0053-full-grammar-and-statement-outcomes.md#decision-7--order-of-the-work).

Decided with the user (2026-12-11):

- **`MERGE` and `TRUNCATE` are in; `COPY` is not.** `COPY` goes to the operational roadmap.
- **Everything is modelled.** Each form is checked in replay and lowered in the data-flow model, including `MERGE`, data-modifying `WITH`, `CREATE TABLE … AS` and `SELECT … INTO`. Only `WHERE CURRENT OF` and `CREATE TABLE … AS EXECUTE`, which need cursors and prepared statements, are `NotModelledYet` (ADR 0054 Decision 7).

## Architectural invariants

1. **The engine is the reference.** A form is in scope when PostgreSQL 18 accepts and runs it. The syntax coverage catalog lists the forms; a probe added to it is checked on the engine first (`pnpm coverage:syntax --native`). Refusals mirror PostgreSQL's.
2. **Typed and canonical.** Every form parses to a typed AST node whose codec encodes it back canonically. No generic fallback reads an unknown statement or clause as tokens.
3. **Never ignored, sound before exact.** Every parsed statement gets its ADR 0053 class and its effect in replay and in the data-flow model. What the lowering cannot know is `Opaque` (values), `opaque` (rows) or `OpaqueCondition`, which asks; a fit check never passes because a form is unknown.
4. **One snapshot per statement.** The flows of one statement read the state before it (ADR 0054 Decision 2).
5. **One language.** No statement is refused because of the file it is in (ADR 0036 Decision 2.1).
6. **Generated migrations unchanged.** Generator output stays byte-identical; the demo's checks show it. Existing single-flow statements keep their data-flow outcomes, except where ADR 0054 changes them (several-table `TRUNCATE`, writes to views).
7. **The report is current.** A change to what parses regenerates `docs/syntax-coverage/postgresql.md` in the same task; the coverage test fails otherwise.
8. **Parser speed has a budget,** set at PGQ-01 from `pnpm bench:dialects` and checked at PGQ-09.
9. **No backward compatibility.** A changed message, AST shape or flow contract replaces the old one.

## Milestones

| ID     | Owner             | Depends on     | Deliverable                                               | Relative effort | Status  |
| ------ | ----------------- | -------------- | --------------------------------------------------------- | --------------- | ------- |
| PGQ-01 | Docs              | —              | ADR 0054 accepted, speed budget                           | Low             | ✅ Done |
| PGQ-02 | Core / PostgreSQL | PGQ-01         | Several flows per statement, `TRUNCATE`                   | Medium          | ✅ Done |
| PGQ-03 | PostgreSQL        | PGQ-01         | Query statements and clauses                              | Medium          | ✅ Done |
| PGQ-04 | PostgreSQL        | PGQ-03         | `FROM` items and joins                                    | Medium–high     | ✅ Done |
| PGQ-05 | PostgreSQL        | PGQ-02, PGQ-04 | `INSERT`, `UPDATE`, `DELETE`, writes to views             | Medium–high     | ✅ Done |
| PGQ-06 | PostgreSQL        | PGQ-05         | `MERGE`                                                   | Medium–high     | ✅ Done |
| PGQ-07 | PostgreSQL        | PGQ-06         | `WITH`, read-only and data-modifying                      | High            | ✅ Done |
| PGQ-08 | PostgreSQL        | PGQ-02, PGQ-07 | Query result typing, `CREATE TABLE … AS`, `SELECT … INTO` | High            | ✅ Done |
| PGQ-09 | Harness / all     | PGQ-02..08     | Rejection probes, 100%, documentation, release            | Medium          | ✅ Done |

```mermaid
flowchart TD
    Q1[PGQ-01 ADR 0054] --> Q2[PGQ-02 Flows, TRUNCATE]
    Q1 --> Q3[PGQ-03 Query clauses]
    Q3 --> Q4[PGQ-04 FROM items]
    Q2 & Q4 --> Q5[PGQ-05 INSERT, UPDATE, DELETE]
    Q5 --> Q6[PGQ-06 MERGE]
    Q6 --> Q7[PGQ-07 WITH]
    Q2 & Q7 --> Q8[PGQ-08 Result typing, CREATE TABLE AS]
    Q8 --> Q9[PGQ-09 Rejection probes, 100%, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class Q1,Q2,Q3,Q4,Q5,Q6,Q7,Q8,Q9 done
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### PGQ-01 — ADR 0054 accepted, speed budget

- [x] Check ADR 0054 against the code: `resolveDataStatement` and its read and write sets, `toDataFlow` and `data-flow-values.ts`, core's `StatementFlow` and the composition, fit, loss and cost checks that consume flows (`libs/core/src/data-flow.ts` and its callers), view resolution (`model/views.ts`), the existing diagnostic codes ADR 0054 reuses (`UndeclaredTable`, `UndeclaredColumn`, `DuplicateColumn`, the view-write refusal). Cite the paths it relies on in a "Code this relies on" section.
- [x] List each refusal ADR 0054 mirrors from PostgreSQL (non-updatable view column, `ON CONFLICT` with no matching index, `TRUNCATE` without `CASCADE`, duplicate result column) with the existing code it uses. A refusal no existing code fits returns rescope.
- [x] Confirm ADR number 0054 is free on `origin/main` and every `roadmap/*` branch; renumber here if not.
- [x] If a finding contradicts a decision, return rescope.
- [x] Mark ADR 0054 **Accepted** with the date, linking this roadmap.
- [x] Record `pnpm bench:dialects` for PostgreSQL and set the speed budget in `libs/postgresql/DEVELOPMENT.md`, as SQLite's (synthetic `parse` and `analyzeSchema` medians, demo `parse` sum; both commits measured in one session at PGQ-09).

**Acceptance:** ADR 0054 is Accepted and cites existing paths; the baseline and budget are recorded.
**Depends on:** —
**Design:** ADR 0054, this roadmap's invariants.
**Status:** Done. ADR 0054 is Accepted and lists the code and refusal codes it relies on; the baseline and budget are in [`libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#parser-speed-budget-postgresql-queries-roadmap-adr-0054).

### PGQ-02 — Several flows per statement, `TRUNCATE`

- [x] Core: a statement may lower to several flows; composition applies them on one snapshot, and two flows of one statement writing the same table make those flows `opaque` unless the dialect marks them as disjoint ([ADR 0054 Decision 2](../adr/0054-postgresql-queries-and-data-statements.md#decision-2--several-flows-per-statement-one-snapshot)). The fit, loss and cost checks read them so. SQLite flows are unchanged.
      Done: [contract](../../libs/core/DEVELOPMENT.md#several-flows-per-statement).
- [x] `TRUNCATE`: `ONLY name`, `name *`, `RESTART IDENTITY`, `CONTINUE IDENTITY`, `CASCADE`, `RESTRICT`. One `truncate` flow per table, `CASCADE` adding the referencing tables recursively; `RESTRICT` refused as PostgreSQL refuses it (ADR 0054 Decision 5.4).
      Done: [replay](../../libs/postgresql/DEVELOPMENT.md#static-replay-session-data-and-normal-form-adr-0036-s5-6), [flows](../../libs/postgresql/DEVELOPMENT.md#data-flow-lowering-adr-0048).

**Acceptance:** the coverage report shows `TRUNCATE` covered. Core tests cover one-snapshot reads and the same-table rule; the existing data-flow, fit and data-migration corpus tests pass unchanged except the several-table `TRUNCATE` cases, which now name their targets.
**Depends on:** PGQ-01
**Design:** ADR 0054 Decisions 2 and 5.4; ADR 0048 Decision 4.

### PGQ-03 — Query statements and clauses

- [x] Top-level `SELECT` (with and without `FROM`, empty select list), parenthesized query, `VALUES` (with `ORDER BY`, `LIMIT`, `OFFSET`, `FETCH`), `TABLE [ONLY] name [*]`: data, `write: none`, reads reported (ADR 0054 Decision 3.1). Done; `FETCH` comes with the `ORDER BY … FETCH` item below.
- [x] Select list: `table.*` everywhere it is accepted, `DISTINCT ON (…)`. Done.
- [x] `GROUP BY ALL | DISTINCT`, `()`, parenthesized lists, `GROUPING SETS`, `ROLLUP`, `CUBE`, nested elements; `WINDOW name AS (…)`. Done.
- [x] Set operations with `VALUES` and `TABLE` operands, and the partial `UNION` / `INTERSECT` / `EXCEPT` forms. Done.
- [x] `ORDER BY … USING operator`, `NULLS FIRST | LAST` everywhere, `LIMIT ALL`, `OFFSET … ROW | ROWS`, `FETCH FIRST | NEXT … ROW | ROWS ONLY | WITH TIES`. Done: [canonical prints](../../libs/postgresql/DEVELOPMENT.md#canonical-prints-of-data-statements-adr-0046-decision-3-dmg-05-1).
- [x] Locking clause: `FOR UPDATE | NO KEY UPDATE | SHARE | KEY SHARE`, `OF`, `NOWAIT`, `SKIP LOCKED`, several clauses, after `LIMIT` / `OFFSET`. Done.
- [x] Data flow: the row rules of ADR 0054 Decision 3.3 for these clauses. Done.

**Acceptance:** the coverage report shows `Query statements`, `Query: select list and DISTINCT`, `Query: WHERE, GROUP BY, HAVING, WINDOW`, `Query: set operations`, `Query: ORDER BY, LIMIT, OFFSET, FETCH`, `Query: locking clause` (except the three forms whose probes use a comma-separated FROM list, accepted at PGQ-04) and the `VALUES` and `TABLE` forms of `Query: VALUES, TABLE and SELECT INTO` covered. The language service highlights, outlines and completes inside a top-level query.
**Depends on:** PGQ-01
**Design:** ADR 0054 Decision 3.
**Status:** Decision 2026-12-11: the locking-clause forms whose probes need a comma `FROM` list are accepted at PGQ-04 (comma lists are PGQ-04 scope); PGQ-03 implements `OF`, `NOWAIT` and several clauses and tests them with joins. PGQ-03-5 (2026-12-11): a data statement or query that calls a declared function that may write now writes every table ([decision](../../libs/postgresql/DEVELOPMENT.md#data-flow-lowering-adr-0048)).

### PGQ-04 — `FROM` items and joins

- [x] `ONLY`, `*`, `ONLY (name)`, alias with column list, `TABLESAMPLE SYSTEM | BERNOULLI … [REPEATABLE]`.
      Done for all items: [FROM scopes and column sources](../../libs/postgresql/DEVELOPMENT.md#from-scopes-adr-0054-decision-32-pgq-04-1-c), [data flow](../../libs/postgresql/DEVELOPMENT.md#data-flow-lowering-adr-0048).
- [x] Derived tables: `(select)` with and without alias, with column aliases, `(VALUES …) alias (…)`, `LATERAL (select)`.
- [x] Table functions: `f(…)` with alias and column aliases, `WITH ORDINALITY`, column definition lists, `LATERAL`, `ROWS FROM (…)` with column definitions and `WITH ORDINALITY`. Result columns from the declared function or the built-in catalog, or from the definition list.
- [x] Comma-separated `FROM` lists; `NATURAL` joins; `USING (…) AS alias`; parenthesized joined tables with alias.
- [x] Name resolution and scopes as ADR 0054 Decision 3.2 states, in queries, views and data statements alike; data-flow rows as Decision 3.3.

**Acceptance:** the coverage report shows `Query: FROM items` and `Query: joins` covered. The corpus report's `derived table`, `LATERAL`, `comma-separated FROM list` and `table function` blockers are gone. The three `Query: locking clause` forms whose probes use a comma-separated `FROM` list (`FOR lock_strength OF from_reference [, ...]`, `FOR lock_strength … NOWAIT`, `Several locking clauses`) are covered too; `OF` resolves against comma-list items.
**Depends on:** PGQ-03
**Design:** ADR 0054 Decision 3.
**Status:** Decision 2026-12-11: FROM-clause reference refusals reuse `DuplicateRelation` and `IncompatibleChange` ([ADR 0054](../adr/0054-postgresql-queries-and-data-statements.md#refusals-mirrored-from-postgresql)). Decision 2026-12-11: a value's reads take a `FROM` item's reads only for the items it references, never `ON` conditions or `TABLESAMPLE` arguments ([data flow](../../libs/postgresql/DEVELOPMENT.md#data-flow-lowering-adr-0048)); implemented in `readsOf` (PGQ-04-3-b).

### PGQ-05 — `INSERT`, `UPDATE`, `DELETE`, writes to views

- [x] `INSERT … AS alias`; subfield and subscript targets; `ON CONFLICT` on index expressions, `COLLATE`, operator classes and `ON CONSTRAINT name`, resolved against declared unique indexes and constraints; `DO UPDATE SET (…) = (…)` and `= (subquery)`.
      PGQ-05-1; arbiter inference limits in [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#insert-update-and-delete-clauses-adr-0054-decisions-51-and-7-pgq-05-1).
- [x] `UPDATE`: `SET (…) = ROW (…)` / `(subquery)`, subfield and subscript targets, `name *`, every `FROM` item. `DELETE`: `name *`, every `USING` item.
- [x] `RETURNING` on all three: `*`, expressions with aliases, `old` / `new`, `WITH (OLD AS …, NEW AS …)`.
      PGQ-05-2; see [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#returning-adr-0054-decision-51-pgq-05-2).
- [x] `WHERE CURRENT OF cursor` parses; replay refuses it with `NotModelledYet` (ADR 0054 Decision 7).
- [x] Writes through automatically updatable views, `WITH CHECK OPTION`, `INSTEAD OF` triggers, and the refusals, as [ADR 0054 Decision 5.2](../adr/0054-postgresql-queries-and-data-statements.md#decision-5--insert-update-delete-merge-truncate) states, in name resolution, read and write sets and data flow.
      PGQ-05-3; PGQ-05-4 names base view outputs as PostgreSQL does. `CREATE VIEW` does not parse `WITH CHECK OPTION` yet, see [DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#writes-through-views-adr-0054-decision-52-pgq-05-3).

**Acceptance:** the coverage report shows `INSERT`, `UPDATE` and `DELETE` covered, except the `WITH …` forms (PGQ-07). Tests cover each view-write outcome against PostgreSQL with a native test per refusal, and the data-migration corpus passes unchanged.
**Depends on:** PGQ-02, PGQ-04
**Design:** ADR 0054 Decisions 5.1, 5.2 and 7; ADR 0046; ADR 0048.

### PGQ-06 — `MERGE`

- [x] Parse every `MERGE` form of the catalog: `ONLY`, aliases, table or query source, `WHEN MATCHED`, `WHEN NOT MATCHED [BY TARGET]`, `WHEN NOT MATCHED BY SOURCE`, `AND` conditions, `UPDATE SET` (row-value forms included), `DELETE`, `INSERT` (column list, `OVERRIDING`, `DEFAULT VALUES`), `DO NOTHING`, several `WHEN` clauses, `RETURNING` with `merge_action()` and `old` / `new`.
- [x] Name checks, read and write sets, and the flows of ADR 0054 Decision 5.3; triggers and foreign-key actions as for the other writes.
      Done: [MERGE names and sets](../../libs/postgresql/DEVELOPMENT.md#merge-names-and-sets-adr-0054-decision-53-pgq-06-2); PGQ-06-3 unions `INSERT` columns across branches.

**Acceptance:** the coverage report shows `MERGE` covered, except `WITH … MERGE` (PGQ-07). Data-flow tests cover each action kind and a mixed `MERGE`; a differential test against PostgreSQL checks the written values of a representative `MERGE`.
**Depends on:** PGQ-05
**Design:** ADR 0054 Decisions 2 and 5.3.

### PGQ-07 — `WITH`, read-only and data-modifying

- [x] Parse `AS (values)`, `MATERIALIZED`, `NOT MATERIALIZED`, `RECURSIVE` with `SEARCH DEPTH | BREADTH FIRST` and `CYCLE` (both forms), `WITH` in subqueries, `WITH` before `INSERT`, `UPDATE`, `DELETE` and `MERGE`, and data-modifying CTEs (`INSERT`, `UPDATE`, `DELETE`, `MERGE`, also under `RECURSIVE`).
      Done: read-only `WITH` (PGQ-07-1) and data-modifying CTEs (PGQ-07-2) parse; PostgreSQL's placement refusals are parse errors.
- [x] Lowering as [ADR 0054 Decision 4](../adr/0054-postgresql-queries-and-data-statements.md#decision-4--with): read-only CTEs inline, recursive ones `opaque`; each data-modifying CTE gives its own flows on the statement's snapshot; `RETURNING` read by another part carries the written values.
      Done (PGQ-07-2): finalize asks once per destructive CTE; see [`libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md). PGQ-07-4: the README documents it.

**Acceptance:** the coverage report shows `Query: WITH` and the `WITH …` forms of `INSERT`, `UPDATE`, `DELETE` and `MERGE` covered. The corpus report's `WITH` blocker is gone. Tests cover one-snapshot reads across CTEs and the same-table rule.
**Depends on:** PGQ-06
**Design:** ADR 0054 Decisions 2 and 4.

### PGQ-08 — Query result typing, `CREATE TABLE … AS`, `SELECT … INTO`

- [x] One query result typing helper in the dialect, typing result columns as [ADR 0054 Decision 6.3](../adr/0054-postgresql-queries-and-data-statements.md#decision-6--create-table--as-and-select--into) states; an untyped column makes the statement `NotModelledYet` with the cast hint.
      Done (PGQ-08-1): `queryResultTypes` (`model/query-result-types.ts`), checked against `pg_attribute`; see [`libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md).
      Done (PGQ-08-4): `||` with an unknown literal types as the bytea or jsonb operand; `NULLIF` of integer, real/double or date/timestamp pairs keeps the left type. Cases in `tests/fixtures/query-result-cases.ts`, native suite green.
- [x] Parse every `CREATE TABLE AS` form (temporary, unlogged, `IF NOT EXISTS`, column list, `USING`, `WITH (…)`, `WITHOUT OIDS`, `ON COMMIT`, `TABLESPACE`, `WITH [NO] DATA`) and `SELECT … INTO [TEMPORARY | TEMP | UNLOGGED] [TABLE]` with other clauses. `CREATE TABLE … AS EXECUTE` parses and is `NotModelledYet`.
      Done (PGQ-08-2): `CreateTableAs` and the select core `into` parse and print; misplaced `INTO` is refused with PostgreSQL's messages.
- [x] Replay creates the table (Decision 6.1–6.2, temporary tables as today); flows as Decision 6.4. Codegen sees the columns.
      Done (PGQ-08-2): `SELECT … INTO` replays as `CREATE TABLE … AS`; flows `TableCreated` then `insert`; both coverage sections covered.

**Acceptance:** the coverage report shows `CREATE TABLE AS` and `Query: VALUES, TABLE and SELECT INTO` covered. Typing tests compare each typed column with PostgreSQL's (`pg_attribute` after the statement runs natively), one case per rule.
**Depends on:** PGQ-02, PGQ-07
**Design:** ADR 0054 Decision 6.

### PGQ-09 — Rejection probes, 100%, documentation and release

- [x] PostgreSQL rejection probes for these sections where a rule is easy to get too loose: clause order, reserved words as bare aliases, option combinations (`FETCH … WITH TIES` without `ORDER BY`, `SKIP LOCKED` with `NOWAIT`, `DEFAULT VALUES` with `OVERRIDING`), forms the grammar diagrams suggest that PostgreSQL refuses. Checked with `--native`. About 35 probes in `statements.ts` and `relations.ts`; the parser already refused all of them.
- [x] The sections of this roadmap read 100%, and no rejection probe is accepted. All 49 rejection probes are refused (report).
- [x] `pnpm bench:dialects` is within the PGQ-01 budget. Done: all three measures are within +25% of 02afb0f2 ([record](../../libs/postgresql/DEVELOPMENT.md#budget-check-at-pgq-09-2026-12-11)).
- [x] `libs/postgresql/README.md` covers queries, data statements, `CREATE TABLE … AS` and their effects; `libs/postgresql/DEVELOPMENT.md` and `libs/core/DEVELOPMENT.md` match; the root README is current. Changesets for each changed package. Done: README and changesets updated; the root README needed no change.
- [x] PGQ-09-4: migrations accept every query and data statement form the dialect parses before `COMMIT` (ADR 0046 Decision 2.1); the driver allowlist no longer refuses `MERGE`, `RETURNING`, `TRUNCATE` options, `SELECT … INTO` or data-modifying `WITH`. Done: `allowed()` in the driver and its tests; after-`COMMIT` refusal unchanged.
- [x] PGQ-09-5: `.changeset/postgresql-queries-with-postgresql.md` is `major`, with a `Breaking:` line per concern. Done: the AST, schema-file, view-write, `TRUNCATE`, `set_config` and volatile-function changes are listed; the branch's other breaking entries in `libs/postgresql/DEVELOPMENT.md` are added.

**Acceptance:** `pnpm verify` passes; the sections of this roadmap read 100% in the PostgreSQL report.
**Depends on:** PGQ-02, PGQ-03, PGQ-04, PGQ-05, PGQ-06, PGQ-07, PGQ-08
**Design:** ADR 0053, ADR 0054.

## Later, out of scope

- `COPY` (operational roadmap); cursors and prepared statements, which make `WHERE CURRENT OF` and `CREATE TABLE … AS EXECUTE` modelled.
- Value expressions, type names, SQL/JSON and XML, `JSON_TABLE` and `XMLTABLE` (types and expressions roadmap).
- Inheritance and partitions in name resolution and data flow.
- Per-table `HarmlessWrites` (or flows keyed by target): a data-modifying CTE's overwrites always ask at finalize, whatever the statement's harmless writes.
- Typing view columns with the query result typing helper.
- `generate` writing any of these forms.
- Experimental dialects.
