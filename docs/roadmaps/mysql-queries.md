# MySQL queries roadmap

## Goal and scope

Queries and data statements are what data migrations are made of. After the [MySQL foundations roadmap](mysql-foundations.md), MySQL has data flows, fit guards and data statements in migrations, but its grammar still parses only the queries of `CREATE VIEW` and the data forms MYF added.

This roadmap brings these MySQL report sections to 100% parsed and 100% modelled: `Query statements`, `Query: select list and modifiers`, `Query: FROM items`, `Query: joins`, `Query: WHERE, GROUP BY, HAVING, WINDOW`, `Query: set operations`, `Query: ORDER BY and LIMIT`, `Query: locking clauses`, `Query: WITH`, `Query: SELECT … INTO variables`, `Optimizer hints`, `INSERT`, `REPLACE`, `UPDATE`, `DELETE`, `TRUNCATE` and `CREATE TABLE … SELECT`, as [ADR 0066](../adr/0066-mysql-queries-and-data-statements.md) decides and [ADR 0055 Decision 3.4](../adr/0055-model-coverage.md#decision-3--where-it-is-reported) measures. Forms and probes are counted at MYQ-01 from the [MySQL report](../syntax-coverage/mysql.md). It is the third step of [ADR 0064 Decision 7](../adr/0064-mysql-full-grammar.md#decision-7--order-of-the-work) and follows the [PostgreSQL queries roadmap](postgresql-queries.md) (PGQ), whose code and decisions it reuses.

Probes whose setup belongs to a later roadmap stay blocked by setup and are owned by that roadmap (ADR 0056 Decision 11.3):

- Partitioned tables (tables, ADR 0067): the `PARTITION (…)` selection probes on a partitioned table.
- `ALGORITHM = TEMPTABLE` views, stored functions and triggers (schema objects, ADR 0069): the view-write refusal for `TEMPTABLE`, writes that call a stored function, writes under a `BEFORE` trigger.
- `SET sql_mode` and `SET @variable` (operational, ADR 0072): `SET_VAR(sql_mode = …)` hints, probes that read a variable set by `SET`.

Decided 2026-12-18 (Claude, under ADR 0064 Decision 2; open to the user's review):

- **PostgreSQL's answers hold.** Everything is modelled; several flows per statement on one snapshot; writes through updatable views are modelled; recursive CTEs are opaque (ADR 0054). MySQL has no `MERGE`, `RETURNING` or data-modifying `WITH`, so those decisions do not apply, and neither does `WHERE CURRENT OF` / `CREATE TABLE … AS EXECUTE`.
- **Assignments read left to right** within a row, as MySQL evaluates them; cross-table assignments of a multi-table `UPDATE` are opaque (ADR 0066 Decision 2).
- **`IGNORE` is accepted, coercion is not.** A write under `IGNORE` whose values may not fit is refused with `NoFitGuard` (ADR 0066 Decision 5.4).
- **`REPLACE` is a delete and an insert,** and `ON DUPLICATE KEY UPDATE` an upsert through core's `upsertValue` (ADR 0066 Decisions 5.2 and 5.3).
- **`LOAD DATA`, `INTO OUTFILE` and `INTO DUMPFILE` go to the operational roadmap,** as `COPY` did.
- **The query runtime (`@uncutsql/query`) does not target MySQL here** (ADR 0066 Open question 4).

## Architectural invariants

1. **The engine is the reference.** A form is in scope when MySQL 8.4 accepts and runs it. The syntax coverage catalog lists the forms; a probe added to it is checked on the pinned server first (`pnpm coverage:syntax --native`). Refusals mirror MySQL's, with its messages; the few stricter ones are named in ADR 0066.
2. **Typed and canonical.** Every form parses to a typed AST node whose codec encodes it back canonically. No generic fallback reads an unknown statement, clause or hint as tokens.
3. **Never ignored, sound before exact.** Every parsed statement gets its ADR 0053 class and its effect in replay and in the data-flow model. What the lowering cannot know is `Opaque`, `opaque` or `OpaqueCondition`, which asks; a fit check never passes because a form is unknown.
4. **One snapshot per statement, ordered assignments.** The rows of a statement read the state before it; assignments within a row read left to right (ADR 0066 Decision 2).
5. **Shared before copied.** Logic PGQ wrote in `libs/postgresql` that is not PostgreSQL-specific moves to `@uncutsql/core` in the milestone that needs it, with PostgreSQL's output byte-identical (ADR 0064 Decision 3).
6. **One language.** No statement is refused because of the file it is in (ADR 0036 Decision 2.1).
7. **Generated migrations unchanged.** Generator output stays byte-identical for MySQL, PostgreSQL and SQLite; the demo's checks show it.
8. **The report is current.** A change to what parses or what replay models regenerates `docs/syntax-coverage/mysql.md` in the same task; `pnpm coverage:syntax --check` fails otherwise.
9. **MariaDB stays green.** `@uncutsql/mariadb`'s tests pass; a form MariaDB does not accept is refused by its hook with "is not supported yet" (ADR 0064 Decision 9).
10. **Parser speed has a budget,** set at MYQ-01 from `pnpm bench:dialects` and checked at MYQ-08.
11. **No backward compatibility.** A changed message, AST shape or flow contract replaces the old one.
12. **Catalogs are not bent to the measure.** A probe is never removed or simplified to make it parse or model.

## Milestones

| ID     | Owner         | Depends on     | Deliverable                                                                        | Relative effort | Status  |
| ------ | ------------- | -------------- | ---------------------------------------------------------------------------------- | --------------- | ------- |
| MYQ-01 | Docs          | MYF            | ADR 0066 accepted, speed budget, form counts                                       | Low             | ⬜ Todo |
| MYQ-02 | Core / MySQL  | MYQ-01         | Query statements and clauses, optimizer hints                                      | Medium          | ⬜ Todo |
| MYQ-03 | Core / MySQL  | MYQ-02         | `FROM` items, joins, index hints, partition selection                              | Medium          | ⬜ Todo |
| MYQ-04 | MySQL         | MYQ-03         | `INSERT`, `REPLACE`, single-table `UPDATE` and `DELETE`, `IGNORE`, writes to views | Medium–high     | ⬜ Todo |
| MYQ-05 | MySQL         | MYQ-04         | Multi-table `UPDATE` and `DELETE`, `TRUNCATE`                                      | Medium          | ⬜ Todo |
| MYQ-06 | MySQL         | MYQ-03         | `WITH`, read-only and recursive                                                    | Low             | ⬜ Todo |
| MYQ-07 | Core / MySQL  | MYQ-04, MYQ-06 | Query result typing, `CREATE TABLE … SELECT`, `SELECT … INTO @variable`            | High            | ⬜ Todo |
| MYQ-08 | Harness / all | MYQ-02..07     | Rejection probes, 100%, driver, documentation, release                             | Medium          | ⬜ Todo |

```mermaid
flowchart TD
    Q1[MYQ-01 ADR 0066] --> Q2[MYQ-02 Query clauses, hints]
    Q2 --> Q3[MYQ-03 FROM items, joins]
    Q3 --> Q4[MYQ-04 INSERT, REPLACE, UPDATE, DELETE]
    Q4 --> Q5[MYQ-05 Multi-table writes, TRUNCATE]
    Q3 --> Q6[MYQ-06 WITH]
    Q4 & Q6 --> Q7[MYQ-07 Result typing, CREATE TABLE SELECT, INTO]
    Q5 & Q7 --> Q8[MYQ-08 Rejection probes, 100%, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

PGQ's `MERGE` (PGQ-06) and data-modifying `WITH` (PGQ-07) have no counterpart, and PGQ-02's core work (several flows per statement) is reused as it is: this roadmap has eight milestones where PGQ had nine, and its core changes are moves, not new contracts.

### MYQ-01 — ADR 0066 accepted, speed budget, form counts

- [ ] Check ADR 0066 against the code as MYF left it: MySQL's `toDataFlow`, `onDataStatement`, `fitGuard` and the data forms MYF parses; core's `disjointGroup`, `parts`, `upsertValue`, `identityCall`, `firedSideWrites`; MySQL's query codecs and view model. Update its "Code this relies on" section.
- [ ] Count the forms and probes of this roadmap's sections from the MySQL report and write them into "Goal and scope", with the blocked-by-setup probes per owning roadmap.
- [ ] Confirm natively each fact ADR 0066 marks "to confirm": the error numbers and messages of its refusal table; left-to-right reading in `ON DUPLICATE KEY UPDATE`; the derived-table exception to error 1093; `/*+ … */` read as a comment outside the hint position; `TABLE t INTO …`; the view updatability list (`LIMIT` included); `REPLACE` firing `ON DELETE` actions; `DELAYED` accepted and ignored.
- [ ] List the PGQ code that MYQ-02..07 move to core (candidates: the `FROM` scope model and its ambiguity rules from `scopes.ts`, CTE inlining from `derived-tables.ts`, the key rule `matchesOnce`, the updatable-view test), with the milestone that moves each. A part that is PostgreSQL-specific stays.
- [ ] Confirm ADR number 0066 is free on `origin/main` and every `roadmap/*` branch; renumber here if not.
- [ ] If a finding contradicts a decision, return rescope.
- [ ] Mark ADR 0066 **Accepted** with the date, linking this roadmap.
- [ ] Record `pnpm bench:dialects` for MySQL and set the speed budget in `libs/mysql/DEVELOPMENT.md`, as PGQ-01 did.

**Acceptance:** ADR 0066 is Accepted and cites existing paths; form counts, the baseline and the budget are recorded.
**Depends on:** the MySQL foundations roadmap (MYF), closed.
**Design:** ADR 0066, ADR 0064, this roadmap's invariants.

### MYQ-02 — Query statements and clauses, optimizer hints

- [ ] Top-level `SELECT` (with and without `FROM`, `FROM DUAL`), parenthesized query, `TABLE t [ORDER BY …] [LIMIT …]`, `VALUES ROW(…), … [ORDER BY …] [LIMIT …]`: data, `write: none`, reads reported (ADR 0066 Decision 3.1). Reuses PGQ-03's statement path.
- [ ] Select list `t.*` everywhere MySQL accepts it; `DISTINCT`, `DISTINCTROW`, `ALL`; select modifiers (Decision 3.6).
- [ ] `GROUP BY … WITH ROLLUP`, `HAVING`, `WINDOW name AS (…)` with named window references; `ORDER BY` with `WITH ROLLUP`.
- [ ] Set operations `UNION`, `INTERSECT`, `EXCEPT` with `ALL` / `DISTINCT`, parenthesized operands, `TABLE` and `VALUES` operands, outer `ORDER BY` and `LIMIT`.
- [ ] `LIMIT n`, `LIMIT m, n`, `LIMIT n OFFSET m` with literals and `?`.
- [ ] Locking clauses (Decision 3.7): `FOR UPDATE | SHARE`, `OF`, `NOWAIT`, `SKIP LOCKED`, several clauses, `LOCK IN SHARE MODE`.
- [ ] Optimizer hints (Decision 9): lexer tokens for `/*+ … */` at the hint position, typed hints of MySQL 8.4 with their arguments, `SET_VAR` and `MAX_EXECUTION_TIME` effects, unknown or malformed hints refused. Hint table and index names resolve once MYQ-03 lands.
- [ ] Data flow: the row rules of Decision 3.3 for these clauses, reusing PGQ-03's lowering through the core moves MYQ-01 listed.
- [ ] MariaDB: its hook refuses the forms it does not accept (`TABLE`, `VALUES ROW`, `INTERSECT`/`EXCEPT` variants, hints it reads otherwise), its tests green.

**Acceptance:** the report shows `Query statements`, `Query: select list and modifiers`, `Query: WHERE, GROUP BY, HAVING, WINDOW`, `Query: set operations`, `Query: ORDER BY and LIMIT`, `Query: locking clauses` and `Optimizer hints` covered, except forms whose probes need `FROM` items of MYQ-03 (accepted there). The language service highlights, outlines and completes inside a top-level query.
**Depends on:** MYQ-01
**Design:** ADR 0066 Decisions 3 and 9; ADR 0054 Decision 3.

### MYQ-03 — `FROM` items, joins, index hints, partition selection

- [ ] Derived tables with alias and column list, `LATERAL`, `(VALUES ROW …) AS v (…)`; parenthesized joined tables; comma lists; `NATURAL [LEFT | RIGHT] [OUTER] JOIN`; `STRAIGHT_JOIN`; `CROSS JOIN … ON`; `{ OJ … }`. `Join.right` becomes any `FROM` item.
- [ ] Name resolution and scopes as ADR 0066 Decision 3.2 states, in views, queries and data statements alike, through the scope model moved to core from PGQ-04's `scopes.ts`. The refusals of ADR 0066's table for names, aliases and ambiguity.
- [ ] Index hints (Decision 3.4) resolved against the table's indexes, `UndeclaredIndex` when missing.
- [ ] `PARTITION (…)` on table references in queries (Decision 3.5): parsed; refused on a table that is not partitioned; the partitioned case completes when the tables roadmap models partitioning.
- [ ] Data-flow rows as Decision 3.3; a value takes the reads of the items it references only (PGQ-04's `readsOf` decision).

**Acceptance:** the report shows `Query: FROM items` and `Query: joins` covered, and the forms MYQ-02 left to them, apart from probes blocked by setup on partitioned tables (owned by the tables roadmap). Native tests cover each refusal. MariaDB's tests pass.
**Depends on:** MYQ-02
**Design:** ADR 0066 Decision 3; ADR 0054 Decision 3.2 and its FROM-clause refusals.

### MYQ-04 — `INSERT`, `REPLACE`, single-table `UPDATE` and `DELETE`, `IGNORE`, writes to views

- [ ] `INSERT` and `REPLACE` with `VALUES` / `VALUE` (`ROW(…)`, empty rows), `SET`, a query, `TABLE t`; `PARTITION (…)`; `DEFAULT`, `DEFAULT(col)`; `LOW_PRIORITY`, `DELAYED`, `HIGH_PRIORITY`; any ADR 0046 Decision 1 form MYF left out.
- [ ] `ON DUPLICATE KEY UPDATE` with `VALUES(col)` and the row alias `AS new [(…)]`, lowered through core's `upsertValue` (Decision 5.2). `REPLACE` as a `delete` and an `insert` flow, the delete reported as a part, triggers and `ON DELETE` actions as side writes (Decision 5.3).
- [ ] Single-table `UPDATE` and `DELETE` with alias, `PARTITION`, `ORDER BY`, `LIMIT`, `LOW_PRIORITY`, `QUICK` (Decision 5.5); the same-table subquery refusal (Decision 5.6); the generated-column refusal and `AUTO_INCREMENT` identity values (Decision 5.1).
- [ ] Left-to-right assignments in `VALUES`, `SET`, `UPDATE` and `ON DUPLICATE KEY UPDATE` (Decision 2.3), with a differential test against MySQL per form.
- [ ] `IGNORE` on `INSERT`, `UPDATE`, `DELETE`: rows `opaque`, the modifier passed to MySQL's fit-guard hook, which answers `NoGuardPossible` for every reason (Decision 5.4), as SQLite's `OR` verb. Fit-guard cases added to MySQL's table in `libs/mysql/DEVELOPMENT.md`.
- [ ] Writes through views (Decision 5.7): MySQL's updatable and insertable rules, join views, `WITH CHECK OPTION`, each refusal with MySQL's message, reusing PGQ-05's view-write resolution through core where it is not PostgreSQL-specific.

**Acceptance:** the report shows `INSERT` and `REPLACE` covered, and the single-table forms of `UPDATE` and `DELETE`, except `WITH …` forms (MYQ-06). Native tests cover each view-write outcome and each refusal; differential tests check the written values of `ON DUPLICATE KEY UPDATE`, `REPLACE` and a left-to-right `UPDATE`; the data-migration corpus passes unchanged.
**Depends on:** MYQ-03
**Design:** ADR 0066 Decisions 2 and 5; ADR 0054 Decisions 5.1 and 5.2; ADR 0049.

### MYQ-05 — Multi-table `UPDATE` and `DELETE`, `TRUNCATE`

- [ ] Multi-table `UPDATE t1 JOIN t2 … SET` and `UPDATE t1, t2 SET`, with `IGNORE`: one `update` flow per written table, cross-table reads `Opaque` (Decision 2.4), rows by the key rule, one part per table.
- [ ] Multi-table `DELETE t1, t2 FROM …` and `DELETE FROM t1, t2 USING …`, `t.*` targets, `IGNORE`, `QUICK`: one `delete` flow per table, `may abort` with foreign keys (Decision 5.8), one part per table so finalize asks once per table.
- [ ] `TRUNCATE [TABLE] t`: one `truncate` flow; the foreign-key and view refusals; implicit commit in replay (ADR 0066 Decision 6). Reuses PGQ-02's `TRUNCATE` lowering.

**Acceptance:** the report shows `UPDATE` and `DELETE` covered except their `WITH …` forms, and `TRUNCATE` covered. Tests cover the part questions of a multi-table `DELETE`, cross-table opacity, and each `TRUNCATE` refusal natively.
**Depends on:** MYQ-04
**Design:** ADR 0066 Decisions 2, 5.8 and 6; ADR 0054 Decisions 2 and 5.4.

### MYQ-06 — `WITH`, read-only and recursive

- [ ] `WITH [RECURSIVE] name [(columns)] AS (…)` before `SELECT`, `UPDATE`, `DELETE`, inside `INSERT … SELECT`, `REPLACE … SELECT` and `CREATE TABLE … SELECT`'s query, in subqueries and derived tables. A writing CTE body is a parse error with MySQL's message.
- [ ] Lowering as ADR 0066 Decision 4: inlined through PGQ-07's CTE inlining moved to core; recursive CTEs `opaque` and `may abort`.

**Acceptance:** the report shows `Query: WITH` and the `WITH …` forms of `UPDATE`, `DELETE`, `INSERT` and `REPLACE` covered. Tests cover one-snapshot reads through a CTE and recursive opacity.
**Depends on:** MYQ-03
**Design:** ADR 0066 Decision 4; ADR 0054 Decision 4.1.

### MYQ-07 — Query result typing, `CREATE TABLE … SELECT`, `SELECT … INTO @variable`

- [ ] One query result typing helper in `libs/mysql`, typing result columns as ADR 0066 Decision 7.4 states; an untyped column makes the statement `NotModelledYet` with the cast hint. Where PGQ-08's `queryResultTypes` has a walk that is not PostgreSQL-specific, it moves to core and both dialects give their rules.
- [ ] Typing cases in a fixture, each checked against `information_schema.COLUMNS` after the statement runs natively, one case per rule (attributes kept from source columns included).
- [ ] Parse every `CREATE TABLE … SELECT` form: `TEMPORARY`, `IF NOT EXISTS`, definitions before the query, table options, `IGNORE` / `REPLACE`, `AS`, a `TABLE` or `VALUES` query where MySQL accepts it. Replay creates the table with MySQL's column rule (Decision 7.2); flows `TableCreated` then `insert`; codegen sees the columns.
- [ ] `SELECT … INTO @a, …` in each position, `TABLE t INTO …` if confirmed at MYQ-01; the replay session's user variables (Decision 8.2); the local-variable refusal outside routines; per-statement report of variables set and read (Decision 8.4).

**Acceptance:** the report shows `CREATE TABLE … SELECT` and `Query: SELECT … INTO variables` covered (`INTO OUTFILE` / `DUMPFILE` are in the operational roadmap's `LOAD DATA, LOAD XML and INTO OUTFILE`). Typing tests compare each typed column with MySQL's.
**Depends on:** MYQ-04, MYQ-06
**Design:** ADR 0066 Decisions 7 and 8; ADR 0054 Decision 6.

### MYQ-08 — Rejection probes, 100%, driver, documentation and release

- [ ] MySQL rejection probes for these sections where a rule is easy to get too loose: clause order, `INTO` twice, `ORDER BY` / `LIMIT` on multi-table writes, `NOWAIT` with `SKIP LOCKED`, row alias with `INSERT … SELECT`, `TRUNCATE` of two tables, `OFFSET` without `LIMIT`, `GROUP BY … ASC`, a derived table without alias, reserved words as bare aliases. Checked with `--native`.
- [ ] The sections of this roadmap read 100% parsed and 100% modelled, blocked-by-setup probes aside, and no rejection probe is accepted.
- [ ] `pnpm bench:dialects` is within the MYQ-01 budget.
- [ ] The MySQL driver runs every data form the dialect parses, under the rule MYF set for data statements and resume, and refuses to resume past a user-variable dependency (ADR 0066 Open question 3, as answered). Native tests run `ON DUPLICATE KEY UPDATE`, `REPLACE`, a multi-table `DELETE`, `TRUNCATE` and `CREATE TABLE … SELECT` in a migration.
- [ ] `libs/mysql/README.md` covers queries, data statements, `CREATE TABLE … SELECT` and their effects, MySQL forms not covered yet worded "not yet"; `libs/mysql/DEVELOPMENT.md` and `libs/core/DEVELOPMENT.md` match; the root README is current.
- [ ] Changesets for each changed package; MySQL's is `major`, with a `Breaking:` line per concern (AST shape, the lexer's hint tokens, view writes).

**Acceptance:** `pnpm verify` passes; the sections of this roadmap read 100% in the MySQL report.
**Depends on:** MYQ-02, MYQ-03, MYQ-04, MYQ-05, MYQ-06, MYQ-07
**Design:** ADR 0053, ADR 0064, ADR 0066.

## Later, out of scope

- `LOAD DATA`, `LOAD XML`, `INTO OUTFILE`, `INTO DUMPFILE`, `HANDLER`, `DO`, `SET @variable` (operational roadmap).
- Value expressions, functions, `OVER`, `JSON_TABLE`, `MATCH … AGAINST`, variable references in expressions (types and expressions roadmap).
- Partitioned tables in name resolution and data flow (tables roadmap); `ALGORITHM` of views, stored functions, triggers and `INTO local_variable` in routines (schema objects roadmap).
- `ONLY_FULL_GROUP_BY` checks (ADR 0066 Open question 5).
- SQLite's `REPLACE` as a `delete` and an `insert` flow (ADR 0066 Open question 1).
- Per-table `HarmlessWrites`, as in the PostgreSQL queries roadmap.
- A MySQL target for `@uncutsql/query` and `@uncutsql/generator-query`, by its own ADR (ADR 0066 Open question 4).
- Typing view columns with the query result typing helper.
- `generate` writing any of these forms.
- MariaDB-specific forms (`RETURNING`, `DELETE … RETURNING`, sequences): MariaDB is not a target (ADR 0064 Decision 9).
