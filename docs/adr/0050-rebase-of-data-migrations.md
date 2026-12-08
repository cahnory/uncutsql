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

**Structural carried statements (decided 2026-12-08, maintainer).** A carried statement that belongs to a structural step (an edited SQLite rebuild copy into `__uncutsql_rebuild`, an edited PostgreSQL `ALTER COLUMN … TYPE … USING`) is not placed at the fill point. It is matched to the regenerated step for the same table and column by a structural key, and `keep_carried` replaces that step in place; `keep_regenerated` drops the carried statement. When the regenerated plan has no matching step (the column's type no longer changes, or the column is gone), regenerate refuses, naming the migration, the 1-based statement and the reason. finalize verifies the conversion against the new source type.

**Encodings (decided 2026-12-08, planner).**

a. **Hook.** `Dialect.carryStatements?: (up: string, carried: readonly CarriedSource[]) => Effect<string, E, R>`, with `CarriedSource = { readonly source: string; readonly statements: readonly number[] }`: `source` is the text of one migration file and `statements` are 0-based statement indexes in that file, numbered as `StatementEdit.statement` numbers them. The dialect takes each statement's original text, from its first token through its terminator, as `editStatements` delimits statements. It inserts the statements in the order given, sources in order, in place of its fill placeholder line `-- Fill: write the data step here.`, and keeps the fill's subject comment lines. It fails when `up` has no fill point. Core and the CLI read no SQL text. Only SQLite and PostgreSQL implement it. The experimental dialects (D1, libSQL, DuckDB, MySQL, MariaDB) refuse data statements and do not implement it.

b. **Forced split.** Core `DatabaseMigration` gains `carry?: true`. When it is set, the dialect lowers with its expand/fill/contract layout even without a `migrate` subject. That layout has no subject lines and places each operation by the rule the `migrate` layout already applies to non-subject operations: additive changes before the fill, the rest after it. `planDownMigration` copies `carry`, so down has the same layout.

c. **What `regenerate` carries.** Each replaced branch migration is classified with core `classifyFlows` over its original parent and target (the structures the branch's original chain replays before and after it) and with its own decisions line. Up's authored statements are carried onto the regenerated up in chain order. The authored statements of each replaced down are carried onto the regenerated down in reverse chain order. Plumbing is never carried. Finalize answers (`statements` on decisions lines) of carried statements are kept when the same file and statement key appear in the regenerated pair. The regenerated pair then goes through `validateMigrationPair` with the loss checks, as finalize does.

d. **Decision ids of the new kinds.** `<branch pair sha256>/<up|down>/<statement key>/<overlap|analysis|concurrent>`. The file and kind segments keep ids unique when one statement gets several questions, or up and down share a key. `code` is `Overlap`, `Analysis` or `Concurrent`. `retarget` is also accepted on an `analysis` decision whose finding is an `Undeclared<Kind>` name.

e. **Analysis outcome.** For each carried statement, the set of (code, column) findings that `checkDataFlows` and the finalize questions give it over its original parent, compared with the same set in the regenerated pair. A finalize question and its risks have no code: they are identified by the question's text without the statement's number and print. Any difference, or a statement that no longer replays, is a changed outcome. A `keep` answer cannot settle a finalize question that has no carried answer: rebase then fails naming the question, and `skip` or `retarget` resolve it. **Retyped columns (planner, 2026-12-08).** The outcome also changes when a column the carried statement reads or writes has a different type at the statement than it had at the statement in its original migration. Columns are matched by table identity and column name as the statement names them on each side. A column present on one side only is left to the name findings. Types are compared with the equality the schema diff uses to detect a column type change. The finding names the column and both types as the dialect displays them. This applies Decision 3 ("types") and Decision 7's retype variant: findings from `checkDataFlows` and the finalize questions alone miss a converted read (a SQLite `integer`→`real` retype of a column a fill reads, a PostgreSQL assignment conversion), so the retype went silent. It adds no question kind, resolution or answer. It is an `analysis` question settled by `keep`, `skip` or `retarget`, wherever the analysis pass runs: the `regenerate` path, stale drafts (encoding h, where it refuses finalize) and kept branch migrations (encoding i (5)). Rejected: counting only `MayNotFit` verdicts and conversions as findings (it misses reads in conditions and in unmodeled expressions), and narrowing Decision 7 (that is the maintainer's decision).

f. **Concurrent pass.** The data flows of the target's migrations after the fork, compared with each carried statement's flow. A write after write (core `overlappingWrites`), or a carried read of a column a target flow writes, gives a `concurrent` question. The overlap pass (Decision 2) compares carried authored flows with the regenerated plumbing flows of the same file through `overlappingWrites`. `keep_carried` removes the overlapping regenerated statements through `editStatements`; `keep_regenerated` drops the carried statement. This applies to statements carried at the fill point; structural carried statements follow encoding i.

g. **Concurrent and analysis passes on the regenerate path (planner, 2026-12-08).** (1) Core `readsAfterWrite(earlier, later)`: true when `later` reads a column that `earlier` writes or side-writes, or reads every table while `earlier` writes anything; it reuses the helpers of `overlappingWrites`. (2) On the pair `regenerate` writes, the concurrent pass runs first, then the analysis pass, repeated until no new decision appears. The overlap pass runs as encoding i records. (3) Ids use the branch file's sha256, the side (`up` or `down`) of the original pair, and the statement key of the statement in the branch's original file, before any `skip` or `retarget` edit. Messages name the migration and the 1-based statement of the original file. (4) `skip` on an `analysis` or `concurrent` decision removes the statement from the carried list and leaves the source text unedited. `retarget` on an `analysis` decision edits the carried source with `dialect.editStatements` before `carryStatements`, keeping the statement numbers. (5) Concurrent: every target migration after the fork is compared with each carried flow, giving `overlappingWrites(target, carried)` or `readsAfterWrite(target, carried)`. Kept branch migrations follow encoding i (5). (6) Analysis covers data statements only. A carried authored column conversion is a structural carried statement (Decision 1, maintainer, 2026-12-08; encoding i).

h. **Stale drafts (planner, 2026-12-08).** When a stale draft's data tables were touched after its parent (the condition that `reparentDraft` refuses today), `finalize` regenerates the draft instead. `before` is the schema the current chain replays to at the tip. `after` is the schema sources, read as `generate` reads them, the same target as `regenerate` in rebase. The draft's up decisions line supplies the structural answers. A structural question it does not answer, or an answer that no longer validates, refuses finalize with a message naming it: discard the draft and run `generate --draft`, then carry the data statements by hand. The draft's authored statements are classified over its own parent with its own decisions line and carried as in encoding c, through `carryStatements` and the forced split. Their finalize answers are kept by file and statement key, and finalize asks any remaining finalize questions through its usual flow. The concurrent and analysis passes run as in encoding g. finalize has no rebase decision document, so each would-be question refuses finalize, naming the draft file, the 1-based statement and the reason. A dialect without `carryStatements` or `toDataFlow` keeps today's refusal. When the data tables are disjoint, `reparentDraft` stays as it is.

i. **Structural carried statements, pass order, kept migrations (planner, 2026-12-08).** (1) Structural key: core `structuralKey(flows, statement)` reads the flows of one migration file, never SQL text. A `StructureFlow` with a `ColumnConverted` step on (table, column) has key `{ kind: "convert", table, column }`, named as the step names them. A `DataFlow` writing `insert` into a table that a `TableCreated` step of an earlier statement of the same file creates, and that a later `TableRenamed` step of the same file renames to table T after T is dropped (the rebuild sequence), has key `{ kind: "rebuild", table: T }`; a rebuild copy writes every column, so it is matched by table. Other statements have no key. A carried statement with a key is structural. Keys match on kind, table identity and column. (2) In-place carry: `Dialect.carryStatements` takes an optional third parameter `inPlace: readonly InPlaceCarry[]`, `InPlaceCarry = { source: string; statement: number; replaces: number }`: `statement` is the 0-based index of the carried statement in `source`, `replaces` the 0-based index of the regenerated statement in `up`, both numbered as `StatementEdit.statement`. The dialect replaces that statement, from its first token through its terminator, with the carried statement's original text, in the same pass as the fill insertion. When the carried statement writes into a generated temporary table other than the replaced statement's (SQLite numbers `__uncutsql_rebuild` names), the dialect rewrites only that target name and writes the statement in its encoded form, as `editStatements`' retarget does. It fails when an index is out of range. (3) Pass order on the pair `regenerate` writes: concurrent, then overlap, then analysis, repeated until no new decision appears. Overlap ids are `<branch file sha256>/<up|down>/<statement key>/overlap`, code `Overlap`; the message names the migration, the 1-based statement of the original file and, for a structural statement, the step (the rebuild copy of T, or the conversion of T.c). A structural carried statement with a matching step is always asked: `keep_carried` carries it in place of that step, `keep_regenerated` drops it. Without a matching step, rebase refuses without a question: `<migration> statement <n>: the carried statement edits the rebuild copy of T, which the regenerated migration no longer rebuilds` (or `the conversion of T.c, which the regenerated migration no longer converts`), then `Nothing was written.` A statement carried at the fill point is asked when `overlappingWrites` holds between one of its flows and a regenerated plumbing flow of the same file, as encoding f states. The analysis pass checks a structural statement kept in place at its place. (4) Stale drafts: an overlap question refuses finalize as encoding h states for every question; a structural statement without a matching step refuses with the reason of (3). (5) Kept branch migrations, once the disjoint-tables path is removed: the authored statements of each kept branch migration, classified over its original parent as `regenerate` classifies them, up and down, go through the concurrent and analysis passes in place: their findings over the original parent are compared with their findings over the rebased chain. Ids and messages follow encoding g (3). `skip` removes the statement from the kept file through `editStatements`; `retarget` edits it. A kept migration's plumbing is not asked about. A dialect without `toDataFlow` refuses rebase over a kept branch migration holding data statements, naming them: skip them first. (6) Stale drafts, once the disjoint-tables path is removed: a stale draft holding data statements is always regenerated as encoding h states, even when its data tables are disjoint from what the tip changed; `reparentDraft` keeps re-parenting drafts without data statements. A dialect without `carryStatements` or `toDataFlow` keeps today's refusal.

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
