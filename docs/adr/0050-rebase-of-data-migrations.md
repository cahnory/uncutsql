# ADR 0050 — Rebase of data migrations

**Accepted (2026-12-07).** This ADR decides how `rebase`, `regenerate` and a stale draft handle migrations that hold authored data statements, once the [data flow model](0048-data-flow-model.md) can tell authored flows from plumbing. It amends [ADR 0037](0037-rebase.md) and replaces the interim disjoint-tables path of [ADR 0045 Decision 7](0045-migration-drafts-and-finalize.md#decision-7--stale-drafts-and-the-disjoint-tables-path). The [data migrations roadmap](../roadmaps/data-migrations.md) tracks implementation. Paths refer to `roadmap/data-migrations` at `69c426e9`.

## Context

Rebase today ([ADR 0037](0037-rebase.md)) replays each branch migration over the target chain, keeps it byte for byte when it replays, and asks per failing statement: `skip`, `retarget` (a missing name to an existing one), or `regenerate` (replace that migration and the later ones by one generated from the replayed structure to the schema sources). The decisions live in `uncutsql.rebase.json` (`libs/cli/src/rebase-decisions.ts`). It checks names and structure only.

For a data migration that is not enough. One migration can hold three `INSERT … SELECT` with different jobs: the author's fill (carry it), the SQLite rebuild copy (regenerate it for the new plan), a guard insert (follow the answer it protects). And name resolution misses the dangerous cases:

| What the target branch did                            | What rebase sees by names       | Risk                                           |
| ----------------------------------------------------- | ------------------------------- | ---------------------------------------------- |
| Renamed a column the data step uses                   | Undeclared name → retarget      | Low                                            |
| **Changed the type** of a column the data step uses   | Nothing: names resolve          | **High, silent**                               |
| Split or dropped that column                          | Retarget to one column, or skip | Retarget is wrong by construction              |
| Has its own data step on the same columns             | Nothing                         | Order-dependent result, overwrites             |
| Added a constraint the data step's output may violate | Nothing                         | Fails at apply, or fires a guard in production |

## Decision 1 — Classification by data flow

For each branch migration holding data statements:

1. **Derive the net flow** of the migration over its original parent.
2. **Derive the expected correspondence** from (original parent, target, decisions), all in the files.
3. **Classify**: a flow the correspondence explains is plumbing; the rest is authored ([ADR 0048 Decision 6](0048-data-flow-model.md#decision-6--classification-and-equivalence)).
4. **Generate the new migration** against the new parent and carry the authored flows onto it as the author's statements. Authored flows that no longer resolve or fit become rebase questions (Decision 3).

Nothing is stored and the generator's old output is never reproduced, so generator output is not promised stable across versions: a generator change only rewords plumbing.

**Hard rule: authored flows are carried, never regenerated.**

**Carried statements (decided 2026-12-08, maintainer).** An optional `Dialect` hook `carryStatements(up, carried)` inserts the original text of the carried statements at the dialect's fill point, after expand and before contract. When statements are carried, the regenerated plan is always split into expand and contract, even without a `migrate` answer; down follows the same layout. For rebase and stale drafts only, the tool places carried statements by this fixed rule and finalize verifies the result; elsewhere ADR 0045's no-placement rule stands.

**Encodings (decided 2026-12-08, planner).**

a. **Hook.** `Dialect.carryStatements?: (up: string, carried: readonly CarriedSource[]) => Effect<string, E, R>`, with `CarriedSource = { readonly source: string; readonly statements: readonly number[] }`: `source` is the text of one migration file and `statements` are 0-based statement indexes in that file, numbered as `StatementEdit.statement` numbers them. The dialect takes each statement's original text, from its first token through its terminator, as `editStatements` delimits statements. It inserts the statements in the order given, sources in order, in place of its fill placeholder line `-- Fill: write the data step here.`, and keeps the fill's subject comment lines. It fails when `up` has no fill point. Core and the CLI read no SQL text. Only SQLite and PostgreSQL implement it. The experimental dialects (D1, libSQL, DuckDB, MySQL, MariaDB) refuse data statements and do not implement it.

b. **Forced split.** Core `DatabaseMigration` gains `carry?: true`. When it is set, the dialect lowers with its expand/fill/contract layout even without a `migrate` subject. That layout has no subject lines and places each operation by the rule the `migrate` layout already applies to non-subject operations: additive changes before the fill, the rest after it. `planDownMigration` copies `carry`, so down has the same layout.

c. **What `regenerate` carries.** Each replaced branch migration is classified with core `classifyFlows` over its original parent and target (the structures the branch's original chain replays before and after it) and with its own decisions line. Up's authored statements are carried onto the regenerated up in chain order. The authored statements of each replaced down are carried onto the regenerated down in reverse chain order. Plumbing is never carried. Finalize answers (`statements` on decisions lines) of carried statements are kept when the same file and statement key appear in the regenerated pair. The regenerated pair then goes through `validateMigrationPair` with the loss checks, as finalize does.

d. **Decision ids of the new kinds.** `<branch pair sha256>/<up|down>/<statement key>/<overlap|analysis|concurrent>`. The file and kind segments keep ids unique when one statement gets several questions, or up and down share a key. `code` is `Overlap`, `Analysis` or `Concurrent`. `retarget` is also accepted on an `analysis` decision whose finding is an `Undeclared<Kind>` name.

e. **Analysis outcome.** For each carried statement, the set of (code, column) findings that `checkDataFlows` and the finalize questions give it over its original parent, compared with the same set in the regenerated pair. Any difference, or a statement that no longer replays, is a changed outcome. A `keep` answer cannot settle a finalize question that has no carried answer: rebase then fails naming the question, and `skip` or `retarget` resolve it.

f. **Concurrent pass.** The data flows of the target's migrations after the fork, compared with each carried statement's flow. A write after write (core `overlappingWrites`), or a carried read of a column a target flow writes, gives a `concurrent` question. The overlap pass (Decision 2) compares carried authored flows with the regenerated plumbing flows of the same file through `overlappingWrites`. `keep_carried` removes the overlapping regenerated statements through `editStatements`; `keep_regenerated` drops the carried statement.

## Decision 2 — Overlap within one migration

Classification is per flow, but rebase emits whole statements. When a carried authored flow and a regenerated plumbing flow write the **same relation with overlapping columns** (an author's edited rebuild copy and the fresh one), rebase never emits both, since the rows would be written twice. It asks a binary question: keep the carried statement, or keep the regenerated one and re-apply the edits by hand. It never combines them: merging an authored filter into a regenerated column list is semantic surgery. Sources shape the question's wording; they never let both through.

## Decision 3 — Analysis and overlap passes

After the merge, two passes repeat until nothing changes:

- **Analysis**: each carried data step is re-checked against the new target (types, fit, constraints). A changed outcome becomes a rebase question even when no name changed.
- **Overlap**: the columns each carried step reads and writes are compared with the target's data steps since the fork. Write after write, or read after the target's write, becomes a question.

Rebase proposes no answers; it detects and asks. Runtime fit guards protect data anyway, but asking at rebase beats aborting in production. Both passes require side writes from triggers and foreign-key actions to be visible, at least as `Opaque` (ADR 0048, D2).

## Decision 4 — Decisions

New decision kinds in `uncutsql.rebase.json`, using the existing modes (`--write-decisions`, `--merge-decisions`, `--rewrite-decisions`, `--decisions`, `--interactive`):

| Kind                                                       | Resolutions                                                                                            |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `overlap` (Decision 2)                                     | `keep_carried`, `keep_regenerated`                                                                     |
| `analysis` (Decision 3, a changed outcome)                 | `keep` (carry as is, re-checked by finalize rules), `skip` (drop the step, its loss checks then apply) |
| `concurrent` (Decision 3, overlap with the target's steps) | `keep`, `skip`                                                                                         |

`retarget` stays available for an undeclared name in an authored step. Decision ids follow ADR 0037 Decision 3: `<branch pair sha256>/<statement key>`, the statement key of [ADR 0046 Decision 3](0046-data-statements-in-migrations.md#decision-3--statement-identity).

## Decision 5 — `regenerate` and stale drafts

1. [ADR 0037 Decision 5](0037-rebase.md#decision-5--regenerate) is amended: `regenerate` carries the authored flows of the migrations it replaces, through Decision 1, instead of dropping them. Before this ADR lands, `regenerate` over a migration holding data statements is refused with a message naming them; the user `skip`s them first to drop them knowingly.
2. A stale draft is handled the same way, the draft standing in for the committed migration: `finalize` regenerates the draft's structure against the new tip and carries its authored flows, then runs every check.
3. Carried statements are placed at the fill point as Decision 1 records (`carryStatements`, the forced expand/contract split).

## Decision 6 — Generator drift

Classification normalizes superficially only. A deeper change in what the generator writes makes old plumbing look authored: rebase then carries it and asks the overlap question. Noisy, but safe, since it only adds questions. This is chosen over deep normalization early.

## Decision 7 — Acceptance test

Before this ADR's milestone is done: rebase a migration holding both an authored fill and a generated SQLite rebuild copy, and check that each appears exactly once and references the right columns. Variants:

- the committed rebuild copy differs from the current generator's only superficially: it is still plumbing;
- the author edited the rebuild copy (a filter, a join): rebase asks the overlap question rather than writing two copies;
- the target retyped a column the fill reads: the analysis pass asks.

Until it passes, the disjoint-tables path of ADR 0045 Decision 7 stays in place.

## Consequences

- The disjoint-tables path and its documented limitation are removed when this lands.
- `regenerate` becomes safe on data migrations.

## Rejected alternatives

- **Telling authored from generated by diffing text** against a regenerated draft.
- **Trusting the statement class.** A fill, a rebuild copy and a guard insert are all `INSERT … SELECT`.
- **Combining a carried statement with a regenerated one.**
- **Rebase that checks only names.** A type change on the target passes silently.
