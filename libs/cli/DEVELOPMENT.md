# @uncutsql/cli — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

The `uncutsql` executable and generic schema/migration workflows. This package has
no dependency on a concrete dialect or database driver. Choose plugins through
`--dialect`, `--driver` or configuration; see the [workspace README](../../DEVELOPMENT.md).

`pnpm cli --help` runs source in this workspace. Building produces the executable
`dist/index.mjs` and the public API `dist/api.mjs` with declarations. Package exports
and `bin` switch to those built files when packed. `defineConfig` provides typed
configuration for JavaScript/TypeScript config files.

Unit tests use fixture adapters; `tests/verify.test.ts` loads the SQLite and PostgreSQL
dialects from their source. SQLite end-to-end tests live in `apps/demo`, whose manifest
explicitly declares its selected dialect and driver.

## Staged migration publication

`publishMigrationPairs` expects the caller to hold the destination writer lock.
Call `checkPublicationStage` before reading the lock or listing migrations. A retained
stage requires manual recovery. See [ADR 0041](../../docs/adr/0041-up-down-migration-files.md#publication-and-interruption).
`generate` and `finalize` (mode `finalize`) call `publishMigrationPairs`; `rebase` and `compact` call
`publishMigrationPairsOrReport`, which adds the recovery instructions to a failure that keeps the
stage. Tests: `tests/publication.test.ts`, `tests/compact.test.ts`, `tests/rebase.test.ts`.

## Drafts: `generate --draft`, `finalize`, `discard`

[ADR 0045](../../docs/adr/0045-migration-drafts-and-finalize.md) Decisions 2 to 4. All three take the
writer lock (`withMigrationDirectoryLock`). Draft names are `draftNames` (`src/migration-pair.ts`).

- `generate --draft` renders as usual, validates the pair, then writes `draft.up.sql` and
  `draft.down.sql` with exclusive create (no lock change, no ID). Finalize holds no schema file, so
  the draft's header digest and its decisions line's `after` are of the _replayed_ schema, not of the
  schema files (`recordReplayedTarget`). A diff
  that adds or changes externals is refused. Without a structural change it writes the empty draft
  (`renderEmptyDraft`, `src/workflow.ts`): the header and the dialect's empty-plan encoding in up,
  that encoding alone in down. An experimental dialect refuses instead, writing nothing: `data
  statements are not supported yet for <dialect>: a draft without a structural change has nothing
  to hold.` Without `--draft`, no change still says "No schema changes.". Every generate mode that
  writes refuses while `draft.up.sql` or `draft.down.sql` exists.
- A `migrate` answer ([ADR 0047](../../docs/adr/0047-migrate-answer-and-expand-fill-contract.md)
  Decision 1) makes `generateMigration` take the same draft path, with the same refusals, and return
  `migrated` (the `MigratedSubject`, plus `removed` or `type change`); the command prints one line per
  entry before the finalize hint, for a label `enum <schema>.<type> value "<label>" (removed,
  migrate)`. Enum label questions offer `migrate` in the prompt and in `decisions.schema.json`; enum
  type questions do not. An experimental dialect refuses, writing nothing: `data statements
  are not supported yet for <dialect>: answer the question another way`. The interactive prompt prints
  the promise of Decision 1.3 and records `migrate` on both type-change questions of a column,
  replacing an answer already given to the other one. Finalize refuses a draft whose
  fill carries nothing (step 5 below).
- `finalizeDraft(dialect, directory, review?)` (`src/draft.ts`, apart from `finalize.ts` to avoid an import cycle with `generate.ts`): both files present, header parent equal to
  the tip (otherwise `reparentDraft`, `finalize.ts`, below), `validatePairWithQuestions`, the
  answers (below), ID `tip + 1`. The lock keeps the parent lock's externals and hashes the bytes as
  published, answers included. It reads schema files only to
  [regenerate a stale draft](#stale-drafts), and never `uncutsql.decisions.json`.
- Decision flow ([ADR 0045](../../docs/adr/0045-migration-drafts-and-finalize.md) Decision 5, ADR
  0046 Decisions 4.3–4.5). `validatePairWithQuestions` runs `validateMigrationPair`, collects the
  data statements through `onDataStatement` (each file's statements once; up against the parent
  schema, down against the schema up reaches; the `rename` answers of each file's decisions line
  feed the first-write exemption) and derives the questions with core's `prepareStatementDecisions`.
  `generateMigration` runs the same function and fails with "Generator bug" on any question.
  Experimental dialects yield no question: their drafts' data statements are refused instead.
  `review` is `read` (the default: `draft.decisions.json` when present, or `--decisions <file>`,
  required), `write` (`--write-decisions` / `--merge-decisions` / `--rewrite-decisions`: writes every
  question, finalizes nothing, result `{ message }`) or `interactive` (`ask`, in
  `src/prompts/finalize.ts`: accept, or cancel to edit the draft). A pending or missing answer, an
  unknown key or a stale one fails with the questions listed (`resolveStatementDecisions`).
- Files. `draft.decisions.json` is `{ $schema, kind: "finalize", version: 1, decisions }`, one entry
  per line, entries separated by a blank line so two answered neighbours never sit on adjacent
  lines, sorted by file then key (`src/finalize-decisions.ts`, custom `serialize` around
  `decisionDocument`), schema `schemas/finalize-decisions.schema.json`. `uncutsql.decisions.json`
  carries `kind: "generate"`: written by the generate file layer (`migrationDecisionFile`), required
  on read and stripped before core (`readDecisions(selected, "generate")`). Each command refuses the
  other kind, or none, naming the file and the kind it expected; `--merge-decisions` checks the
  existing file the same way. Rebase's own file has no `kind`. Pending entries are dropped on read.
- Recording (`recordStatementDecisions`, before hashing): up's decisions line gets `statements`
  next to generate's `decisions` / `version`; down gets or updates its line 1 with the same shape,
  only when it has answers; lines use `decisionsLine` (U+2028/2029 escaped). A draft whose decisions
  line already holds `statements` is refused by `validateMigrationPair`.
- `publishMigrationPairs` mode `finalize` is `generate`'s publication, then removes the stage, then
  the three draft files. An interruption in that last step leaves a finalized migration, no stage
  and a stale draft: finalize refuses it, `discard` removes it. An interruption before the lock
  rename rolls back like `generate` and keeps the draft.
- For an experimental dialect (`dialect.experimental`), `finalizeDraft` refuses a draft holding any
  data statement of up or down: `validateMigrationPair` tells each one by file and statement
  (`onDataStatement`, through `replayChain`), and finalize fails with "data statements are not
  supported yet for <dialect>" ([ADR 0046](../../docs/adr/0046-data-statements-in-migrations.md)
  Decision 2.3). DuckDB reports each `INSERT` as a write to every table; MySQL and MariaDB parse
  none, so strict replay refuses one as unparsed. The direct `generate` path is not refused.
- `discardDraft(directory)` removes whichever draft files exist and returns their paths; the command
  prints "No draft." when there were none.
- `--ignore-draft` is a flag on `apply`, `up` and `verify`, never a config key. Without it,
  `refuseDraft(directory)` (`src/draft.ts`) fails before any database access or schema read when
  `draft.up.sql` or `draft.down.sql` exists. With it, the draft is skipped, never run.
  `draft.decisions.json` alone does not count. `down`, `rebase`, `compact` and `adopt` do not check.

Tests: `tests/finalize.test.ts` (SQLite and PostgreSQL, no database needed: finalize does not
apply), `tests/finalize-decisions.test.ts` (the decision flow through the CLI: keys across edits,
the other kind refused, a `git merge-file` of two answered copies, recorded lines and lock hash),
`tests/schemas.test.ts` (both decision schemas), `tests/publication.test.ts`.

## Static replay in `verify`

`verifyGenerated(directory, dialect, schema?)` implements
[ADR 0036](../../docs/adr/0036-script-semantics.md) Decision 7 with amendment A1.

- The lock, file name, hash, chain and tip digest checks run first; the lock's dialect must be
  `dialect.name`.
- Each migration file is one document for `dialect.parse`; the documents go through
  `combineSchemas` and `toDatabaseSchema`. Nothing else is read to compute the structure.
- `schema` is the parsed schema files. Its externals seed the replay when the dialect has
  `supportsExternals`.
- A parse failure becomes `warning` in the result, after the files before it have been
  replayed. A precondition failure fails with `ApplicationError`, located by the diagnostics'
  `document` and `statement`.
- [ADR 0053](../../docs/adr/0053-full-grammar-and-statement-outcomes.md) Decision 3.4: a failed
  replay is a `warning` instead when a `NotModelledYet` diagnostic has no diagnostic of another
  code before it, in `(document, statement)` order; one without `statement` counts as before. It
  names the first such statement and takes precedence over the warning of a later unparsed file.
  `OpaqueStatement` and `UnmatchedTransaction` are precondition failures. Strict replay and the
  externals derivation of `apply` do not make this exception.
- `uncutsql check` replays the schema files (`toDatabaseSchema`, no extra externals) and fails on
  the three statement outcome codes only: other precondition failures are left out, since one
  file of a multi-file schema may refer to its siblings. A standalone down is checked in full.
- At the tip the replayed model is compared with the lock's `database` with `diffStructures`.
- A compacted chain is replayed from the baseline file, as its first document. SQLite and
  PostgreSQL baselines, rows included, replay like any other migration.

**Breaking changes:** `verifyGenerated` requires the dialect and returns `{ count, warning? }`
instead of the count. `uncutsql verify` requires a dialect.

## Migration pair validation and strict replay

`validateMigrationPair(dialect, directory, parent, pair, generated?, onDataStatement?, checkLoss?)`
(`src/finalize.ts`) is the one
definition of a valid migration ([ADR 0045](../../docs/adr/0045-migration-drafts-and-finalize.md)
Decisions 3 and 4). `generateMigration` runs it on the rendered pair before publishing (a failure
there is reported as a generator bug); `finalize` runs it on a draft. `parent` is what
`readBaseline` returns; `pair` is the up and down text with their paths. Checks stop at the first
failure, which names the file and, for a statement, `path: statement N: message`:

1. Metadata lines: one chain header, on line 1 of up; at most one decisions line, on line 2 of up
   and line 1 of down. Extra or misplaced ones are refused naming the line numbers.
2. Strict replay of the chain (from the baseline file when compacted) and up, seeded with the
   parent lock's externals; the replayed schema's `schemaDigest` must equal the header's.
3. Up's decisions line, if any, goes through `resolveMigrationDecisions`; pending questions refuse.
4. Unless down is the unavailable record, strict replay of chain, up and down must return to the
   parent (`diffStructures`).
5. Core
   `checkDataFlows` ([ADR 0048](../../docs/adr/0048-data-flow-model.md) Decisions 7 and 8) runs on
   up (parent → replayed target, up's decisions line) and, when available, down (target → parent,
   down's line plus up's renames inverted). The flows come from `collectPairFlows`; the flows of the
   earlier files tell which columns are generated. With `checkLoss` (finalize and the direct path;
   `false` when `generate` writes a draft), the first refusal fails as
   `path: statement N <message>` and each file's risks are returned. Its harmless writes are always
   returned, and `validatePairWithQuestions` derives the questions from both; a risk at a statement that is
   not a data statement fails. Experimental dialects get no question.

**Fit checks** ([ADR 0048](../../docs/adr/0048-data-flow-model.md) Decision 7). Step 5 refuses
`NeverFits` and `AlteredLiteral` assignments. A `NULL` into `NOT NULL` that fails only on a written
row is a preview line instead. The verdict on an authored `MayNotFit` write comes from the dialect's
`fitGuard` hook, which `checkPairFlows` passes; for a dialect without one it refuses all
(`NoGuardPossible`). `NoGuardPossible` refuses as `NoFitGuard`, on rebase too. A `Guard` answer is
refused as `UnwrittenFitGuard` (ADR 0049 Decision 4: writing fit guards is deferred), so finalize adds
no statement to up. CLI tests: `tests/finalize-decisions.test.ts` (finalize, with a test-only dialect
in `tests/fixtures/unwritten-guard-dialect.ts`) and `tests/finalize-guard-refusal.test.ts`
(`checkPairFlows`).

**Cost preview** ([ADR 0049](../../docs/adr/0049-fit-guards-and-cost-preview.md) Decision 7).
`validateMigrationPair` returns core `costPreview` of the up flows of step 5; `previewLines`
(`src/commands/shared.ts`) prints it for `finalize` and the direct `generate` path. Tests:
`tests/cost-preview.test.ts`.

Strict replay is the `strict` mode of `replayChain` / `parseDocuments` (`src/chain.ts`, split from `apply.ts` so `generate` can import it without a cycle): a file
that does not parse fails with `ApplicationError` naming `file:line`; `verify` keeps the warning.

`generated` is for the direct path, which holds the schema files' schema: replays yield the
dialect's normal form, which can differ from it in representation, so the header digest is that
schema's and the replay is compared with it by `diffStructures`. The replay is seeded with its
externals, which `generate` has just confirmed. Finalize passes none: its header digest is the
replay's. Tests: `tests/finalize.test.ts`. The fixture dialects of `generate`, `compact` and
`rebase` tests must parse their own SQL, since generation replays the history strictly.

**Generated flows** ([ADR 0048](../../docs/adr/0048-data-flow-model.md) Decision 9). After
validation and the questions check, on the direct and draft paths, `generateMigration` classifies
the pair with core `classifyFlows` unless up holds a `migrate` answer:

- `collectPairFlows` (`src/data-tables.ts`) replays chain, up and down through `dialect.toDataFlow`,
  with the generated schema's externals, as validation does, and also returns the chain's flows. An unavailable down has no flows; a
  dialect without `toDataFlow` is not checked.
- Up is classified parent → target with its decisions. Down is classified target → parent with up's
  table and column renames inverted and no type-change answer.
- Any authored flow fails with `Generator bug: the migration it produced holds authored data flows,
  nothing was written. Please report it.`, then one `path: statement N` line each.

Tests: `tests/generate.test.ts`.

## Down analysis

`downContext(dialect, path, source)` (`src/down-context.ts`, exported by `src/api.ts` for the editor;
[ADR 0046](../../docs/adr/0046-data-statements-in-migrations.md) Decision 6) returns the documents
that precede a down, parsed and replayed with the lock's externals, or `{ skip }` with the reason.
It never fails. `source` is the down's text, so it can be an unsaved buffer.

- The directory is the down's own. `readBaseline` and `loadRange` apply the usual lock, listing and
  chain checks, so an edited tip down is skipped on the lock's hash. A draft follows the whole chain
  and `draft.up.sql`; without a lock, `draft.up.sql` alone.
- `downSkipReason` holds the skips that need no dialect (name, baseline, unavailable or malformed
  record), so `check` loads none for them. A blank `draft.down.sql` is analyzed.
- `check` replays the documents plus the down; they replay alone, so every failure is the down's.

**Changed messages:** the `check` skip message for a down is followed by a `Reason:` line.

Tests: `tests/down-context.test.ts`.

## Migration externals in `apply` and `down`

`applyGenerated(executor, target, directory, direction?, options?)` implements
[ADR 0038](../../docs/adr/0038-externals-at-up-and-down.md) Decisions 1 and 5.

- `options.dialect` is an effect, run only when the lock has externals; the lock's dialect must be
  its `name`. `options.onWarning` receives the warning before the driver runs.
- The chain is replayed from its first file (the baseline when compacted) through the last
  migration of the run, seeded with the lock's externals. For `down`, the tip's down SQL is one more
  document. No resulting structure is kept or compared.
- `MigrationSource.externals` (or `down.externals`) is the union of the uses of that document, one
  entry per object. `{}` means nothing is relied on.
- `onExternalUse` reports only on success, so a failing replay is run again up to the file before
  the first failing one. That file and every later one get every lock external.
- Nothing is derived without lock externals, with nothing pending, or for an unavailable down file. A dialect without `supportsExternals` gets every lock external, with a warning.

**Breaking changes:** `apply`, `up` and `down` require a dialect when the lock has externals; API
callers pass `options.dialect`.

## Waiting for the migration lock

[ADR 0039](../../docs/adr/0039-migration-lock-wait.md) Decision 5.

- `applyGenerated` passes one `ExecutionOptions` to `checkpoint` and to the run, and forwards the
  first message only to `options.onLockWait`. Without `options.onLockWait` the options are empty,
  so the driver writes to stderr itself.
- `apply`, `up` and `down` print the message to stderr with how to stop. No `SIGINT` handler is
  installed.
- `checkpoint` runs outside the migration directory lock. The lock file and dialect checks run
  under it before the call, and again after it, since `generate` may have run meanwhile; the
  migration files are loaded then.

## Kept migrations and stale drafts

[ADR 0050](../../docs/adr/0050-rebase-of-data-migrations.md) encoding i (5) and (6), which replaced
the disjoint-tables path of [ADR 0045](../../docs/adr/0045-migration-drafts-and-finalize.md).
`src/data-tables.ts` holds `collectDataUses` (strict replay with `onDataStatement`; `tolerant` parses
each file on its own, replays the parseable ones, keeps the uses of a replay that fails and returns
the `unparsed` paths, so data statements after an unparsed migration are still seen) and
`holdsDataStatements` (insert, update, delete or truncate, generated ones included).

- `checkDataStatements` (`rebase.ts`, also run by `--write-decisions`) takes the authored statements
  of each kept migration with `authoredOf`. `settleKept` runs them through `settleCarried` with
  `kept` set: concurrent and analysis, no overlap, ids and messages as for
  [carried statements](#carried-statements). The analysis checks the file in place, removing the other
  authored statements to try one alone.
- A down file that no longer replays even without its authored statements gives each of them that
  failure as its finding. A migration whose up was edited loses its down, which is not asked about.
- `editKept` applies `skip` and `retarget`. `checkKept` runs only for a migration that was asked
  about: it refuses a gained finalize question without a recorded answer, and a `checkDataFlows`
  refusal the original pair did not have (compared by file, code and column).
- Only up statements make a migration refused when it cannot be checked (no `toDataFlow`, or a branch
  chain that does not replay): generated down files hold guard inserts.
- Finalize (`reparentDraft`): a draft whose parent is in the chain but not the tip is re-parented
  when up and down hold no data statement (the chain header names the tip and the schema the up
  reaches there, then `validateMigrationPair` runs every check). Otherwise it is
  [regenerated](#stale-drafts), or refused without a schema path, `carryStatements` or `toDataFlow`.
  A guard of a generated down counts, so most drafts that add a table or column are regenerated. A
  parent not in the chain is refused.
- A stale draft that an interrupted finalize left (its parent is in the chain, and the migration
  after it is the draft's own) fails, in the replay of its up over the chain or in regeneration.

Tests: `tests/data-tables.test.ts`, `tests/rebase.test.ts`, `tests/finalize.test.ts`.

## Rebase

`rebaseGenerated(dialect, ast, directory, onto, managedSchemas?, confirmExternals?, answers?)`
(`rebase.ts`) implements [ADR 0037](../../docs/adr/0037-rebase.md) Decisions 1 to 5 and 7.

- Both directory writer locks are held from the first read to the end of publication. `--onto`
  may not be the migrations directory.
- Chains are compared from the higher of the two compacted baseline IDs; the hash there is
  `baseline.checkpoint`, which covers the compacted prefix through the parent chain.
- The target is replayed alone first, then with the branch's own files (`replayDocuments`,
  shared with `verify`), then once per earlier own migration for its header digest. The target
  lock's schema is not compared, and a target file that `verify` only warns about (a statement
  that does not parse, such as in some SQLite baselines) stops rebase.
- A branch file that does not parse stops the replay there; statement failures before it are
  reported first. Only the first such file gets a parse decision, since later ones are not reached.
- When the target is a prefix of the branch, or the branch has no own migration, a failed final
  check makes no decision; a prefix target makes no parse decision either.
- Copied files are written from their strictly decoded text, so their bytes do not change.
  Pairs already identical in the directory are not rewritten; a pair with one changed file is
  published whole. Without own migrations the target lock's text is written as is.
- Publication is the `rebase` mode of [staged publication](#staged-migration-publication).
- `RebaseResult.lockPath` is absent when the target is a prefix of the branch. `edited` lists the
  migrations that decisions changed, `kept` the others.

### Rebase decisions

`rebase-decisions.ts` holds the document (`schemas/rebase.schema.json`): its decoder and the rule
for the answers a merge keeps (same id; a `retarget` only while the failure, or a finding of an
`analysis` decision, is `Undeclared<Kind>`).

- One decision per failing statement, with its first diagnostic. Statements are answered in chain
  order and each answer is applied through `editStatements` to the original file before the next
  replay, so a statement has a decision when it fails with the earlier answers applied. A failure
  that an earlier answer causes or reveals gets a new decision.
- `prepareRebaseDecisions(…, previous?)` returns the document, all pending or with the answers of
  `previous`. Here an answer that the dialect refuses is kept and has no effect.
- With a decision file or `ask`, a refused answer, a retargeted statement that still fails or a
  `from` that is not a branch migration stops rebase. Without `editStatements`, the prompt offers
  only Regenerate.
- A file is read only with `--decisions`; the default `uncutsql.rebase.json` is where the writer
  modes write when no path is given.
- A `regenerate` ends the replay before its migration. Pending decisions of the replaced
  migrations are not listed; a file that still has decisions for statements no longer reached is
  refreshed with `--merge-decisions`.
- The final decision (id `final`, code `FinalCheck`, no `migration` or `statement`) is made once
  every earlier failure is answered. The parse decision has id `<sha256>/parse`, code
  `ParseError` and no `statement`.
- `migration` is written when a `regenerate` has migration questions and nothing before it is
  pending; a merge keeps its answers with `mergeMigrationDecisions`. So after choosing
  `regenerate`, `--merge-decisions` adds the questions. `ask` callers also pass `askMigration`.
- The generated migration comes from `renderMigrationFile`, both sides through `normalizeSchema`,
  and is replayed once more against the schema sources before publication. When the normal forms
  do not differ and nothing is [carried](#carried-statements), the replaced migrations are removed
  and nothing is generated (`RebaseResult.regenerated` has no `to`).
- H1 (ADR 0037 Decision 5) was false for MySQL and MariaDB: their normal form sorted `CHECK`s and
  foreign keys before the primary key, an order lowering refused. With the primary key first,
  lowering accepts the normal forms of every dialect's schema fixtures and equivalence and
  difference pairs that it accepts raw (SQLite, PostgreSQL, MySQL, MariaDB, DuckDB; D1 and libSQL
  use SQLite's). The MySQL and MariaDB conformance tests keep the schema fixtures writable.
- An edited migration's down file records why rollback is unavailable (ADR 0037 Decision 3 item 5),
  with statement numbers of the original file. Skipping every statement leaves a migration without
  statements.
- Questions about [carried statements](#carried-statements) have ids
  `<sha256>/<up|down>/<statement key>/<kind>`, with the key of the branch's original file, and carry
  `migration` (the up file name) and `statement`. Kinds: `concurrent` (code `Concurrent`;
  `pending`, `keep` or `skip`), `overlap` (code `Overlap`; `pending`, `keep_carried` or
  `keep_regenerated`) and `analysis` (code `Analysis`; also `retarget`). The document does
  not hold the findings, so the schema and decoder accept `retarget` on any `analysis` decision and
  rebase refuses it without an `Undeclared<Kind>` finding.
- `writeDecisions` and `decisionDocument` (`decision-file.ts`) take the document's merge function,
  schema file and closing message (`DecisionFile`).

### Carried statements

[ADR 0050](../../docs/adr/0050-rebase-of-data-migrations.md) Decisions 1c and 5.1, for dialects with
`carryStatements` and `toDataFlow` (SQLite, PostgreSQL).

- `authoredOf` classifies each replaced migration on the branch's original chain, from the original
  files, so statement numbers are the original ones even when `skip` or `retarget` edited the file.
  Up statements are taken from the edited text, down statements from the original down.
- With anything to carry, the plan has `carry`, and a migration is generated even without a
  structural change. An unavailable regenerated down takes no statements; they are not listed in
  `RebaseResult.regenerated.carried`.
- `checkCarried` runs `validatePairWithQuestions` over the target and kept migrations (the
  `chain` of `ParentState`), then records the carried finalize answers whose file and statement key
  have a question. A refusal or an unanswered question stops rebase.
- A data statement whose migration cannot be classified (the branch's own chain does not parse or
  replay up to it) stops `regenerate`. A replaced migration that does not parse itself is dropped
  with the parse decision that chose `regenerate`.
- `settleCarried` repeats the concurrent, overlap and analysis passes, in that order (Decisions 2
  and 3, encodings e to i), until none asks. Concurrent: each carried data statement's flows, taken from the branch's original chain, against
  the data flows of every target migration after the fork (`overlappingWrites`, `readsAfterWrite`).
  Down statements are asked even when the regenerated down turns out unavailable. `skip` removes the
  statement and its finalize answers; `checkCarried` then runs even when nothing is left to carry.
- A statement that an earlier `retarget` edited is compared by its original names.
- A generated statement classified authored is carried and asked like any other.
- Analysis (`rebase-carried.ts`), data statements only: the findings of `authoredOf` (original
  parent) against those in the regenerated pair. A finding is a `checkDataFlows` refusal (code and
  column) or the finalize question without its statement number and print; risks have no code. Each
  statement is first carried alone, to find those that do not replay (their finding is the replay
  diagnostic); the others are then checked together.
- A removed finding asks too: a fill appended after a SQLite rebuild overwrote its column, and at the
  fill point the column is new.
- The pair is analyzed only once it renders. Until the migration decisions are answered there is no
  `analysis` question, and writing the migration reports the error.
- Retyped columns: a column the statement reads or writes whose type differs between its original
  place and its new one is an added finding (`retypedColumns`, core). `statementAt` replays each
  place, cutting the file there with `editStatements`; a dialect without it is not compared.
- Overlap: a statement with a `structuralKey` over its original file is never carried at the fill
  point. `keep_carried` carries it in place of the regenerated statement with the same key; without
  one, rebase fails. Two statements kept for one step fail too. Any other statement is compared with
  the regenerated file's data statements that write (`overlappingWrites`); `keep_carried` removes
  those. No rebase reaches this last case today: the generators write data only into rebuild
  temporary tables, so only its mechanics are tested.
- A column conversion is no data statement: its key hashes the dialect's `format` of the statement
  alone.
- A conversion with no regenerated step whose column that file's line answers `migrate`
  (`answersMigrate`) replaces the column's group (encoding i (7)): the statements `tableStatements`
  finds from flows. It is written in place of the first one after the fill point, else the last; the
  rest are `removed`. The group's comment lines stay.
  - Rebase fails without a question when the file's schema diff changes anything else on the table
    (`otherChange`). Core does not know what a view reads, so any changed view counts.
  - Kept in up, the regenerated down plans the reverse change without `migrate`
    (`renderMigrationFile`'s `plain`): the dialect's conversion, with `guard` and `accept_failure` on
    down's line where the reverse change is not lossless. Rebase fails if that leaves no down. All up
    files are matched before any down.
  - A down's own carried conversion then replaces that plain step, and is refused by down's checks
    unless it is the expected conversion.
  - `checkDataFlows` counts a conversion of a column answered `migrate` as its fill.

Tests: `tests/rebase.test.ts`, `tests/schemas.test.ts`.

### Stale drafts

[ADR 0050](../../docs/adr/0050-rebase-of-data-migrations.md) Decision 5.2 and encodings h and i (6):
`regenerateDraft` (`src/stale-draft.ts`), called by `reparentDraft` for data statements. It uses
rebase's `authoredOf`, `regeneration` and `settleCarried`, and returns a pair that `finalizeDraft`
checks, asks about and publishes as any draft; the draft files are untouched until publication.

- The schema sources are the `desired` effect of `finalizeDraft`, which the command builds from the
  configured `schema` path (none, or `-`: no regeneration).
- The up line's answers are revalidated with the new `before` and `after` snapshots. Down's line is
  generated afresh.
- `settleCarried` gets no answers, so every `concurrent`, `overlap` or `analysis` question is a
  refusal.
- The header digest and the line's `after` are of the replayed schema, and its `before` is the parent
  lock's (`recordReplayedTarget`). The replay keeps the parent lock's externals.
- No change and nothing to carry is refused, as `regenerate` writes no migration then.

Tests: `tests/finalize.test.ts`.

## Initialize a project

Run `uncutsql init` from the project directory. The wizard lists available configs
there, including the `uncutsql` section in `package.json`, standard config filenames,
and named JSON files with UncutSQL settings. Choose a config or enter a custom
filename. If none are found, the filename prompt defaults to `uncutsql.config.json`.
You can also supply the filename directly, for example
`uncutsql init --config db/reporting.json`. Use the same `--config` option on
subsequent commands. Paths entered in the wizard resolve beside the chosen config.

Use the arrow keys and Enter to select an official
plugin, **Custom module…** to enter a package name or path, or **Configure later** to skip.
With piped input, enter a choice number, a custom module, or a blank line. Choosing `@uncutsql/sqlite`
offers its matching driver, `@uncutsql/sqlite-driver`. With a custom dialect, the
wizard lists all official drivers. Press Enter to accept a suggested path, then enter `y` to create the files shown. Install the selected
dialect and driver packages in your project to use them.

For a new project the defaults are `uncutsql.config.json`, an empty
`schema.uncut.sql`, and a `migrations` directory. To start with a multipart
schema, enter a directory path ending in `/`. Init reuses discovered configuration
(including `package.json` and JS/TS configs) or an existing file selected with
`--config`. It preserves existing declarations and migrations. Init prompts for missing
plugins and schema paths, then saves the confirmed settings in the selected config.
Every run shows the config file, dialect, driver, schema, migrations, and confirmation
steps. Values already supplied by config or flags are displayed with their source.
For a missing migrations directory, the suggested path is `migrations`.
Use `--migrations <directory>` to override a configured path.

## Start tracking an existing SQLite database

With the SQLite dialect and driver configured, start a fresh migration directory
from a populated database with these commands.

```sh
uncutsql extract app.sqlite schema/
uncutsql generate schema/ migrations
uncutsql adopt app.sqlite 1 migrations
```

Each table gets a `*.uncut.sql` file containing its indexes and triggers.
Views get their own files. To write one file, use a destination such as
`schema.sql`. To print SQL, use `-`. Omitting the destination uses the configured
schema path or stdout. Extraction reads schema declarations only.

In a directory destination, a part is written to its `path` (or `[name]`) as
`segment/…/stem.uncut.sql`. A segment's stem is the lowercased name when it
matches `[a-zA-Z0-9_-]{1,120}` and is not a Windows device name, otherwise `~`
and the SHA-256 of the exact name. When different names below one directory give
the same stem (`Users` and `users`), all of them are written as hashes, so the
layout depends only on the set of names. Files and directories are compared
separately. A failed write removes the files and directories it created. With
omissions, the CLI writes only under `--allow-omissions`. Stdout holds only SQL:
omissions and driver notes go to stderr. The success message suggests `adopt`
only when the driver implements it.

If you already have migrations and the database matches migration 2, run
`uncutsql adopt app.sqlite 2 migrations` directly. Adoption checks the migration
chain, replays the selected prefix in memory, and compares its schema with the
live database. A match records the prefix in one transaction. A mismatch leaves
the database untouched. Verification covers schema structure. For migrations
with data changes, confirm separately that the existing rows reflect those changes.

Data statements (ADR 0046 Decision 7): without `--confirm-data`, `adopt` loads the configured
dialect (so a project without one fails here) and refuses for the files `filesToConfirm`
(`src/data-tables.ts`) returns. With `toDataFlow`, a file counts when `classifyFlows` finds an
authored data flow or conversion in its up, read between the replays before and after it with its
decisions line; the range is parsed and its flows collected once, and only files with something to
classify replay those two prefixes. Without `toDataFlow`, any `insert`, `update`, `delete` or
`truncate` use counts. With the flag it skips the dialect and the replay (`dataDialect` is undefined
in `adoptGenerated`).

Run `uncutsql apply app.sqlite migrations` to apply later migrations.

`adopt` and `compact` pass the driver a `ReplayOptions`: `externals` from the lock's database,
whatever N is, and `replayDatabase` from `--replay-database <url>`. Absent values are omitted. There
is no configuration key for the URL: it depends on the environment and can carry credentials, while
`uncutsql.config.json` is committed. Drivers that replay in memory ignore both.

## Confirmation of externals

[ADR 0036](../../docs/adr/0036-script-semantics.md) amendment A3 to A5.

- `generateMigration(dialect, ast, directory, decisions?, managedSchemas?, confirmExternals?)`
  calls `confirmExternals` with core's `changedExternals(lock externals, desired externals)`, only
  when a migration is about to be written. It runs under the writer lock, so the confirmed list is
  the one written. Without the callback, or when it returns `false`, it fails with
  `GenerationError` and publishes nothing. Breaking: API callers that add or change externals must
  pass it.
- `--interactive` uses one conversation for the decisions and the confirmation, because a second
  reader on piped stdin would lose buffered answers. End of input declines.
- `extract` parses the extracted parts with the configured dialect to decide whether to print its
  note. Any failure there only omits the note.

## Review migration decisions

Migration generation stops when columns or tables are removed until their intent
is resolved. Use `decisions before.sql after.sql` to print the review JSON, or:

```sh
uncutsql migration before.sql after.sql --write-decisions choices.json
# Review each pending resolution.
uncutsql migration before.sql after.sql --decisions choices.json
```

Each generated resolution starts as an object:

```json
{ "action": "pending" }
```

Choose `drop_if_empty` to require an empty table or an all-NULL column, or `drop`
to allow removal with data. For a table or column rename, choose `rename` and set `target`
to a name from `candidates`. After selecting a table rename, run
`--merge-decisions` to reveal any column questions for the selected pair. Pending
actions stop migration generation until reviewed. The schema declares the action
choices together so editors can suggest `rename` before its target is filled in.

For a saved generation baseline:

```sh
uncutsql generate desired.sql migrations --write-decisions choices.json
# Edit the resolution fields, then generate the concrete SQL for review.
uncutsql generate desired.sql migrations --decisions choices.json
uncutsql apply app.sqlite migrations
```

Run `uncutsql generate desired.sql migrations --interactive` to answer removal and
rename questions in the terminal. A table rename can lead to further questions
about its columns. Use the arrow keys and Enter to choose, or Ctrl+C to cancel.
When piping answers, enter one choice number per line or `q` to cancel. This mode reads answers from stdin, so use a schema
file or directory. It skips configured and default decision files.

Comparison, generation and rebase regeneration pass `Dialect.typeChange` to core when preparing,
merging and resolving reviews. Type-change prompts preselect `guard` for loss and `accept_failure`
for conversion failure. Choosing fallback opens a JSON text prompt and repeats it until the dialect
accepts the literal. Rebase preserves the resolved `-- uncutsql-decisions:` comment verbatim for
retained migrations.

Both `generate` and `migration` accept one decision-file option per invocation.

| Flag                         | Behavior                                                                                                                                                                                     |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--write-decisions [file]`   | Create a fresh review. If the file already exists, show the merge and rewrite options.                                                                                                       |
| `--merge-decisions [file]`   | Refresh the review, keeping answers for matching table and column removals. A rename whose target disappeared becomes pending. Obsolete questions disappear and new questions start pending. |
| `--rewrite-decisions [file]` | Replace the review with fresh questions, all pending.                                                                                                                                        |
| `--decisions <file>`         | Read the reviewed answers and generate SQL.                                                                                                                                                  |

All three preparation flags can create the file when it is missing. They leave
migration files and the lock untouched. Merge validates the previous review
before replacing it. Generation checks the refreshed snapshots against the current schemas.

Validated choices and their snapshots are embedded as one JSON line comment in
the generated SQL. That comment is covered by the existing migration hash and
atomic SQL/lock publication. Apply executes the reviewed script without resolving
intent again. No dialect or driver dependency was added to the CLI.

Drop-column questions of `generate` end with the generated columns that read the column
(ADR 0047 Decision 5). `reviewGeneratedDecisions` gets them by folding the parent chain's
data flows with core's `generatedColumns`, only when the dialect has `toDataFlow` and the diff
removes a column, or has a removed and an added table (a possible rename). Merging rebuilds the
questions, so `--merge-decisions` and the prompt pass the same map again. The `decisions`,
`migration` and `rebase` reviews do not carry the sentence.

Public API: `prepareGeneratedDecisions(dialect, ast, directory)` prepares a review
against the locked saved baseline. `generateMigration` and `renderMigration`
accept an optional decision document as their final argument.

## Keep schema paths in project config

In `uncutsql.config.ts`, use the exported helper for editor completion.

```ts
import { defineConfig } from "@uncutsql/cli";

export default defineConfig({
  dialect: "@uncutsql/sqlite",
  driver: "@uncutsql/sqlite-driver",
  schema: "./db/schema",
  migrations: "./db/migrations",
  decisions: "./db/decisions.json",
});
```

Put declarations in files such as `db/schema/users.uncut.sql` and
`db/schema/blog/posts.uncut.sql`. Then run `uncutsql check`, `uncutsql format`,
`uncutsql generate`, or `uncutsql apply app.sqlite`. JSON config accepts the same keys.
Configured paths resolve from the config file. Positional paths resolve from the
working directory and override the corresponding settings. Use `--config path`
to select a project from another directory.

Every schema argument, including either side of a diff, accepts a single file or
a directory. Directories include regular `*.uncut.sql` files recursively in sorted
path order. Each file contains complete statements and can omit its final semicolon.
An empty directory produces an error. Use an empty SQL file to express an empty schema.
Use an explicit `-` to read stdin when a project schema is configured.

## Managed schemas

`managedSchemas` ([ADR 0024](../../docs/adr/0024-postgresql-managed-scope-and-external-objects.md),
Decision 1) is structurally shape-checked (a list of nonempty, unique names) by
`validateManagedSchemas` in `src/shared-config.ts`. The default `resolveConfig` is validated: when
the list is defined it loads the selected dialect plugin and runs `checkManagedSchemas`, which
refuses the key without `Dialect.supportsManagedSchemas` and checks the dialect-required shape
against `Dialect.managedSchemaRules` (nonempty only when the dialect predefines names, and
including every predefined name). Resolving a defined list therefore executes plugin code and can
fail with the loader's `PluginError` — including when no dialect is selected — alongside
`ConfigurationError`; without a list no plugin runs. `resolveStructuralConfig` resolves
structurally only: it loads no plugins (JavaScript and TypeScript configuration files may still be
imported), and malformed structural lists still fail early. Init (`src/prompts/init.ts`) and
editor discovery use it on purpose.
`configValidationCapability = 1` (exported from `src/config.ts` and `src/api.ts`) marks the atomic
capability — structural resolution, validated default, rules-aware `loadDialectModule` — that
editors gate workspace installations on before calling any configuration API. Commands load
dialects through `loadConfiguredDialect` as before. `toDesiredSchema` runs core `checkManagedScope`
with the dialect's rules on the project's schema for `generate` (including decision preparation),
`diff <schema>` and `codegen`. Comparisons of two explicit paths are not checked. The dialect,
driver and language service never receive the list.

`generateMigration`, `prepareGeneratedDecisions` and `compareGeneratedSchema` take the list as an
optional last argument.

## Configure mapper profiles and generators

Use `mappers` to name reusable application profiles and `generators` to name
generator instances. Each profile specifies a `plugin`. Each generator specifies
a `plugin`, the name of a configured `mapper` profile, and an `output` directory.
Both accept an optional `options` value that the plugin decodes. Module specifiers
follow the same rules as `dialect`, and output paths resolve from the config file.
These settings work in JSON, JavaScript and TypeScript configs and in the
`uncutsql` section of `package.json`. A schema-only project can configure its
dialect, schema, profiles and generators without setting `driver` or `migrations`.

Run `uncutsql codegen` for all configured instances or `uncutsql codegen <generator>`
to select one by name. Use `--schema -` to read SQL from stdin. The command reports diagnostics on stderr and writes changed artifacts after
checking every destination. Each generated file starts with the ownership line
`// Generated by UncutSQL. Do not edit.`. Existing unowned files, inputs,
migration locations, symlinks and colliding output paths produce errors.
Publication is atomic per file. An I/O failure lists written and pending paths.
Stale files remain available for manual review.

Use `uncutsql codegen --check` in CI to compare exact bytes without writing.
Missing or changed files exit 1 and appear on stderr alongside any warnings.

The public `generateCode(options?, cwd?, stdin?)` API returns an Effect.
Set `options.generator` to select one instance by name, or omit it to run all
configured instances. The result contains an `outputs` entry for each instance
with its resolved output directory and relative text artifacts, plus structured
diagnostics. The API returns artifacts in memory for the caller to use.

The CLI checks selected generator contracts before reading the schema. After
semantic resolution it calls core's `mapProfiles` on first use of each profile
and `generate` for each selected generator in configuration order. The CLI API
re-exports both core functions.

### Editor API

Editors resolve configurations with `resolveStructuralConfig` (structural only, no plugin
execution; JavaScript and TypeScript configuration files may still be imported, and malformed
structural lists still fail early) and gate workspace installations on
`configValidationCapability === 1` plus a
`resolveStructuralConfig` function before calling any configuration API. The default
`resolveConfig` is validated: with a defined `managedSchemas` list it executes the selected
dialect plugin and can fail with `PluginError` as well as `ConfigurationError`.

**Release note.** The validated default must not ship as a patch release. An older extension
bundled with CLI 0.14.0 accepts an in-range 0.14.1 workspace install, and a patch carrying the
new default could make that extension's configuration resolution fail before its former
fallback. Ship the change through the repository's breaking/minor release path with a
coordinated extension and bundled-CLI update, and run the extension-host GUI checks before
release.

`loadDialectModule` takes the resolved configuration and its dialect selection.
It loads the named language service alongside the validated dialect. An import
or invalid language-service export fails the load. A dialect validation failure
(including a managed-schema refusal under the dialect's rules) returns
`dialectError` alongside the available language service.

`pluginPackage(selection)` resolves a selection with the loaders' `moduleUrl`. A
`file:` URL or path gives `{ path }`, relative to `selection.directory`. A bare
specifier gives `{ name, version, manifest }` from the nearest `package.json`
above the resolved file whose `name` is the specifier's package (subpath
dropped). Failure is a `PluginError`.

Use `combineSchemaParts` with that dialect's parsed documents in discovery order
(and their paths, which a load-order cycle message names), then `resolveConfiguredSchema` with the configured `managedSchemas`. Codegen uses
the same steps. Use `loadMapper` with each profile's resolved plugin selection
before calling `mapProfiles`.

A schema directory loads in dependency order (ADR 0062): `orderSchemaParts(dialect, parts,
paths?)` in `src/schema-input.ts` returns the permutation from core's `orderSchemaDocuments`, or
fails with an `InputError` for `SchemaFileCycle`. `readSchemaDocuments` reorders parts and files
together and `combineSchemaParts` orders before combining. Stdin and a single file are never
reordered. Migrations (`replayDocuments`, `partFlows`) are never ordered, and `combineSchemas`
stays the plain concatenation.

**Breaking changes:** `loadLanguageService` is removed; `loadDialectModule` replaces it. The CLI
re-exports core's `mapProfiles` and `generate` instead of keeping its own codegen internals.

**The API is the extension's contract.** `src/api.ts` is the only surface the VS Code
extension uses (ADR 0044, Decision 4). It re-exports the core functions the extension
calls (`completionCandidates`, `declarationAt`, `definitions`, `referenceAt`,
`referencesTo`, `renameSiteAt`, `renameSpans`) and `runPromise`, this package's own
`Effect.runPromise`, so an installation's Effects run on its effect runtime. A function
the extension starts to call is re-exported here, and a removed or changed export breaks
the extension's supported range.

## Diff the edited schema against its lock

`uncutsql diff` compares the configured schema with the saved database model in
`<migrations>/uncutsql.lock.json`. Edit the schema file or directory directly, review
the diff, then run `uncutsql generate` to publish the migration and update the lock.
A missing baseline means an empty schema; existing migration history and hashes
are checked before comparison. Diff never creates migration files or directories.

```sh
uncutsql                              # read-only diff using discovered config
uncutsql --config ./db/settings.json   # read-only diff using this config
uncutsql diff --schema ./db/schema --migrations ./db/migrations --dialect @uncutsql/sqlite
uncutsql diff ./db/schema              # override the configured schema
uncutsql diff before.sql after.sql     # explicit two-schema comparison
```

Discovery checks the working directory: `package.json`'s `uncutsql` property first,
then `.uncutsqlrc.json` and `.uncutsqlrc.jsonc`, then `uncutsql.config` with extensions
`.json`, `.jsonc`, `.js`, `.cjs`, `.mjs`, `.ts`, `.cts`, `.mts`, in that order. It does not search parent
directories or guess schema paths. With no configured or explicit schema, a bare
invocation returns a usage error. Migration output defaults to `./migrations`.

`--schema` and `--migrations` override config and resolve from the working directory.
Positional paths take precedence over those flags. `--dialect` and `--driver` also
override config. Database application always requires `apply` and an explicit target.

## Default decision file

`migration` and `generate` automatically read `decisions` from config. The default
is `uncutsql.decisions.json` beside the config, or in the working directory when
no config is found. An absent default is ignored; an absent explicitly configured
file or `--decisions` path is an error. Malformed and stale files fail validation.
Other commands do not read this file.

```sh
uncutsql generate --write-decisions  # create the configured/default review file
# Edit its resolution fields.
uncutsql generate                    # load the answers automatically
```

Each preparation flag accepts an optional output path. Explicit paths resolve
from the working directory. Configured paths resolve from the config directory.

## JSON schemas

JSON config and decision files support an optional `$schema` property for editor
completion and validation. The CLI package includes and exports these schemas:

- `@uncutsql/cli/schemas/config.schema.json`
- `@uncutsql/cli/schemas/decisions.schema.json`
- `@uncutsql/cli/schemas/rebase.schema.json`

For example, in a project's `uncutsql.config.json`:

```json
{
  "$schema": "./node_modules/@uncutsql/cli/schemas/config.schema.json",
  "dialect": "@uncutsql/sqlite",
  "schema": "./db/schema",
  "migrations": "./db/migrations"
}
```

Generated decisions include `$schema` automatically. The CLI looks for the schema
in an ancestor’s `node_modules`, falling back to the working directory’s
`node_modules`, and writes a path relative to the decision file. The `decisions`
command uses the working directory for its JSON output. Schema paths in config
resolve relative to the JSON file; adjust the path for files in subdirectories. In this repository, the schemas live in
[`schemas`](schemas).

### JSONC

Every JSON file a person may write that the CLI reads (configuration, `package.json`, plugin
manifests, decision files, answers typed at a prompt) goes through [`src/json.ts`](src/json.ts):
jsonc-parser parses it, comments and trailing commas are allowed, and the first parse error is
refused with its line and column. Values are built like `JSON.parse` builds them (own
`__proto__` properties, last duplicate key wins), and decision files keep the exact-number check.
Files the CLI writes for itself (the lock, decisions lines in migrations, driver history) stay
strict JSON.

`init` edits a JSON configuration with jsonc-parser's `modify`, so comments and layout stay. A
decision file rewritten by `--merge-decisions` keeps its comments through `keepComments`: the
new document is rendered as usual, then laid over the previous text. Object members are matched
by name and array entries by the decision file's identity (`id`; `file` and `key` for finalize),
so a comment moves with its entry when entries are reordered. A comment on the line of a value
belongs to that value, comments on the lines above an entry belong to that entry, and comments
inside or attached to a removed entry go with it. New entries take the fresh rendering's layout.
The result is parsed again and compared with the new document; if they differ, nothing is
written. A file without comments is written exactly as before. `modify` is not used for decision
files: removing an array element with it also removes the comments above the next one, and
inserting one reformats its neighbour.

The decisions schema covers snapshots (including virtual tables) and the resolutions for removal,
rename, virtual table and type-change questions. `copy` and `rebuild` are valid only in an entry
with `answers`, the virtual table actions that question offers; the CLI checks that the chosen
action is listed there. The CLI also checks snapshot freshness, decision identities, rename
candidates, duplicate targets and whether fallback literals fit.
The generated `uncutsql.lock.json` is managed by the CLI and has no editor schema.

## Migration file headers

Each migration has a numbered `.up.sql` and `.down.sql` file. Compacted pairs use the
`baseline-` prefix. The up file begins with `-- uncutsql-chain v1 <parent> <schema-sha256>`,
followed by the optional `-- uncutsql-decisions: <JSON>` line and the encoded up SQL.
The down file contains the dialect's exact output or one `-- uncutsql-down unavailable: <reason>` line ending in LF.
A down may instead start with one `-- uncutsql-decisions: <JSON>` line, which `parseDown` returns as `decisions`; the whole text stays the executed SQL. An unavailable record never has one.

Down's line ([ADR 0047](../../docs/adr/0047-migrate-answer-and-expand-fill-contract.md#decision-6--down)):
`{"decisions":[{id, table|enum, column?|value?, kind?, resolution}],"version":1}`, plus finalize's
`statements`. `renderMigrationFile` writes it (`prepareDownDecisions`) only when up holds a `migrate`
answer and down is not the unavailable record. `validateMigrationPair` validates any down line
(`resolveDownDecisions`), failing as `<down path>: line 1: <message>`; the checks on down's net flow
use the validated entries and up's renames inverted.

Drafts use the fixed names `draft.up.sql`, `draft.down.sql` and `draft.decisions.json` (`draftNames` in `src/migration-pair.ts`). Listing ignores them, so they never take a migration ID.

Lock format 3 records the core pair digest in `lastMigrationSha256`. The same digest links the
next up header and the database history. A baseline records its own pair digest in `baseline.sha256`
and retains the original tip's pair digest in `baseline.checkpoint`.

## Roadmap

- [x] Schema-only codegen, file publication and CI check mode. See the [code generation milestones](../../docs/roadmaps/codegen.md).

- [x] Bound concurrent migration-file reads during apply.
- [x] Reconcile the decision-review documentation with verified behavior.
- [x] Verify diff, lock-backed generation, apply and drift checks for schemas containing views.
- [x] Generate and apply trigger migrations and report live trigger drift.

See the [workspace roadmap](../../docs/roadmaps/workspace.md) for cross-project sequencing.
