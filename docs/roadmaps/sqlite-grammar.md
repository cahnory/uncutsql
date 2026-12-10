# SQLite grammar roadmap

## Goal and scope

The SQLite dialect parses 69.1% of SQLite's grammar ([syntax coverage report](../syntax-coverage/sqlite.md)): every form of 431 counts for the share of its probes that parse. Expressions, queries, `CREATE TABLE`, indexes, views and triggers are complete. The 136 forms not covered are transactions and savepoints, `PRAGMA`, maintenance statements, `ATTACH` and `DETACH`, `EXPLAIN`, top-level `VALUES` and `WITH`, clauses of `INSERT`, `UPDATE` and `DELETE`, `ALTER TABLE` actions, and virtual tables.

This roadmap brings the SQLite dialect to 100% of the report, as [ADR 0053](../adr/0053-full-grammar-and-statement-outcomes.md) defines it: every form SQLite accepts and runs parses to a typed node that formats canonically, and every parsed statement gets its class and its effect. It lands the shared outcomes ADR 0053 adds to core (`NotModelledYet`, `OpaqueStatement`, `UnmatchedTransaction`) and the rejection probes of the coverage harness, which the PostgreSQL roadmaps reuse.

Decided with the user (2026-12-10):

- **Virtual tables are parsed, not modelled.** Replay refuses them with `NotModelledYet`. Modelling them (shadow tables, recreation on change, the columns codegen sees) needs its own ADR and roadmap.
- **`generate` is unchanged.** `ALTER TABLE … DROP COLUMN` and SQLite 3.53's constraint actions are parsed and replayed; generated migrations keep rebuilding tables.

## Architectural invariants

1. **The engine is the reference.** A form is in scope when SQLite accepts and runs it. The syntax coverage catalog lists the forms; a probe added to it runs on `node:sqlite` first (`pnpm coverage:syntax`).
2. **Typed and canonical.** Every form parses to a typed AST node whose codec encodes it back canonically. No generic fallback reads an unknown statement as tokens. Virtual table module arguments are the one token sequence, because SQLite's own grammar passes them to the module unread.
3. **Never ignored.** Every parsed statement has its ADR 0053 class and effect. A statement the model does not handle fails replay with `NotModelledYet` at that statement; an opaque one with `OpaqueStatement`.
4. **One language.** No statement is refused because of the file it is in (ADR 0036 Decision 2.1).
5. **Generated migrations unchanged.** Generator output stays byte-identical; the demo's checks show it.
6. **The report is current.** A change to what parses regenerates `docs/syntax-coverage/sqlite.md` in the same task; the coverage test fails otherwise.
7. **Parser speed has a budget,** set at SQG-01 from `pnpm bench:dialects` and checked at SQG-09.
8. **No backward compatibility.** A changed message or AST shape replaces the old one.
9. **Shared grammar, no gating.** D1 and libSQL inherit the new forms. Their tests stay green; no per-engine version gate is added.

## Milestones

| ID     | Owner         | Depends on | Deliverable                                       | Relative effort | Status  |
| ------ | ------------- | ---------- | ------------------------------------------------- | --------------- | ------- |
| SQG-01 | Docs          | —          | ADR 0053 accepted, speed budget                   | Low             | ✅ Done |
| SQG-02 | Core / CLI    | SQG-01     | Statement outcomes                                | Medium          | ✅ Done |
| SQG-03 | SQLite        | SQG-02     | Transactions and savepoints                       | Medium          | ✅ Done |
| SQG-04 | SQLite        | SQG-02     | `PRAGMA`                                          | Medium          | ✅ Done |
| SQG-05 | SQLite        | SQG-02     | Maintenance, `ATTACH`, `DETACH`, `EXPLAIN`        | Low–medium      | ✅ Done |
| SQG-06 | SQLite        | SQG-02     | Queries and data statements                       | Medium–high     | ✅ Done |
| SQG-07 | SQLite        | SQG-02     | `ALTER TABLE` actions                             | Medium          | ✅ Done |
| SQG-08 | SQLite        | SQG-02     | Virtual tables parsed                             | Low–medium      | ✅ Done |
| SQG-09 | Harness / all | SQG-03..08 | Rejection probes, 100%, documentation and release | Medium          | ✅ Done |

