# Data migrations roadmap

## Goal and scope

UncutSQL migrates structure. The only data it moves itself is the row copy of a SQLite table rebuild and the conversions of [ADR 0042](../adr/0042-type-change-guards.md). Users need data transforms tied to a schema change (split or join columns, fill a new `NOT NULL` column from existing data, remap a removed enum value, custom conversions) and free-standing data changes (seeds, backfills, cleanups). Today none of them can be written into a migration: the lock pins every byte of a migration after `generate`, `generate` writes nothing without a structural change, and the PostgreSQL driver refuses DML.

This roadmap delivers the **draft, edit, finalize** model:

- **Drafts and finalize ([ADR 0045](../adr/0045-migration-drafts-and-finalize.md)):** `generate` writes `draft.up.sql` / `draft.down.sql` when authored SQL is needed (or on `--draft`), the author edits them, and `finalize` checks the result and turns it into `NNNNNN.up.sql` / `NNNNNN.down.sql` plus the lock. `apply` and `verify` refuse to run past a draft unless `--ignore-draft`.
- **Data statements ([ADR 0046](../adr/0046-data-statements-in-migrations.md)):** parser and driver coverage of the DML authors write, statement-keyed questions for data the author's statements destroy, down analysis, and data in `compact` and `adopt`.
- **The "migrate" answer ([ADR 0047](../adr/0047-migrate-answer-and-expand-fill-contract.md)):** a third answer next to accept loss and guard, producing an expand / fill / contract draft where the old column is the stash.
- **The data flow model ([ADR 0048](../adr/0048-data-flow-model.md)):** what data statements do to values and rows, derived from the SQL and stored nowhere, which replaces the interim checks.
- **Fit guards and cost preview ([ADR 0049](../adr/0049-fit-guards-and-cost-preview.md)):** every authored write fits its column, proven or guarded, with guards written into the files at finalize.
- **Rebase of data migrations ([ADR 0050](../adr/0050-rebase-of-data-migrations.md)):** authored flows are carried, plumbing is regenerated, and changed outcomes are asked about.

It is delivered in three phases, each ending with a release: **A** drafts and data-only migrations, **B** the "migrate" answer, **C** the data flow model, fit guards and rebase. Phase A and B releases ship with documented limitations that phase C removes.

It covers SQLite (with D1 and libSQL through the shared SQLite paths) and PostgreSQL. The experimental dialects get drafts for structural edits and refuse authored data statements.

Terms:

