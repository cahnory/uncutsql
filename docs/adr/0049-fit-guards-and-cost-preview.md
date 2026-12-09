# ADR 0049 — Fit guards and cost preview

**Accepted (2026-12-07).** This ADR decides how finalize protects every value a migration writes from the engine's silent coercion, where the guards go, and what finalize reports about a migration's cost. It applies principle 4 of [ADR 0045](0045-migration-drafts-and-finalize.md#principles) to authored writes, as [ADR 0042](0042-type-change-guards.md) applied it to generated type changes, and derives guards from the [data flow model](0048-data-flow-model.md). The [data migrations roadmap](../roadmaps/data-migrations.md) tracks implementation. Paths refer to `roadmap/data-migrations` at `69c426e9`.

## Context

- An authored fill still goes through SQLite affinity (`'12abc'` written to a non-STRICT `INTEGER` column stays text) and PostgreSQL assignment casts; SQLite `CAST('abc' AS INTEGER)` is `0`. "Castable" never means "lossless".
- **ADR 0042 as shipped** guards generated type changes by predicting the conversion from the source value: SQLite checks the old table through the scratch guard **before** the rebuild copy, and the copy converts with the same explicit `CAST` (and fallback `CASE`); PostgreSQL runs its counted scratch guard under lock immediately before `ALTER COLUMN … TYPE`. Its predicates (convertibility, exact round trip, session independence) are per dialect (`libs/sqlite/src/type-change.ts`, `libs/postgresql/src/migration/casts.ts`).
- Guard mechanisms: SQLite inserts into a `temp` scratch table whose `CHECK (violations = 0)` aborts (`libs/sqlite/src/migration.ts`, [ADR 0042 P11, P15](0042-type-change-guards.md#p11-scratch-guard-rollback-and-fallback)); PostgreSQL inserts the violation count into a temporary scratch table with the count in the reason (P21). Both are accepted by the driver allowlists and replay as no-ops.

## Decision 1 — Two checks, never confused

| Check        | Question                                                                                                                                                                             | Applies to                                                                    |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| **Fit**      | Is the written value a valid value of the column, produced without engine garbage? Type or storage class, enum label, length, numeric bounds, nullability against the target column. | Every write, authored or generated.                                           |
| **Lossless** | Can the old value be recovered from the new one?                                                                                                                                     | Only conversions the tool generated: plumbing in the data flow model's sense. |

- A round trip on an authored conversion would check intent: `'0012'` → `12` → `'12'` loses information, but the author wrote the conversion. On a generated conversion nobody chose, so the loss is caught.
- Checks verify fit, not intent. "Old not NULL ⇒ new not NULL" is not a fit check: it rejects a mononym `Prince` → `last_name = NULL`. Nullability is checked against the target column.

## Decision 2 — Deriving guards

For each assignment, the data flow model compares the expression's value domain with the target column ("fits into"):

| Outcome     | Finalize                                          |
| ----------- | ------------------------------------------------- |
| Always fits | Nothing.                                          |
| May not fit | Derives a guard.                                  |
| Never fits  | Refuses the statement, naming the column and why. |

Value domains extend `SemanticValueDomain` with text length bounds and a three-state NULL (never, maybe, always). An `Opaque` value written into a column narrower than "anything" may not fit.

**First slice (decided 2026-12-08, planner, DMG-16).** Domains and `fitsInto` are in [ADR 0048 Decision 7, "Value domains and fit outcomes"](0048-data-flow-model.md#decision-7--the-checks-it-enables). Never fits is refused by finalize and the direct `generate` path (`NeverFits`). May not fit is answered by the guard hook and the encodings below (decided 2026-12-08), and the folded abort form is not pursued (Decision 5). Until guards are written, releases state that authored writes are not fit-checked beyond the never-fits refusal.

**Guard hook (decided 2026-12-08, maintainer).** An optional `Dialect` hook receives the table, the column, the shape of the written rows, the source domain, the target domain and the `MayNotFit` reason. It returns the guard statement(s); core places them per Decision 3. The ADR 0042 type predicates (`TypeChangeSupport`) are reused inside the hook where they apply. Option (b), reasoning on type pairs, is rejected: it covers neither author expressions nor "the table must be empty". The hook answers one of: "guard" (statements); "no guard needed" (the engine already fails loudly, as in [ADR 0048 Decision 7](0048-data-flow-model.md#decision-7--the-checks-it-enables) item 2, case 1); or "no guard possible".

"No guard possible" is a refusal at generation, and the author must write the conversion explicitly. Known cases: `timestamptz` → `timestamp`, whose meaning depends on the session time zone (the author writes `AT TIME ZONE`); `json` → `jsonb`, if detecting duplicate keys is judged too costly.

**Placement versus silent coercion (decided 2026-12-08, maintainer, option (b)).** A fit guard runs right after the write and reads the stored value. It is offered only where the stored value shows the misfit (a wrong storage class in non-STRICT SQLite, a NULL where none may be, a label or bound check where the engine stores the value as written). Where the MayNotFit reason is a coercion that leaves no trace in the stored value (rounding, trailing-space truncation, numeric-affinity normalization such as '0012' → 12 or '1e2' → 100), the hook answers no guard possible and generation refuses the statement, naming it and the coercion. The author then writes the conversion explicitly (round, rtrim, CAST, a CASE that raises), and the explicit form no longer needs a fit check.

**Encodings (decided 2026-12-08, planner, DMG-16).**

- E1 Hook. `Dialect.fitGuard?: (request: FitGuardRequest) => FitGuardAnswer` in `libs/core/src/dialect.ts`. It is pure and synchronous, like `TypeChangeSupport`.
  - `FitGuardRequest`: `{ table: TableIdentity; column: string; write; rows; select: "all" | "none"; source: ValueDomain; target: ColumnDomain; reason: string; model?: DatabaseTable }`.
  - `FitGuardAnswer`: `{ _tag: "Guard"; statements: readonly string[] } | { _tag: "NoGuardNeeded" } | { _tag: "NoGuardPossible"; coercion: string }`.
  - `DataFlow.domains` gains `table?: DatabaseTable`: the target as at the statement, set by dialects that implement the hook and passed as `model`.
- E2 Which writes. Core consults the hook for each assignment of an authored data flow (not plumbing, not a guard) whose verdict is MayNotFit, with two exceptions:
  - An assignment whose value is an explicit `Convert` at the top. It is the author's explicit conversion and gets no fit check beyond NeverFits and AlteredLiteral.
  - The case 1 empty-only verdict, which keeps its cost line and gets no hook.

  Generated writes keep ADR 0042's guards (Decision 3) and never get a second guard. The lossless guards of plumbing conversions are those ADR 0042 guards, unchanged.

- E3 Rows. `select` is "all" for an `update` with `Total` rows, or for the first write into a table created earlier in the same file. It is "none" otherwise. A guard with "all" reads every row of the target. With "none", a dialect that would need a guard answers NoGuardPossible with the coercion "the rows it writes cannot be told apart from the table's other rows after the write".
- E4 Unknown values. A source that may be any value (an `Opaque` value, a domain of "anything") gets NoGuardPossible when storing some value in the target column may silently alter it. It gets NoGuardNeeded when every value is either kept or refused loudly. Each dialect gives the domains of CURRENT_DATE, CURRENT_TIME and CURRENT_TIMESTAMP (PostgreSQL also `now()`), to keep false refusals low (Decision 6).
- E5 Refusal. NoGuardPossible is a refusal (`DiffDiagnostic` code `NoFitGuard`) at the statement: "writes a value into <table.column> that the engine may alter without a trace: <reason>; <coercion>. Write the conversion explicitly, for example with CAST." It refuses wherever refusals refuse: finalize, the direct generate path, rebase and regenerate, stale drafts. A dialect without the hook: every consulted assignment is refused, with the coercion "<dialect> writes no fit guards".
- E6 Guard form. `DataFlow.guard` gains `{ kind: "fit"; table; column }`. A dialect writes fit guards with its own scratch guard mechanism, recognizes them in `toDataFlow` by parsed shape (as its drop and type_change guards) and sets a `Scan { reason: "guard" }` cost. Guard flows are plumbing.
- E7 Placement and re-derivation. `StatementEdit` gains `{ action: "insert"; statement; text }`: the text goes on new lines after the statement's terminator. It is implemented once, in core's `statementEditor`. When it checks loss, `validateMigrationPair`:
  - strips the fit guards of up and down (`skip` on the flows whose guard kind is fit);
  - derives guards on the stripped pair;
  - inserts each Guard answer's statements right after its write;
  - returns the guarded pair.

  finalize, the direct generate path and rebase write the guarded pair before hashing. Validating a guarded pair gives the same pair. Drafts being written get no guards. Deferred (Decision 4).

- E8 `checkDataFlows` takes `fitGuard?` and returns `fitGuards: { document?; statement; statements }[]` plus the E5 refusals. When `fitGuard` is absent, MayNotFit is ignored (callers that derive no guards). The CLI passes the dialect's hook, or a refuse-all function when the dialect has none.
- E9 Each dialect lists every MayNotFit reason its domains can produce and its answer for each, in its DEVELOPMENT.md. If no dialect answers Guard, the placement work is reported back before it is built. Result (DMG-16-19, DMG-16-20): no reason gets `Guard` in SQLite or PostgreSQL; placement deferred (Decision 4).

## Decision 3 — Placement

- A **fit** guard reads only the written value, so it goes **right after the write**, on the written rows of the target. It reads the stored value only (Decision 2, option (b)).
- A **lossless** guard needs old and new values alive together, so it goes after the write and before the source is destroyed (SQLite: after the copy, before the old table is dropped; PostgreSQL expand/fill/contract: before the contract `DROP COLUMN`).
- **Generated type changes keep ADR 0042's form**: a predicate over the source, checked before the conversion, which gives both fit and lossless for that conversion without a second scan. The data flow model classifies these guards as plumbing, explained by the type-change correspondence; finalize does not add a second guard for them.

## Decision 4 — Guards are written into the files at finalize

- Visible, reviewable, hashed, counted in the cost preview. Deriving them at apply would make the executed SQL differ from the hashed SQL, and a runner upgrade would silently change what a shipped migration does.
- They are written **before hashing**, with the decisions lines, and are the only other bytes finalize writes into the author's files. The direct `generate` path derives them the same way ([ADR 0045 Decision 2.2](0045-migration-drafts-and-finalize.md#decision-2--commands)).
- Each guard parses with finalize's own strict parser, reuses the dialect's scratch guard mechanism, and is a no-op in the net flow (a read that aborts), so it never becomes a finding of its own. Rebase classifies guards as plumbing.
- A guard reached again by a re-finalize (after an edit) is re-derived: finalize removes the guards it derived earlier by recognizing them through the data flow model (plumbing explained by the fit rule), not by text or marker.
- No author-written check in this roadmap: an author who wants a stronger check writes a statement that aborts, which finalize treats as any other read.

**Deferred (decided 2026-12-08, maintainer).** Writing fit guards (the StatementEdit insert, strip and re-derive on re-finalize, the rebase check of kept guards) is deferred while no dialect answers `Guard`: under Decision 2, SQLite and PostgreSQL either store a fitting value or coerce without a trace. The `Guard` answer stays in the hook contract. Until placement exists, a `Guard` answer is refused at generation, naming the statement and the dialect, so a dialect never believes a guard was written. When a dialect gets a reason that answers `Guard`, placement is built as the bullets above describe, and only this refusal is removed: the design stands, only its implementation waits.

Encoding (planner, 2026-12-08): the CLI's `checkPairFlows` turns each `fitGuards` entry returned by `checkDataFlows` into a refusal with code `UnwrittenFitGuard` at that statement (and document), with the message `<dialect> answers a fit guard for this write, but fit guards are not written yet (ADR 0049 Decision 4). Write the conversion explicitly, for example with CAST.` It refuses wherever refusals refuse: finalize, the direct generate path, rebase and regenerate, stale drafts. Core is unchanged: `checkDataFlows` still returns `fitGuards`.

## Decision 5 — Guard cost and folding

A separate guard after a write is one more full scan. Where the write is a generated copy, the fit predicate may be folded into the copy, so it costs no extra scan, **only as an abort, never as a `WHERE` filter**: a filter silently drops the rows that do not fit, which is the row loss the guard exists to prevent. SQLite has no `RAISE` outside triggers; the abort form (a constraint on the new table that `INSERT OR ROLLBACK` turns into an abort is a candidate) is settled with native probes in the fit milestone. The cost preview counts guards either way.

**Probes (2026-12-08, DMG-16-1).** Tables: [SQLite](../../libs/sqlite/DEVELOPMENT.md#folded-fit-guard-probes-adr-0049-decision-5), [PostgreSQL](../../libs/postgresql/DEVELOPMENT.md#folded-fit-guard-probes-adr-0049-decision-5).

- SQLite and libSQL: an erroring `ELSE` expression, a `CHECK` on the new table, a temporary trigger with `RAISE` and a `STRICT` target all abort, are lazy, and pass the driver and static replay. `INSERT OR ROLLBACK` itself ends the transaction only for the `CHECK` (and `RAISE(ROLLBACK)` does); otherwise the driver's `ROLLBACK` does. `abs` overflow and `json('x')` cannot name the column. The `CHECK` and `STRICT` stay in the final table.
- PostgreSQL: a non-constant erroring `ELSE` aborts, is lazy, passes the driver and static replay, and raises nothing for a `NULL` value. A constant erroring `ELSE` fails even with every row fitting. `CHECK … NOT VALID` then `VALIDATE` aborts and costs its own scan; the driver accepts it, static replay does not.

**Decided 2026-12-08 (maintainer): never fold for now.**

- Every fit guard is a separate guard scan, counted in the cost preview.
- With the corrected domains few guards remain.
- No abort form leaves a trace in the final schema (CHECK and STRICT rejected).
- Folding is an optimization to reopen on measurement.

## Decision 6 — Guard quality

A guard that rejects a legitimate fill teaches users to bypass it. False-positive testing (formatting, collations, NULL handling, numeric edge cases, every storage class a non-STRICT column may hold, per ADR 0042's findings) gets as much budget as the checks themselves, through the differential tests of [ADR 0048 Decision 9](0048-data-flow-model.md#decision-9--testing-against-the-engines).

**Differential cases (decided 2026-12-08, maintainer).**

- SQLite: date default as text; `DEFAULT 1` on BOOLEAN; literal `'0012'`; same-affinity copy; TEXT → NUMERIC copy; NOT NULL copy on an empty table, then on a filled one.
- PostgreSQL, one per added distinction: timestamp, time and interval precision; `timestamptz` → `timestamp` and `timetz` → `time`; `json` → `jsonb` with duplicate keys; `text` → `uuid`.

## Decision 7 — Cost preview

Finalize, and `generate` on its direct path, print a preview of the migration as **shapes, not numbers**, since there are no production statistics: tables rewritten, rows possibly updated (per statement: all rows, filtered, none), validation scans (guards, `SET NOT NULL`, `CHECK`, `UNIQUE` builds), index rebuilds, locks held until commit, triggers firing on filled tables.

PostgreSQL specifics:

- A full-table `UPDATE` creates a row version per **changed** row; `DROP COLUMN` is metadata-only and its space is not reclaimed until rows are rewritten. No "doubles the table" multiplier: unchanged rows cost nothing and HOT updates skip index entries. `USING` rewrites once.
- Even a metadata-only `ADD COLUMN` takes `ACCESS EXCLUSIVE`, held until commit, so reads block through the whole fill. The preview says so.
- Existing triggers fire on the fill's `UPDATE`; triggers created in contract do not.

The preview is information, not a gate. Its wording names the statement each item comes from.

**Preview shapes (decided 2026-12-08, planner, DMG-17).**

1. `DataFlow` and `StructureFlow` gain `costs?: readonly CostItem[]`, set by the dialect in `toDataFlow` from its replay state. Core reads them, never SQL. `CostItem` is one of:
   - `Rewrite { table }`: the statement writes every row of `table` anew and rebuilds its indexes. SQLite: the rebuild copy, on the table being rebuilt. PostgreSQL: `ALTER COLUMN … TYPE` (with or without `USING`) unless the change is documented as needing no rewrite, `ADD COLUMN` with a volatile default or a stored generation, `SET EXPRESSION`, and any form not documented to avoid a rewrite.
   - `Scan { table; reason: "guard" | "not null" | "check" | "unique" | "foreign key" }`: a validation scan (a generated guard, `SET NOT NULL`, an added `CHECK` that is not `NOT VALID`, a `UNIQUE` or primary key build, an added foreign key, SQLite's foreign-key check).
   - `IndexBuild { table; index }`: `CREATE INDEX`, an added primary key or `UNIQUE`.
   - `Lock { table?; mode; blocks: "reads and writes" | "writes" }`: a lock held until commit, with the dialect's mode name. Without `table`: the whole database (SQLite's write lock, on the first statement that writes). PostgreSQL reports table locks of mode `SHARE` and stronger (`ACCESS EXCLUSIVE` blocks reads and writes); data statements report none.
   - `TriggersFire { table; triggers: readonly string[] }`: the declared triggers a data statement fires on `table` at the statement (triggers created later do not fire).
2. Core's `costPreview(flows)` (`libs/core/src/cost-preview.ts`) returns `{ document?; statement; text }[]` in statement order:
   - one line per item, naming its table;
   - for each data flow that is not a guard and has no `Rewrite`, the rows it may write: `update` or `delete` with `Total` rows: every row of the target; `Filtered`: the rows matching its condition; `MayMultiply` or `Opaque`: an unmodeled selection of rows; `insert`: rows inserted into the target (from its sources when it has some); `truncate`: every row; `none`: nothing;
   - a lock only at the first statement that takes it per table (or the database) at its strongest `blocks`; a lock on a table created earlier in the same file is left out (no other session sees it before commit). The line says the lock is held until commit and lists the later statements that write that table, e.g. 'reads and writes of public.person wait until commit, through statements 5 and 6';
   - no numbers and no estimates.
3. CLI: `finalize` prints the preview of the up file after its success lines, under a heading naming the file, one line per item starting with `statement N:` (the file's statement number, 1-based). The direct `generate` path prints the same for the up file it writes. `generate` writing a draft prints none. Nothing is printed when there is no item. The preview never fails a command.
4. Case 1 (decided 2026-12-08, maintainer): a write whose verdict is the case 1 `MayNotFit` of [ADR 0048 Decision 7](0048-data-flow-model.md#decision-7--the-checks-it-enables) item 2 adds its reason line at its statement: "succeeds only if `<t>` is empty" (the reason text of encoding 2d; other row shapes read "succeeds only if no row of `<t>` is written"). Core takes it from the fit check, not from the dialect.

Reason: core reads no SQL, so the dialect, which knows rewrites, scans, locks and triggers from its replay, states them per statement; core only words and orders them. Up only: the preview describes what `apply` runs; rollback is not a planned path.

## Consequences

- Authored writes get the protection generated type changes already have; releases before this ADR lands document that they do not.
- Re-finalizing an edited migration may change its guards; the cost preview shows them.

## Rejected alternatives

- **Guards derived at apply.** The executed SQL would differ from the hashed SQL.
- **All guards before contract.** Fit guards would run long after the write that produced the bad value, on rows a later statement may have changed.
- **Lossless checks on authored conversions.** They judge intent.
- **Folding as a filter.** It drops rows instead of aborting.