```mermaid
flowchart TD
    S1[SQG-01 ADR 0053] --> S2[SQG-02 Outcomes]
    S2 --> S3[SQG-03 Transactions]
    S2 --> S4[SQG-04 PRAGMA]
    S2 --> S5[SQG-05 Maintenance, ATTACH, EXPLAIN]
    S2 --> S6[SQG-06 Queries and data]
    S2 --> S7[SQG-07 ALTER TABLE]
    S2 --> S8[SQG-08 Virtual tables]
    S3 & S4 & S5 & S6 & S7 & S8 --> S9[SQG-09 Rejection probes, 100%, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class S1,S2,S3,S4,S5,S6,S7,S8,S9 done
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### SQG-01 — ADR 0053 accepted, speed budget

- [x] Check ADR 0053 against the code: the statement classes and replay of both target dialects, `DiffDiagnostic` and its location fields, `verify`'s handling of unparsed migrations, the SQLite driver's authorizer (`libs/sqlite-driver/src/script.ts`) and the PostgreSQL driver's allowlist. Cite the paths it relies on.
- [x] Confirm ADR number 0053 is free on `origin/main` and every `roadmap/*` branch; renumber here if not.
- [x] If a finding contradicts a decision, return rescope.
- [x] Mark ADR 0053 **Accepted** with the date, linking this roadmap.
- [x] Record `pnpm bench:dialects` for SQLite and set the speed budget this roadmap must stay within, in `libs/sqlite/DEVELOPMENT.md`.

**Acceptance:** ADR 0053 is Accepted and cites existing paths; the baseline and budget are recorded.
**Depends on:** —
**Design:** ADR 0053, this roadmap's invariants.
**Status:** done 2026-12-10; ADR 0053 [lists the code it relies on](../adr/0053-full-grammar-and-statement-outcomes.md#code-this-relies-on) and the budget is in [`libs/sqlite/DEVELOPMENT.md`](../../libs/sqlite/DEVELOPMENT.md#parser-speed-budget-sqlite-grammar-roadmap-adr-0053-decision-73).

### SQG-02 — Statement outcomes

- [x] Core: the diagnostic codes `NotModelledYet`, `OpaqueStatement` and `UnmatchedTransaction`, located at their statement (ADR 0036 Decision 3.3), with messages ending as ADR 0053 Decisions 3 and 6 state.
- [x] `verify`: a `NotModelledYet` statement is a warning that stops the structural check at its migration, as an unparsed statement is ([ADR 0053 Decision 3.4](../adr/0053-full-grammar-and-statement-outcomes.md#decision-3--parsed-not-modelled-yet)).
- [x] CLI and language services: `check` reports the new codes with file and statement; the editor shows them at the statement in Problems, and still formats, outlines and completes the statement.
- [x] SQLite: the existing parse-then-refuse case (`CREATE TABLE … AS SELECT`) uses the outcome that fits it.
  - It is `NotModelledYet`, shown at its statement in the editor.

**Acceptance:** `pnpm verify` passes. Tests cover each code in `check`, `verify` and the language service, with a fixture statement per code.

**Depends on:** SQG-01

**Design:** [ADR 0053 Decisions 3, 4.2 and 6](../adr/0053-full-grammar-and-statement-outcomes.md).

**Status:** done 2026-12-10; `verify` and `check` behaviour is recorded in [`libs/cli/DEVELOPMENT.md`](../../libs/cli/DEVELOPMENT.md#static-replay-in-verify); the PostgreSQL language service shows the codes too; language-service tests of `OpaqueStatement` and `UnmatchedTransaction` land with their first producer (SQG-04, SQG-03).

### SQG-03 — Transactions and savepoints

- [x] Parse `BEGIN [DEFERRED | IMMEDIATE | EXCLUSIVE] [TRANSACTION]`, `COMMIT | END [TRANSACTION]`, `ROLLBACK [TRANSACTION]`, `ROLLBACK [TRANSACTION] TO [SAVEPOINT] name`, `SAVEPOINT name`, `RELEASE [SAVEPOINT] name`, keeping the optional words for formatting.
- [x] Replay: `ROLLBACK` restores the structure at the matching `BEGIN`, `ROLLBACK TO` at the matching savepoint; `RELEASE` drops it; an unmatched rollback or release is `UnmatchedTransaction` ([ADR 0053 Decision 4.2](../adr/0053-full-grammar-and-statement-outcomes.md#decision-4--session-and-transaction-statements)). The existing rules for data statements outside a transaction and `PRAGMA foreign_keys` inside one hold for every `BEGIN` form.
  - Done ([rules](../../libs/sqlite/DEVELOPMENT.md#static-replay-transactions-and-savepoints-adr-0053-decision-4)).
- [x] Driver: `SAVEPOINT`, `RELEASE` and `ROLLBACK TO` run inside a migration body; `BEGIN`, `COMMIT` and `ROLLBACK` keep the authorizer's current rules. A native test runs a migration with a savepoint rolled back to.

**Status:** done 2026-12-10; savepoints run in the body, and the driver's rules are in [`libs/sqlite-driver/DEVELOPMENT.md`](../../libs/sqlite-driver/DEVELOPMENT.md#profile-seam).

**Acceptance:** the coverage report shows every Transactions form covered. Replay tests show structure created after a savepoint gone after `ROLLBACK TO`, and each `UnmatchedTransaction` case. A language-service test shows `UnmatchedTransaction` at its statement in Problems.

**Depends on:** SQG-02

**Design:** ADR 0053 Decision 4.

### SQG-04 — `PRAGMA`

- [x] Parse `PRAGMA [schema.]name`, `= value` and `(value)`, with a signed number, a name or keyword, or a string as the value, for every pragma name: the grammar does not enumerate names.
- [x] Classify each documented pragma in `libs/sqlite/DEVELOPMENT.md`: no structural effect (the default, including pragmas that only return rows), `foreign_keys` (current rules), `legacy_alter_table = ON` (`NotModelledYet`: it changes what a later `RENAME` does), `writable_schema` (`OpaqueStatement`). An unknown pragma name has no effect, as in SQLite.
- [x] The driver's authorizer keeps refusing pragmas in migrations except those it allows today.

**Acceptance:** the coverage report shows the `PRAGMA statement` and `Pragmas` sections covered. Replay tests cover each class. A language-service test shows `OpaqueStatement` (`PRAGMA writable_schema`) at its statement in Problems.

**Depends on:** SQG-02

**Design:** ADR 0053 Decisions 2, 4.3 and 6.

**Status:** done 2026-12-10; the classes are in [`libs/sqlite/DEVELOPMENT.md`](../../libs/sqlite/DEVELOPMENT.md#pragma-adr-0053-decisions-2-43-6).

### SQG-05 — Maintenance, `ATTACH`, `DETACH`, `EXPLAIN`

- [x] Parse `ANALYZE [schema | [schema.]table-or-index]`, `REINDEX [collation | [schema.]table-or-index]` (and `REINDEX EXPRESSIONS`), `VACUUM [schema] [INTO file]`: operational, names checked at the statement, no structural effect.
- [x] Parse `ATTACH [DATABASE] expr AS name` and `DETACH [DATABASE] name`: environment, `NotModelledYet`.
- [x] Parse `EXPLAIN [QUERY PLAN] statement`: operational; the inner statement is checked as written and has no effect.
- [x] The driver refuses `VACUUM` in a migration before it runs, naming the statement ([ADR 0053 Decision 5.2](../adr/0053-full-grammar-and-statement-outcomes.md#decision-5--operational-statements)).

**Acceptance:** the coverage report shows `Databases and maintenance`, `EXPLAIN` and `EXPLAIN QUERY PLAN` covered. Tests cover the name checks and the driver refusal.
**Depends on:** SQG-02
**Design:** ADR 0053 Decisions 2 and 5.
**Status:** done 2026-12-10 ([parsing and replay](../../libs/sqlite/DEVELOPMENT.md#operational-and-environment-statements-adr-0053-decisions-2-3-5), [driver refusal](../../libs/sqlite-driver/DEVELOPMENT.md#profile-seam)).

### SQG-06 — Queries and data statements

- [x] Top-level `VALUES …` and `WITH … SELECT`.
- [x] `INSERT`: `AS alias`, `REPLACE INTO`, `WITH` before it, upsert `SET (columns) = row value`, `RETURNING` (also after an upsert), and an upsert inside a trigger body.
- [x] `UPDATE`: `OR` verbs, alias, `INDEXED BY` / `NOT INDEXED`, `SET (columns) = row value`, `RETURNING`, `WITH` before it. `DELETE`: alias, `INDEXED BY` / `NOT INDEXED`, `RETURNING`, `WITH` before it.
- [x] Each form keeps the data class and name resolution ([ADR 0046 Decision 1](../adr/0046-data-statements-in-migrations.md#decision-1--parser-coverage)): reads, writes and overwrites reported through `onDataStatement` (`REPLACE` overwrites every column, as `INSERT OR REPLACE`). Data-flow lowering ([ADR 0048](../adr/0048-data-flow-model.md)) covers each form or reports it unmodelled, which asks; a fit check never passes because a form is unknown.

**Acceptance:** the coverage report shows `Query statements` (except `EXPLAIN`, SQG-05), `INSERT and REPLACE`, `UPDATE and DELETE` and the trigger body forms covered. The data-migration corpus tests pass unchanged, and new cases cover `RETURNING`, `REPLACE`, row-value `SET` and `WITH` before a write.
**Depends on:** SQG-02
**Design:** ADR 0046, ADR 0048, ADR 0053 Decision 2.
**Status:** done 2026-12-10 ([record](../../libs/sqlite/DEVELOPMENT.md#data-flow-lowering-adr-0048)).

### SQG-07 — `ALTER TABLE` actions

- [x] `ALTER TABLE … DROP [COLUMN] name`, with SQLite's refusals (primary key, `UNIQUE`, indexed, in a foreign key, partial index, view, trigger, check or generated column that uses it, last column) as preconditions.
      Done 2026-12-10; only what SQLite refuses is refused, plus rowid aliases ([record](../../libs/sqlite/DEVELOPMENT.md#static-replay-drop-column-adr-0036-decision-3)).
- [x] SQLite 3.53: `ADD [CONSTRAINT name] CHECK (…) [conflict clause]`, `DROP CONSTRAINT name`, `ALTER [COLUMN] name SET NOT NULL [conflict clause]` and `DROP NOT NULL`, modelled with their preconditions. Existing rows are not checked, as for other replayed changes.
- [x] `generate` keeps rebuilding tables; its output is unchanged.

**Acceptance:** the coverage report shows `ALTER TABLE` covered. Replay tests cover each action and each refusal, checked against `node:sqlite` with a native test per refusal.

**Depends on:** SQG-02

**Design:** ADR 0036 Decision 3 (preconditions), ADR 0053 Decision 2.

**Status:** done 2026-12-10 ([record](../../libs/sqlite/DEVELOPMENT.md#constraint-actions-sqlite-353)).

### SQG-08 — Virtual tables parsed

- [x] Parse `CREATE VIRTUAL TABLE [IF NOT EXISTS] [schema.]name USING module [(arguments)]`, module arguments as SQLite's token sequences (balanced parentheses, strings, `key = value`, prefix operators), encoded back canonically.
- [x] Replay refuses them with `NotModelledYet`; `DROP TABLE` of a virtual table name is then undeclared, as today.
- [x] The editor formats them and lists them in the outline.

**Acceptance:** the coverage report shows `Virtual tables` covered.
**Depends on:** SQG-02
**Design:** this roadmap's scope decision, ADR 0053 Decision 3.
**Status:** done 2026-12-10 ([record](../../libs/sqlite/DEVELOPMENT.md#virtual-tables-adr-0053-decision-3)).

### SQG-09 — Rejection probes, 100%, documentation and release

- [x] Harness: catalog items accept rejection probes, statements the engine refuses that the dialect must refuse; the native checks prove the engine refuses them; the reports list any rejection probe the dialect accepts ([ADR 0053 Decision 1.4](../adr/0053-full-grammar-and-statement-outcomes.md#decision-1--what-full-coverage-means)).
- [x] SQLite rejection probes where a rule is easy to get too loose: reserved words as bare names, clause order, option combinations, the forms SQLite's parser refuses that its diagrams suggest.
- [x] The SQLite report shows 100%, and no rejection probe accepted.
- [x] `pnpm bench:dialects` is within the SQG-01 budget.
- [x] `libs/sqlite/README.md` "What you can write" covers every class and its effect; `libs/sqlite/DEVELOPMENT.md` checklists match; the root README is current. Changesets for each changed package.

**Acceptance:** `pnpm verify` passes; the SQLite report reads 100%.

**Depends on:** SQG-03, SQG-04, SQG-05, SQG-06, SQG-07, SQG-08

**Design:** ADR 0053.

**Status:** done 2026-12-10. Speed within budget: parse 1.01, `analyzeSchema` 1.08, demo parse 1.00, against a 1.25 limit ([record](../../libs/sqlite/DEVELOPMENT.md#parser-speed-budget-sqlite-grammar-roadmap-adr-0053-decision-73)). The 100% is of the catalog; SQLite also takes a few [forms outside it](../../libs/sqlite/DEVELOPMENT.md#other-statement-families-still-to-implement).

## Later, out of scope

- Modelling virtual tables (an ADR and roadmap of their own).
- `generate` writing `DROP COLUMN` or the 3.53 constraint actions instead of rebuilds, and per-engine version gates for D1 and libSQL.
- PostgreSQL, which follows in its own roadmaps (ADR 0053 Decision 7.2).
- Parse-only forms of experimental dialects.