- **Draft:** the pair `draft.up.sql` + `draft.down.sql` in the migrations directory, plus its finalize answers in `draft.decisions.json`.
- **Data statement:** an `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE` or query ([ADR 0036](../adr/0036-script-semantics.md#decision-1--statement-classes)).
- **Plumbing / authored:** a data flow the schema change and its answers explain (identity copy, rename, the conversion the diff calls for, a guard), or one they do not (fills, filters, remappings).
- **Fit:** a written value is a valid value of its column, produced without engine garbage. **Lossless:** the old value can be recovered from the new one.

## Architectural invariants

1. **SQL is the source of truth.** Migrations are understood by replaying their SQL. The only comment lines that carry information are the chain header, the decisions lines (up and down) and the unavailable-down record. No markers, no side files describing a migration.
2. **One SQL language.** Data statements are ordinary statements of the data class, parsed by the dialect and name-checked. A finalized migration holds no statement its dialect does not parse.
3. **No guessing.** Removals, renames and destructive writes are answered by the user or proven by the tool. Rebase proposes no answers.
4. **Fit, not intent.** No migration relies on the engine's silent coercion; every write is proven to fit, guarded, or asked about. A `-- WARNING:` comment is not protection. UncutSQL never judges what values mean.
5. **Finalize is the only gate.** `generate`'s direct path and `finalize` share one validation and guard derivation. No other command ships a draft, and `apply` / `verify` never skip one silently.
6. **Executed is hashed.** Everything finalize writes (answers, guards) is written before hashing. Nothing is derived at apply.
7. **Sound over precise.** Anything not modeled is `Opaque` and treated as touching everything: more questions, never fewer checks.
8. **Core never interprets SQL text** ([dialects invariants](dialects.md#architectural-invariants)). Dialects produce read/write sets, statement keys and data flows; core checks them.
9. **Dialect priorities.** SQLite and PostgreSQL are the targets. The experimental drivers are adapted only so their tests keep passing.
10. **No backward compatibility.** New formats and behaviors replace the old ones outright (no detection, conversion or upgrade notes).
11. **Traps are tests.** Each trap listed in the ADRs is a regression test in the milestone that makes it reachable.
12. **Limitations are stated where the feature is documented.** Every release before phase C says that authored writes are not fit-checked and that rebase stops on shared tables.

## Milestones

| ID     | Owner                      | Depends on             | Deliverable                                       | Relative effort | Status         |
| ------ | -------------------------- | ---------------------- | ------------------------------------------------- | --------------- | -------------- |
| DMG-01 | Docs                       | —                      | ADRs 0045–0050 accepted                           | Low             | ✅ Done        |
| DMG-02 | Core / CLI                 | DMG-01                 | Drafts, `finalize`, `discard`, `--ignore-draft`   | Medium–high     | ✅ Done        |
| DMG-03 | SQLite / PostgreSQL        | DMG-01                 | Data statement parsing, resolution and allowlists | High            | ✅ Done        |
| DMG-04 | CLI                        | DMG-02, DMG-03         | Disjoint-tables path for rebase and stale drafts  | Medium          | ✅ Done        |
| DMG-05 | Core / CLI / dialects      | DMG-02, DMG-03         | Statement keys and author-loss questions          | High            | ✅ Done        |
| DMG-06 | CLI / VS Code              | DMG-02                 | Down analysis                                     | Medium          | ✅ Done        |
| DMG-07 | Drivers / CLI              | DMG-03                 | Data in `compact` and `adopt`                     | Medium          | ✅ Done        |
| DMG-08 | All                        | DMG-04 … DMG-07        | Phase A documentation and release                 | Low             | ✅ Done        |
| DMG-09 | Core / CLI                 | DMG-05                 | "Migrate" answer and structural loss check        | Medium          | ✅ Done        |
| DMG-10 | PostgreSQL                 | DMG-09                 | PostgreSQL expand, fill, contract                 | High            | ✅ Done        |
| DMG-11 | SQLite                     | DMG-09                 | SQLite expand, fill, contract                     | Medium–high     | ✅ Done        |
| DMG-12 | All                        | DMG-08, DMG-10, DMG-11 | Phase B documentation and release                 | Low             | ✅ Done        |
| DMG-13 | Core / SQLite / PostgreSQL | DMG-05                 | Data flow vocabulary and classification           | High            | ✅ Done        |
| DMG-14 | Core                       | DMG-13, DMG-09         | Composition, correspondence and migrate-carried   | High            | ✅ Done        |
| DMG-15 | Core / SQLite / PostgreSQL | DMG-14                 | Same-row fills and the overwrite check            | Medium–high     | ✅ Done        |
| DMG-16 | Core / SQLite / PostgreSQL | DMG-14                 | Value domains and fit guards                      | High            | ✅ Done        |
| DMG-17 | Core / CLI                 | DMG-14                 | Cost preview                                      | Medium          | ✅ Done        |
| DMG-18 | Core / SQLite / PostgreSQL | DMG-13                 | Trigger and foreign-key side writes               | Medium          | ✅ Done        |
| DMG-19 | CLI / Core                 | DMG-15, DMG-16, DMG-18 | Rebase of data migrations                         | High            | ✅ Done        |
| DMG-20 | All                        | DMG-12, DMG-17, DMG-19 | Phase C documentation and release                 | Low             | 🟡 In progress |

```mermaid
flowchart TD
    M1[DMG-01 ADRs] --> M2[DMG-02 Drafts and finalize]
    M1 --> M3[DMG-03 DML parsing]
    M2 --> M4[DMG-04 Disjoint-tables path]
    M3 --> M4
    M2 --> M5[DMG-05 Author-loss questions]
    M3 --> M5
    M2 --> M6[DMG-06 Down analysis]
    M3 --> M7[DMG-07 compact and adopt]
    M4 --> M8[DMG-08 Phase A release]
    M5 --> M8
    M6 --> M8
    M7 --> M8
    M5 --> M9[DMG-09 Migrate answer]
    M9 --> M10[DMG-10 PostgreSQL expand/fill/contract]
    M9 --> M11[DMG-11 SQLite expand/fill/contract]
    M8 --> M12[DMG-12 Phase B release]
    M10 --> M12
    M11 --> M12
    M5 --> M13[DMG-13 Flow vocabulary and classification]
    M13 --> M14[DMG-14 Composition and correspondence]
    M9 --> M14
    M14 --> M15[DMG-15 Overwrite check]
    M14 --> M16[DMG-16 Fit guards]
    M14 --> M17[DMG-17 Cost preview]
    M13 --> M18[DMG-18 Side writes]
    M15 --> M19[DMG-19 Rebase]
    M16 --> M19
    M18 --> M19
    M12 --> M20[DMG-20 Phase C release]
    M17 --> M20
    M19 --> M20
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class M1,M2,M3,M4,M5,M6,M7,M8,M9,M10,M11,M12,M13,M14,M15,M16,M17,M18,M19 done
    class M20 active
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

## Phase A — Drafts and data-only migrations

### DMG-01 — ADRs 0045–0050 accepted

- [x] Review ADRs 0045 to 0050 with the maintainer, settle any point the review reopens, and mark each **Accepted** with the date.
- [x] Refresh every path and line number the ADRs cite against the branch head, since `main` moves between writing and accepting.
- [x] Confirm that no other branch allocated ADR numbers 0045–0050 (check `origin/main` and every `roadmap/*` branch); renumber here if one did.

**Acceptance:** the six ADRs are Accepted, cite existing paths, and link to each other and to this roadmap.

**Depends on:** —

**Design:** this roadmap's Goal and scope and invariants.

### DMG-02 — Drafts, `finalize`, `discard`, `--ignore-draft`

- [x] `generate --draft` writes the draft pair, an empty one (chain header, transaction envelope) when the structure did not change; `generate` refuses to overwrite an existing draft ([ADR 0045 Decisions 2, 6](../adr/0045-migration-drafts-and-finalize.md#decision-2--commands)).
- [x] `finalize`: well-formed and current, single metadata lines, validation of the draft's schema decisions line, strict replay of up from the parent and of down back to the parent, refusal of statements that cannot run in the transaction, assignment of `tip + 1`, staged publication and removal of the draft ([ADR 0045 Decision 4](../adr/0045-migration-drafts-and-finalize.md#decision-4--finalize-checks-in-this-roadmaps-first-slice)).
- [x] The direct `generate` path runs the same validation function as `finalize`. `validateMigrationPair` (`libs/cli/src/finalize.ts`, [DEVELOPMENT](../../libs/cli/DEVELOPMENT.md#migration-pair-validation-and-strict-replay)) validates the rendered pair before publication; the direct path passes the schema it generated for.
- [x] `discard` removes the draft pair and `draft.decisions.json` under the writer lock.
- [x] `apply` and `verify` fail on a draft unless `--ignore-draft`; `rollback`, `rebase`, `compact` and `adopt` ignore it. Done with tests; see [DEVELOPMENT](../../libs/cli/DEVELOPMENT.md#drafts-generate---draft-finalize-discard).
- [x] Amend [ADR 0041](../adr/0041-up-down-migration-files.md#names-and-contents): reserved draft names are `draft.up.sql` / `draft.down.sql`; down may start with one decisions line. `parseDown`, readers and the pair checksum accept it.

**Acceptance:** `pnpm verify` passes. CLI tests, for SQLite and PostgreSQL: a hand-tuned structural draft finalized and applied; an empty draft with no data statement finalized; a stale draft refused; a draft with an unparsed statement refused (where `verify` would only warn); a draft whose up does not reach the header's schema refused; two decisions lines refused, naming both; `apply` and `verify` refusing a draft and passing with `--ignore-draft` without running it; `generate` refusing to overwrite; an interrupted finalize leaving a recoverable state.
**Depends on:** DMG-01
**Design:** [ADR 0045](../adr/0045-migration-drafts-and-finalize.md).
**Decisions:** recorded 2026-12-07 in ADR 0045 Decisions 2, 4 and 5 and ADR 0046 Decisions 1–4. Function replacement in the PostgreSQL migration replay recorded 2026-12-07 in ADR 0023 Decision 3 (DMG-02-4). Empty draft recorded 2026-12-07 in ADR 0045 Decision 2 (DMG-02-7).
**Status:** Done, including the empty draft of a data-only migration (see [DEVELOPMENT](../../libs/cli/DEVELOPMENT.md#drafts-generate---draft-finalize-discard)).

### DMG-03 — Data statement parsing, resolution and allowlists

- [x] SQLite: `DELETE`, `INSERT … VALUES` / `DEFAULT VALUES`, `UPDATE … FROM`, `INSERT … ON CONFLICT` ([ADR 0046 Decision 1](../adr/0046-data-statements-in-migrations.md#decision-1--parser-coverage)), with name checks and the language service. Parsed, resolved and applied natively on SQLite, libSQL and D1 ([DEVELOPMENT](../../libs/sqlite/DEVELOPMENT.md#static-replay-data-statements-adr-0036-s3-4)).
- [x] PostgreSQL: `UPDATE [… FROM]`, `DELETE [… USING]`, `INSERT … VALUES` / `DEFAULT VALUES`, `INSERT … ON CONFLICT`, `TRUNCATE`, with data-statement name resolution equivalent to SQLite's `resolveDataStatement`. `DO` blocks refused with the ADR's message. Parsed in DMG-03-3; names resolve in the replay and are reported at the statement in DMG-03-4 ([DEVELOPMENT](../../libs/postgresql/DEVELOPMENT.md)).
- [x] Both dialects expose per-statement read and write sets (tables and columns), "every table" when unresolved. SQLite in DMG-03-2, PostgreSQL in DMG-03-4, both through `onDataStatement`.
- [x] PostgreSQL driver allowlist accepts the parsed forms inside the transaction; a native SQLite test confirms the authorizer lets DML through (D1 and libSQL included). PostgreSQL: `UPDATE`, `DELETE FROM`, `INSERT INTO` and `TRUNCATE` (DMG-03-3, [DEVELOPMENT](../../libs/postgresql-driver/DEVELOPMENT.md#script-protocol)); SQLite half verified in `sqlite-driver/tests/executor.test.ts` (DMG-03-1).
- [x] Experimental dialects refuse authored data statements at finalize ([ADR 0046 Decision 2](../adr/0046-data-statements-in-migrations.md#decision-2--driver-allowlists-and-dialects)). Done in DMG-03-5 with tests ([DEVELOPMENT](../../libs/cli/DEVELOPMENT.md#drafts-generate---draft-finalize-discard)).
- [x] Update `docs/script-semantics.md` with the new forms. Both dialects document their forms and the reporting.

**Acceptance:** `pnpm verify` passes. Each new form parses, round-trips through its codec, reports undeclared tables and columns at the right statement, and runs through the native driver test of its dialect. Read/write sets are tested on joins, subqueries and an unresolved statement.

**Depends on:** DMG-01

**Design:** [ADR 0046](../adr/0046-data-statements-in-migrations.md), [ADR 0036](../adr/0036-script-semantics.md).

**Decisions:** recorded 2026-12-07 in ADR 0045 Decisions 2, 4 and 5 and ADR 0046 Decisions 1–4.

**Review fixes (DMG-03-6):** [x] PostgreSQL `ON CONFLICT DO UPDATE` writes include the SET columns, and the README lists the accepted data statements.

### DMG-04 — Disjoint-tables path for rebase and stale drafts

- [x] Rebase keeps a migration holding data statements byte for byte when the target touched none of its tables since the fork; otherwise it stops, naming the shared tables ([ADR 0045 Decision 7](../adr/0045-migration-drafts-and-finalize.md#decision-7--stale-drafts-and-the-disjoint-tables-path)). Done in `libs/cli/src/data-tables.ts` and `rebase.ts`; the check runs after the decisions (a skipped statement no longer counts, a retargeted one counts with its new names).
- [x] `regenerate` over a migration holding data statements is refused, naming them. The rebase tests that regenerated over an authored `INSERT` now assert the refusal. The refusal also covers migrations after one that does not parse.
- [x] `finalize` re-parents a stale draft under the same condition, then runs every check. A draft whose parent is not in the chain is refused.
- [x] SQLite and PostgreSQL replay refuse index columns the table does not have, so `finalize` stops on them and rebase lists them. Probe results are in each dialect's `DEVELOPMENT.md`.
- [x] Unresolved statements count as touching every table, on either side.

**Acceptance:** `pnpm verify` passes. Tests: disjoint tables kept and re-chained; a shared table stops rebase and finalize with its name; an unresolved statement on either side stops them; `regenerate` refused; a stale draft re-parented and finalized.

**Depends on:** DMG-02, DMG-03

**Design:** [ADR 0045](../adr/0045-migration-drafts-and-finalize.md).

**Review fixes (DMG-04-3):** [x] finalize stops on an unresolved statement on either side; rebase regeneration with migration decisions is tested again, over a failing index (replay now refuses unknown index columns, DMG-04-3-a).

### DMG-05 — Statement keys and author-loss questions

- [x] Statement key: dialect canonical print hash plus occurrence; confirm every supported statement prints canonically, fixing codecs that do not ([ADR 0046 Decision 3](../adr/0046-data-statements-in-migrations.md#decision-3--statement-identity)). Done (DMG-05-1): `dataStatementKeys` in core; every form already printed canonically, tests in both dialects, kept-apart spellings in each `DEVELOPMENT.md`.
- [x] `DELETE`, `TRUNCATE` and overwriting `UPDATE` / `ON CONFLICT DO UPDATE` ask, with the first-write exemption for columns created in the migration ([ADR 0046 Decision 4](../adr/0046-data-statements-in-migrations.md#decision-4--loss-caused-by-the-authors-statements)). Done (DMG-05-2, DMG-05-3): core derives the questions; finalize and the direct generate path run them.
- [x] `draft.decisions.json` with its `kind` and version, one answer per line sorted by key; `finalize --interactive`, `--decisions`, `--write-decisions`, `--merge-decisions`, `--rewrite-decisions` ([ADR 0045 Decision 5](../adr/0045-migration-drafts-and-finalize.md#decision-5--answering-finalizes-questions)). Answers recorded on the up and down decisions lines before hashing. Done (DMG-05-3): [CLI DEVELOPMENT.md](../../libs/cli/DEVELOPMENT.md#drafts-generate---draft-finalize-discard).
- [x] Concrete question wording naming the statement, column and row condition. Done (DMG-05-2): questions name the statement, table, column and row condition.
- [x] Assemble the data-migration corpus (seeds, backfills, cleanups, fills; both dialects), measure the questions per migration, and record the cap in ADR 0046. Measured (DMG-05-4); cap: 7 questions per migration, up and down together, decided 2026-12-07 and asserted by `libs/cli/tests/data-corpus.test.ts` ([ADR 0046 Decision 4.7](../adr/0046-data-statements-in-migrations.md#decision-4--loss-caused-by-the-authors-statements)).

**Acceptance:** `pnpm verify` passes. Tests: whitespace, comments and moving a statement keep its answer; an edit re-asks; two identical statements get distinct keys; a second write to an expand-created column asks; each decision file refuses the other kind; two branches answering different statements merge without conflict. The corpus is under its cap.
**Depends on:** DMG-02, DMG-03
**Design:** [ADR 0046](../adr/0046-data-statements-in-migrations.md).
**Decisions:** recorded 2026-12-07 in ADR 0045 Decisions 2, 4 and 5 and ADR 0046 Decisions 1–4. Question cap decided 2026-12-07 in ADR 0046 Decision 4.7 (DMG-05-5).
**Review fixes (DMG-05-6):** [x] questions name the file's statement number (`use.statement + 1`); decision entries are separated by a blank line so adjacent answers merge cleanly.

### DMG-06 — Down analysis

- [x] `check` and the editor analyze a `.down.sql` file against the schema after its up (`NNNNNN.up.sql` or `draft.up.sql`), with completion; baseline downs and unavailable records are skipped ([ADR 0046 Decision 6](../adr/0046-data-statements-in-migrations.md#decision-6--down-analysis)).
- [x] Amend [ADR 0041, Standalone down files](../adr/0041-up-down-migration-files.md#standalone-down-files).

  Maintainer notes: [`check`](../../libs/cli/DEVELOPMENT.md#down-analysis), [editor](../../apps/vscode/DEVELOPMENT.md#down-files).

**Acceptance:** `pnpm verify` and the extension-host test pass. Tests: a down that references a column added by its up has no diagnostic; a down that references an undeclared column has one; a draft down is analyzed against the draft up; a down whose up does not replay keeps the skip message with the reason.

**Depends on:** DMG-02

**Design:** [ADR 0046](../adr/0046-data-statements-in-migrations.md).

### DMG-07 — Data in `compact` and `adopt`

- [x] PostgreSQL `compact` writes the rows its replay leaves; settle the row form, literal fidelity, generated and identity columns, foreign-key order and trigger suppression with native probes, as an amendment to [ADR 0033 Decision 2](../adr/0033-postgresql-compact.md#decision-2--data).
      Done: probes (DMG-07-1) settled the [amendment](../adr/0033-postgresql-compact.md#amendment-2026-12-07-data-migrations-dmg-07) (2A, 3A, 3A, 4A, 5A); `INSERT … OVERRIDING` parsing (DMG-07-4), sequence restart at next value with exhausted/cycling refusal (DMG-07-5) and baseline rows (DMG-07-6, [DEVELOPMENT](../../libs/postgresql-driver/DEVELOPMENT.md#compact-adr-0033)).
- [x] `adopt` requires `--confirm-data` when the adopted range holds data statements, listing those migrations. Done in DMG-07-2 ([DEVELOPMENT](../../libs/cli/DEVELOPMENT.md)). Tested through the SQLite CLI only; no PostgreSQL CLI adopt test yet.

**Acceptance:** `pnpm verify` passes. Native tests: a PostgreSQL history with seed rows compacts, and a database from the baseline equals one from the full history, rows included; SQLite's existing behavior is covered for the same history; `adopt` refuses without the flag and adopts with it.

**Depends on:** DMG-03

**Design:** [ADR 0046 Decision 7](../adr/0046-data-statements-in-migrations.md#decision-7--compact-adopt-and-schema-files).

**Decisions:** ADR 0033 Decision 2 amendment accepted 2026-12-07 (DMG-07-3).

### DMG-08 — Phase A documentation and release

- [x] `libs/cli/README.md`: drafts, `finalize`, `discard`, `--ignore-draft`, the finalize decision file, data-only migrations, down editing. State the limitations: authored writes are not fit-checked yet; rebase and stale drafts stop on shared tables.
- [x] `DEVELOPMENT.md` files for the new contracts (statement keys, read/write sets).
- [x] Changesets ([releasing](../releasing.md)) for every package whose contract or behavior changed.

**Acceptance:** `pnpm verify` passes, the changesets are in the branch, and the README describes the limitations next to the feature.

**Depends on:** DMG-04, DMG-05, DMG-06, DMG-07

## Phase B — The "migrate" answer

### DMG-09 — "Migrate" answer and structural loss check

- [x] `{ "action": "migrate" }` on the drop questions (tables, columns) and the type-change questions (one answer covers loss and failure, and suppresses ADR 0042's guards for that column) in `libs/core/src/decisions.ts`, the prompt, the decision file schema and the decisions line ([ADR 0047 Decision 1](../adr/0047-migrate-answer-and-expand-fill-contract.md#decision-1--three-answers)).
- [x] At least one `migrate` makes `generate` write a draft and name what to fill. Done (DMG-09-2, DMG-09-3).
- [x] Interim structural loss check in finalize: every destructive structural statement matches an answer or its old data is read in an assignment before it is destroyed ([ADR 0047 Decision 5](../adr/0047-migrate-answer-and-expand-fill-contract.md#decision-5--interim-structural-loss-check)), in up and down.
- [x] Generated columns decided 2026-12-07 (option A2, ADR 0047 Decision 5, ADR 0048 Decision 2); implementation DMG-09-6 to DMG-09-8. Flow lowering and the check are done (DMG-09-6, DMG-09-7: [check](../../libs/core/DEVELOPMENT.md#checks-on-the-net-flow)); the question wording of DMG-09-8 is information only. Drop-column questions name the generated columns that read the column (DMG-09-8).

**Decisions:** recorded 2026-12-07 in ADR 0047 Decisions 1 and 5 (answer shape, carrying to the dialect, generate, implementation of the interim check on the data flows of DMG-13); generated columns (A2) and their vocabulary, 2026-12-07 (DMG-09-5).

**Acceptance:** `pnpm verify` passes. Tests: an empty fill is refused; a fill that only reads the column in a `WHERE` is refused; an assignment from the column passes; the prompt states the presence-check promise.

**Depends on:** DMG-05

**Design:** [ADR 0047](../adr/0047-migrate-answer-and-expand-fill-contract.md).

### DMG-10 — PostgreSQL expand, fill, contract

- [x] Draft layout by phase, with relaxed columns, the fill comment and the classification table of [ADR 0047 Decision 2](../adr/0047-migrate-answer-and-expand-fill-contract.md#decision-2--draft-layout); an impossible order is a `generate` error. Done for removals (DMG-10-2): [layout](../../libs/postgresql/DEVELOPMENT.md#expand-fill-and-contract-layout-adr-0047). Finalize's structural loss check accepts the filled drafts (DMG-09-7).
- [x] Temporary names `__uncutsql_old_<name>` on the old side for columns, tables and enum types; collision and 63-byte errors. Done for tables (DMG-10-2); column and enum type names arise only with the item below. Columns: DMG-10-5; enum types: DMG-10-7.
- [x] Retype with migrate and the enum rebuild. A retyped column (and a column re-added by the enum rebuild) is declared last in its table (decided 2026-12-07, ADR 0004, ADR 0047 Decision 3). Done (DMG-10-5, DMG-10-6, DMG-10-7). Replaced by the tail re-creation in up (see below).
- [x] Enum type rebuild; the enum value removal question with `migrate`, replacing `UnsupportedEnumValueRemoval` when answered. The question is asked for every removed label. Done (DMG-10-5, DMG-10-6, DMG-10-7).
- [x] Native probes for defaults on generated columns, primary-key changes and foreign keys to changed columns, added to the classification table as an ADR 0047 amendment. Done (DMG-10-1): [probe results](../../libs/postgresql/DEVELOPMENT.md#expand-and-contract-probes-adr-0047-decision-2).
- [x] Mirror down. Done (DMG-10-8 to DMG-10-14): [tail re-creation](../../libs/postgresql/DEVELOPMENT.md#tail-re-creation-adr-0047-decisions-3-and-6).
- [x] Up keeps a retyped or rebuilt column's declared position through the tail re-creation (decided 2026-12-07, ADR 0047 Decision 3, ADR 0004); the declare-last rule is removed. Done (DMG-10-17); a tail column that also changes type or stops being generated is [refused](../../libs/postgresql/DEVELOPMENT.md#tail-re-creation-adr-0047-decisions-3-and-6).

**Decisions:** column position of a retyped column: declared last, 2026-12-07 (DMG-10-4, ADR 0004 and ADR 0047 Decision 3), replaced 2026-12-07 by the tail re-creation in up (ADR 0047 Decision 3, DMG-10-16). Mirror down decided 2026-12-07 (ADR 0047 Decision 6, ADR 0004, ADR 0048 Decision 2) (DMG-10-8). Identity continuation in the tail re-creation (rename of the old sequence, `setval` copy form): planner, 2026-12-07 (DMG-10-13-a, ADR 0047 Decision 6 (j)).
**Acceptance:** `pnpm verify` passes. Native tests: a split with a filled `NOT NULL` column; an unfilled `NOT NULL` column rolling back at `SET NOT NULL`; a type change with an authored conversion; an enum value removal with a remapping fill; a table without a primary key; a temporary-name collision refused; an `ADD VALUE` followed by a backfill refused at finalize with the type-rebuild message.
**Depends on:** DMG-09
**Design:** [ADR 0047](../adr/0047-migrate-answer-and-expand-fill-contract.md).

### DMG-11 — SQLite expand, fill, contract

- [x] Expand with `RENAME COLUMN` and relaxed `ADD COLUMN`; contract as the single rebuild, whose copy carries filled columns and leaves temporary ones out ([ADR 0047 Decision 4](../adr/0047-migrate-answer-and-expand-fill-contract.md#decision-4--dialects)). Done (DMG-11-1-b to DMG-11-1-d-b).
- [x] Mirror down. Done (DMG-11-2, [notes](../../libs/sqlite/DEVELOPMENT.md#draft-layout-adr-0047)). Review fix DMG-11-3: a migrated non-STRICT type change mirrors back too; the migrate answer skips the ADR 0042 support check.

`RENAME COLUMN` parses in SQLite schema files and migrations alike (DMG-11-1-b-a); up file layout done (DMG-11-1-c). Native tests: bundled SQLite in libs/cli/tests/expand-fill-contract.test.ts; libSQL (refuses migrate at generate) lowers through its dialect in libs/libsql/tests/native/expand-fill-contract.test.ts.

**Decisions:** recorded 2026-12-07 in ADR 0047 Decision 4 (SQLite `RENAME COLUMN` in the migration grammar, kept renames in expand, relaxed new tables rebuilt once, generate errors). Mirror down decided 2026-12-07 (ADR 0047 Decision 6, ADR 0004, ADR 0048 Decision 2) (DMG-10-8).

**Acceptance:** `pnpm verify` passes. Native tests on bundled SQLite and libSQL: a split, a `NOT NULL` fill, an authored type conversion in STRICT and non-STRICT tables, exactly one rebuild per table.

**Depends on:** DMG-09

**Design:** [ADR 0047](../adr/0047-migrate-answer-and-expand-fill-contract.md).

### DMG-12 — Phase B documentation and release

- [x] `libs/cli/README.md`: the `migrate` answer, the expand / fill / contract draft, temporary names, column reuse as an authored plan, the presence-check limitation and the absence of fit checks on authored writes. Done (DMG-12-1).
- [x] Changesets: `core-migrate-answer`, `sqlite-expand-fill-contract` added; `cli-drafts-finalize`, `postgresql-expand-fill-contract`, `experimental-data-statements` extended. Done (DMG-12-1).
- [x] README examples: qualified subject names in the migrate output and fill comments. Done (DMG-12-2).

**Acceptance:** `pnpm verify` passes and the changesets are in the branch.

**Depends on:** DMG-08, DMG-10, DMG-11

## Phase C — Data flow model, fit and rebase

### DMG-13 — Data flow vocabulary and classification

- [x] Core vocabulary ([ADR 0048 Decision 2](../adr/0048-data-flow-model.md#decision-2--vocabulary)) and the optional `Dialect.toDataFlow`.
- [x] SQLite and PostgreSQL lowering of the shapes `generate` writes: rebuild copies, drop and type-change guards, `USING`.
      Generated SQLite rowid copies and PostgreSQL `LOCK TABLE` classify as plumbing.
- [x] Minimal per-statement correspondence (identity, rename, the diff's conversion), classification, superficial normalization, and the same-relation overlap rule.
      Core only ([notes](../../libs/core/DEVELOPMENT.md#data-flow-model)).
- [x] Findings through `DiffDiagnostic`.
      `generate` fails on an authored flow in its migration ([notes](../../libs/cli/DEVELOPMENT.md)).
- [x] PostgreSQL cast-kind mutation tests (the other mutations of ADR 0048 Decision 9 are tested on both dialects).

**Decisions:** recorded 2026-12-07 in ADR 0048 Decisions 2, 3, 6 and 9 (types, hook shape, first classification, generated migrations), and the generated SQLite forms (amendment to Decisions 2 and 3, 2026-12-07); the generated PostgreSQL lock, SQLite row identity and the down of a generated pair (amendment to Decisions 3 and 9, 2026-12-07); the source of the SQLite rowid pair (amendment to Decision 3, 2026-12-07); the expected conversion kind (amendment to Decisions 6 and 9, 2026-12-07).

**Acceptance:** `pnpm verify` passes. Every migration the generator writes in the test suites classifies as plumbing only. Property tests: a superficial mutation of plumbing keeps its classification; a semantic one (a filter, swapped columns, `CAST(x AS INTEGER)` versus `x` under affinity) makes it authored.

**Depends on:** DMG-05

**Design:** [ADR 0048](../adr/0048-data-flow-model.md).

### DMG-14 — Composition, correspondence and migrate-carried

- [x] Net flow by composition ([ADR 0048 Decision 4](../adr/0048-data-flow-model.md#decision-4--composition)), the full correspondence (Decision 5), and down over the post-up schema (Decision 8). Done (DMG-14-2 to DMG-14-4): [net flow](../../libs/core/DEVELOPMENT.md#net-flow).
- [x] Correspondence, migrate-carried and row-loss checks replace the interim structural loss check of ADR 0047 Decision 5. Done (DMG-14-3, DMG-14-4): [checks](../../libs/core/DEVELOPMENT.md#checks-on-the-net-flow).
- [x] `adopt --confirm-data` lists only migrations with authored flows.

**Status:** done 2026-12-07 (DMG-14-2 to DMG-14-5).

**Decisions:** net flow, full correspondence, checks on the net flow, down answers and adopt counting recorded 2026-12-07 in ADR 0048 Decisions 4, 5 and 7, ADR 0046 Decision 7 and ADR 0047 Decision 5 (DMG-14-1).

**Acceptance:** `pnpm verify` passes. Tests: column reuse and expand / fill / contract with equivalent expressions give the same net flow; a fill that writes a removed column into nothing that survives is refused; an authored filter on a copy asks the row-loss question.

**Depends on:** DMG-13, DMG-09

**Design:** [ADR 0048](../adr/0048-data-flow-model.md).

### DMG-15 — Same-row fills and the overwrite check

- [x] Same-row fills and `UPDATE … FROM` (`filtered`, `may multiply` when the source may match twice) in both dialects.
- [x] Overwrite check on content, with syntactic recognition of `WHERE col IS NULL` and `col = <default literal>`, replacing ADR 0046's first-write approximation.
- [x] Re-measure the corpus question count against the cap.

**Status:** done: core and CLI check content, and SQLite and [PostgreSQL](../../libs/postgresql/DEVELOPMENT.md#data-flow-lowering-adr-0048) lower conditions, values, defaults and keyed `UPDATE … FROM` rows. Counts are in [ADR 0046 Decision 4.7](../adr/0046-data-statements-in-migrations.md). Review fix (DMG-15-6): a default guards a fill only before any earlier write to the column or insert into its table ([ADR 0048 Decision 7](../adr/0048-data-flow-model.md#decision-7--the-checks-it-enables)). Compared with DMG-05 ([ADR 0046 Decision 4.7](../adr/0046-data-statements-in-migrations.md)), questions of the kinds DMG-05 counted went from 26 to 23 (SQLite) and 27 to 24 (PostgreSQL); totals are above DMG-05 because of the row-loss, rebuild-copy, conflict-clause and update-multiplicity questions. Acceptance reworded by the maintainer, 2026-12-08.
**Decisions:** same-row fills, `UPDATE … FROM` rows, defaults and the overwrite check, planner, 2026-12-08 (ADR 0048 Decision 7); overwrite and correspondence independent, planner, 2026-12-08 (ADR 0048 Decision 7 item 7).
**Acceptance:** `pnpm verify` passes. Tests: a `WHERE col IS NULL` fill asks nothing; a second write destroying the fill asks; an `UPDATE … FROM` with a possibly duplicating source asks. The corpus is under its cap and below the DMG-05 measurement on the questions it counted.
**Depends on:** DMG-14
**Design:** [ADR 0048 Decision 7](../adr/0048-data-flow-model.md#decision-7--the-checks-it-enables).

### DMG-16 — Value domains and fit guards

- [x] Extend `SemanticValueDomain` with text length bounds and three-state NULL; "fits into" in core; dialect implicit conversions and cast failure behavior.
      Done in core ([notes](../../libs/core/DEVELOPMENT.md#value-domains-and-fit-verdicts)), PostgreSQL ([notes](../../libs/postgresql/DEVELOPMENT.md#data-flow-lowering-adr-0048)) and SQLite ([notes](../../libs/sqlite/DEVELOPMENT.md#values-and-domains)); PostgreSQL sets the 2026-12-08 labels and fractional digits (DMG-16-13).
- [x] Fit verdicts on authored writes through the dialect's `fitGuard` hook: never-fits and altered literals refused, `NoGuardPossible` refused at generation (a silent coercion), nothing added where the engine fails loudly (`NoGuardNeeded`); ADR 0042's generated guards unchanged; a `Guard` answer refused at generation while writing fit guards is deferred ([ADR 0049 Decision 4](../adr/0049-fit-guards-and-cost-preview.md#decision-4--guards-are-written-into-the-files-at-finalize)).
      CLI acceptance for the refusals and general implications is done (DMG-16-16); placement decided 2026-12-08 (maintainer, option (b)); the core hook and verdicts are done (DMG-16-18, [notes](../../libs/core/DEVELOPMENT.md#value-domains-and-fit-verdicts)); the SQLite hook is done and answers no `Guard` (DMG-16-19, [table](../../libs/sqlite/DEVELOPMENT.md#fit-guard-answers-adr-0049-decision-2)); the PostgreSQL hook is done and answers no `Guard` either (DMG-16-20, [table](../../libs/postgresql/DEVELOPMENT.md#fit-guard-answers-adr-0049-decision-2)), writing fit guards is deferred (maintainer, 2026-12-08) and the CLI refuses a `Guard` answer (DMG-16-22-a).
      2026-12-08: planner decision recorded in ADR 0048 Decision 7 (3): a top-level SQLite cast to INTEGER/NUMERIC affinity assigned into a non-STRICT column of that family is not wrapped in an implicit Convert (DMG-16-21-b). Done in SQLite and PostgreSQL, with the explicit casts over unmodeled operands and in `UPDATE … FROM`.
      2026-12-08: planner decision recorded in ADR 0048 Decision 7 (4): top-level casts in an `INSERT … SELECT` not from one relation, `excluded.c` and matching casts in `ON CONFLICT … DO UPDATE`, and PostgreSQL identity/`nextval` defaults as an implicit Convert of the identity call (DMG-16-21-c). Done in SQLite and PostgreSQL (DMG-16-21-e); the CLI passes the hook, so NoGuardPossible refuses everywhere (DMG-16-21).
- [x] Abort form for guards folded into a generated copy, settled by native probe.
      Settled 2026-12-08 (maintainer): never fold; every guard is a separate scan ([ADR 0049 Decision 5](../adr/0049-fit-guards-and-cost-preview.md#decision-5--guard-cost-and-folding)). Probe facts recorded (DMG-16-1).
- [x] General implications for the overwrite check; settle D5 (collations) as an ADR 0048 amendment.
      Implications done in core (DMG-16-4, [notes](../../libs/core/DEVELOPMENT.md#checks-on-the-net-flow)) and D5 settled; PostgreSQL collation probes done ([results](../../libs/postgresql/DEVELOPMENT.md#collations-adr-0048-d5)); SQLite ones done ([results](../../libs/sqlite/DEVELOPMENT.md#collations-adr-0048-d5)).
- [x] Differential tests on both engines (ADR 0049 Decision 6): every `MayNotFit` reason a dialect's domains can produce gets the engine-matching `NoGuardNeeded` / `NoGuardPossible`.
      PostgreSQL fit verdicts, including precision, time zone, `jsonb` and `uuid`, are checked against the engine under two session settings (DMG-16-9, DMG-16-14, [notes](../../libs/postgresql/DEVELOPMENT.md#fit-differential-tests-adr-0048-decision-9)); the SQLite half is done on `node:sqlite` and libSQL (DMG-16-15, [notes](../../libs/sqlite/DEVELOPMENT.md#fit-differential-tests-adr-0048-decision-9)); each fit guard answer is checked natively (DMG-16-19: `libs/sqlite/tests/conformance/fit-guard.ts` on `node:sqlite` and libSQL; DMG-16-20: `libs/postgresql/tests/fit-guard.test.ts`). The PostgreSQL text rows were corrected (known date/timestamp/interval/bytea into text are `Fits`; `needed*` reached through value lists), planner, 2026-12-08.
- [x] SQLite value domains: one domain per affinity, non-numeric text labelled, literal round trip (decided 2026-12-08).
      Done (DMG-16-12, [notes](../../libs/sqlite/DEVELOPMENT.md#values-and-domains)).

**Decisions:** value domains, fit outcomes, value lowering, general implications and D5, planner, 2026-12-08 (ADR 0048 Decision 7 and Open questions, ADR 0049 Decision 2). PostgreSQL function signatures (`length`, `upper`/`lower`) and cast/VALUES details, planner, 2026-12-08 (ADR 0048 Decision 7 items 4 and 5). Value domains (labels, affinity domains, PostgreSQL distinctions), case 1 NOT NULL verdict, guard hook and no-guard-possible refusal, never fold: maintainer, 2026-12-08 (ADR 0048 Decisions 3 and 7, ADR 0049 Decisions 2–7); encodings: planner, 2026-12-08. Fit guard placement versus silent coercion, option (b), maintainer, 2026-12-08 (ADR 0049 Decisions 2 and 3); hook shape, rows, unknown values, refusal, placement and re-derivation, planner, 2026-12-08 (ADR 0049 Decision 2 encodings). Explicit casts over unmodeled operands and top-level casts in `UPDATE … FROM`, planner, 2026-12-08 (ADR 0048 Decision 7). Explicit forms in `INSERT … SELECT` not from one relation and in `ON CONFLICT … DO UPDATE`, PostgreSQL identity and `nextval` defaults, planner, 2026-12-08 (ADR 0048 Decision 7 (4)). Writing fit guards deferred and a `Guard` answer refused, maintainer, 2026-12-08 (ADR 0049 Decision 4); refusal code and message, planner, 2026-12-08.

**Acceptance:** `pnpm verify` passes. Native tests on both engines: each MayNotFit reason a dialect's domains can produce gets the hook answer that matches the engine (nothing where the engine fails loudly, a refusal at generation where it coerces without a trace). A TEXT → NUMERIC copy in non-STRICT SQLite and a PostgreSQL `varchar(50)` fill from a `varchar(255)` column are refused at generation, naming the statement and the coercion, and accepted once written with an explicit `CAST`. `'12abc'` written to a non-STRICT `INTEGER` column is kept as text, asks nothing and adds no guard. A fill writing only integers asks nothing and adds no guard. A `text` → `uuid` fill adds no guard (the engine fails loudly). ADR 0042's generated guards are unchanged and get no second guard. No fit guard is folded into a generated copy. A `Guard` answer from a dialect is refused at generation, naming the statement and the dialect.

**Depends on:** DMG-14

**Design:** [ADR 0049](../adr/0049-fit-guards-and-cost-preview.md), [ADR 0048](../adr/0048-data-flow-model.md).

### DMG-17 — Cost preview

- [x] Preview shapes from the net flow and the plan: rewrites, rows possibly updated, validation scans, index rebuilds, locks until commit, firing triggers ([ADR 0049 Decision 7](../adr/0049-fit-guards-and-cost-preview.md#decision-7--cost-preview)), in `finalize` and the direct `generate` path.

  Done 2026-12-08 (DMG-17-1 to DMG-17-5): [core](../../libs/core/DEVELOPMENT.md#cost-preview), [SQLite](../../libs/sqlite/DEVELOPMENT.md#data-flow-lowering-adr-0048), [PostgreSQL](../../libs/postgresql/DEVELOPMENT.md#data-flow-lowering-adr-0048), [CLI](../../libs/cli/DEVELOPMENT.md#migration-pair-validation-and-strict-replay).

**Decisions:** preview shapes, planner, 2026-12-08 (ADR 0049 Decision 7).

**Acceptance:** `pnpm verify` passes. Snapshot tests of the preview for a PostgreSQL expand / fill / contract (lock held through the fill, trigger firing) and a SQLite rebuild.

**Depends on:** DMG-14

**Design:** [ADR 0049](../adr/0049-fit-guards-and-cost-preview.md).

### DMG-18 — Trigger and foreign-key side writes

- [x] Settle D2 as an ADR 0048 amendment; at least, statements carry `Opaque` side writes on the tables their triggers and foreign-key actions write.

  Done: SQLite, D1, libSQL and PostgreSQL flows fill `sideWrites`.

**Decisions:** D2 settled 2026-12-07 in ADR 0048 Open questions: Opaque side writes.

**Acceptance:** `pnpm verify` passes. Tests: a fill on a table with an audit trigger reports the side write; an `ON UPDATE CASCADE` reports the child table.

**Depends on:** DMG-13

**Design:** [ADR 0048](../adr/0048-data-flow-model.md).

### DMG-19 — Rebase of data migrations

- [x] Classification-based rebase, the overlap question, the analysis and overlap passes, and the new decision kinds in `uncutsql.rebase.json` ([ADR 0050](../adr/0050-rebase-of-data-migrations.md)).
      Done: overlap pass (DMG-19-12), retyped-column rule and its analysis with the Decision 7 acceptance test (DMG-19-13-a, DMG-19-13-b); `keep_carried` on a PostgreSQL conversion under a `migrate` answer: decided 2026-12-08 (maintainer), finalize and down treatment recorded (DMG-19-18), done (DMG-19-19).
- [x] `regenerate` carries authored flows; stale drafts use the same mechanism. Amend [ADR 0037 Decision 5](../adr/0037-rebase.md#decision-5--regenerate).
      Done: core `carry`/`carryStatements` with SQLite and PostgreSQL implementations (DMG-19-2, DMG-19-3); regenerate (DMG-19-4) and stale drafts (DMG-19-9) carry authored statements.
- [x] Remove the disjoint-tables path and its documented limitation.
      Done (DMG-19-14): kept migrations go through the concurrent and analysis passes; stale drafts with data statements are always regenerated.

**Decisions:** carried statements and forced expand/contract split, maintainer, 2026-12-08 (ADR 0050 Decisions 1 and 5, ADR 0045 Decision 1); hook shape, regenerate carrying, decision ids, analysis and concurrent outcomes, planner, 2026-12-08 (ADR 0050); rebase passes and stale drafts, planner, 2026-12-08 (ADR 0050 encodings g, h). Structural carried statements (`keep_carried` in place), maintainer, 2026-12-08 (ADR 0050 Decision 1); structural key, in-place carry, pass order, kept migrations and stale drafts without the disjoint-tables path, planner, 2026-12-08 (ADR 0050 encoding i). Carried PostgreSQL conversion under a `migrate` answer (replaces the whole `migrate` group), maintainer, 2026-12-08 (ADR 0050 Decision 1); group, refusal and anchor, planner, 2026-12-08 (ADR 0050 encoding i (7)). Kept conversion under `migrate` counts as T.c's fill, down converts back plainly, maintainer, 2026-12-08 (ADR 0050 Decision 1, ADR 0047 Decision 5); core check and down encoding, planner, 2026-12-08 (ADR 0050 encoding i (7)) (DMG-19-18).

**Acceptance:** `pnpm verify` passes, including the acceptance test of [ADR 0050 Decision 7](../adr/0050-rebase-of-data-migrations.md#decision-7--acceptance-test) and its variants.

**Depends on:** DMG-15, DMG-16, DMG-18

**Design:** [ADR 0050](../adr/0050-rebase-of-data-migrations.md).

### DMG-20 — Phase C documentation and release

- [x] `libs/cli/README.md`: fit guards, the cost preview, rebase of data migrations; remove the phase A and B limitations.
- [x] Changesets.
- [x] Root `README.md`: a Features bullet, a Supported databases row (experimental: not yet) and a short data migrations section linking to the CLI README.
- [ ] Close the project: every milestone status in this roadmap is done.

"Close the project" waits for DMG-16 (fit guards, in progress).

**Acceptance:** `pnpm verify` passes, the changesets are in the branch, and no README still states a limitation this phase removed.

**Depends on:** DMG-12, DMG-17, DMG-19

## Later, out of scope

- **Value mappings:** `generate` prefilling conversions as same-row mappings that may be lowered to `USING` or into the SQLite rebuild `SELECT` (an authored `UPDATE` is never lowered: `USING` fires no `UPDATE` trigger).
- **Big tables:** batched, resumable, idempotent data steps after the transaction, building on [ADR 0030](../adr/0030-postgresql-non-transactional-steps.md). Batching breaks the net flow's "once, in order, in one transaction" assumption, so idempotency is a condition of the analysis.
- **Zero downtime:** expand and contract at different times with temporary names on the new side.
- **Data statements on experimental dialects**, `MERGE`, CTEs, joins beyond `may multiply`, deep normalization.
- **A CI tool** stricter than `verify` (rejecting drafts and decision files on `main`, checking that schema files match the lock), and reporting a leftover `uncutsql.decisions.json`.
- **A meaning for data statements in schema files** (seeds).
- **Folding a fit guard into a generated copy** (an abort form inside the copy instead of a separate guard scan): an optimization to reopen on measurement.
- **Writing fit guards** (the `StatementEdit` insert, guards written before hashing, strip and re-derive on re-finalize, the rebase check of kept guards): deferred while no dialect answers `Guard` ([ADR 0049 Decision 4](../adr/0049-fit-guards-and-cost-preview.md#decision-4--guards-are-written-into-the-files-at-finalize)); to reopen when a dialect gets a `MayNotFit` reason that answers `Guard`.
- Keeping a retyped column's original position in PostgreSQL (copy to the temporary column, `ALTER COLUMN … TYPE … USING NULL`, fill, drop the copy), selectable by the user against the declare-last rule, with its cost stated: a full table rewrite and extra constraints (views reading the column, `NOT NULL` relaxed first).
- **Decision id stability:** an id depends on table identities, column keys and the types as the dialect displays them (typeChangeId); a display change between versions would make answers already written in drafts unknown, in up and down. Leads: freeze ids in test vectors (like migration-checksum.test.ts) or make ids independent of display.
