# ADR 0045 — Migration drafts and finalize

**Accepted (2026-12-07).** This ADR decides how a migration whose SQL the author must edit is written, edited, checked and turned into history: the draft pair, the `finalize` command and the rules every other command follows while a draft exists. It is the first of six ADRs for data migrations ([0046](0046-data-statements-in-migrations.md) data statements, [0047](0047-migrate-answer-and-expand-fill-contract.md) the "migrate" answer, [0048](0048-data-flow-model.md) the data flow model, [0049](0049-fit-guards-and-cost-preview.md) fit guards, [0050](0050-rebase-of-data-migrations.md) rebase). The [data migrations roadmap](../roadmaps/data-migrations.md) tracks implementation. Paths are relative to the repository root and refer to `roadmap/data-migrations` at `69c426e9`.

## Context

UncutSQL migrates structure. Users also need data transforms tied to a schema change (type cast, resize, column split or join, filling a new `NOT NULL` column, remapping a removed enum value, table split or merge) and free-standing data changes (backfill, reference or seed data, cleanup before adding a `UNIQUE`). None of them can be written into a migration today:

- the lock pins the tip migration's pair checksum ([ADR 0041](0041-up-down-migration-files.md#checksum-and-execution)), so a migration must not be edited after `generate`;
- `generate` writes nothing when the structure did not change (`libs/cli/src/generate.ts:162`), so a data-only migration cannot exist;
- the PostgreSQL driver's allowlist rejects DML except the guard forms (`libs/postgresql-driver/src/script.ts:158-191`).

What already exists and this ADR builds on:

| Fact                                                                                                                                              | Where                                                                      | Consequence                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Pairs are `NNNNNN.up.sql` + `NNNNNN.down.sql`; baselines `baseline-NNNNNN.*`                                                                      | `pairNames`, `listMigrationPairs` in `libs/cli/src/migration-pair.ts`      | Finalize is a rename of the pair plus the lock write.                                                                                         |
| Listing matches only `/^(baseline-)?([0-9]+)\.(up\|down)\.sql$/` (`migration-pair.ts:52`); ADR 0041 reserves `NNNNNN-draft.*`                     | same                                                                       | `draft.up.sql` and `draft.down.sql` are already ignored by every reader. ADR 0041's reserved names are amended below.                         |
| Up starts with `-- uncutsql-chain v1 <parent> <schema-hash>`, then the optional `-- uncutsql-decisions:` line                                     | `renderUp`, `libs/cli/src/workflow.ts:84-90`                               | A draft carries its parent, so finalize detects a stale draft.                                                                                |
| Down is the encoder's output verbatim, no CLI header; an impossible down is exactly `-- uncutsql-down unavailable: <reason>\n`                    | `unavailableDown`, `parseDown` in `migration-pair.ts:128-150`              | Amended below: down gets its own decisions line.                                                                                              |
| Pair checksum covers every byte of both files                                                                                                     | `hashMigrationPair` in `libs/core`                                         | Anything finalize writes into the files is written **before** hashing.                                                                        |
| Staged publication through `.uncutsql-publication`, exclusive links, lock renamed last                                                            | `publishMigrationPairs` in `libs/cli/src/publication.ts`                   | Finalize reuses it.                                                                                                                           |
| Static replay stops at the first file that does not parse and returns a **warning**                                                               | `parseDocuments`, `replayChain` in `libs/cli/src/apply.ts:183-230`         | Finalize needs a strict variant.                                                                                                              |
| `check` and the editor skip any `*.down.sql`                                                                                                      | `libs/cli/src/schema-input.ts:60`, `apps/vscode/src/extension.ts:108`      | `draft.down.sql` gets no diagnostics until down analysis lands ([ADR 0046](0046-data-statements-in-migrations.md#decision-6--down-analysis)). |
| Decisions flow: `--interactive`, `--decisions`, `--write-decisions`, `--merge-decisions`, `--rewrite-decisions`; pending answers stop the command | `libs/cli/src/commands/decision-flags.ts`, `libs/cli/src/decision-file.ts` | Finalize uses the same flag family.                                                                                                           |
| Rebase keeps migrations byte for byte and edits statements on failure (`skip`, `retarget`, `regenerate`)                                          | [ADR 0037](0037-rebase.md)                                                 | A migration holding authored data statements needs the stricter rules of Decision 7 and [ADR 0050](0050-rebase-of-data-migrations.md).        |

## Principles

These hold for all six data-migration ADRs.

1. **SQL is the source of truth.** The tool understands migrations by replaying their SQL. The only comment lines that carry information are the chain header, the decisions lines and the unavailable-down record. No side metadata: nothing marks a fill slot or records which statements were generated.
2. **One SQL language** ([ADR 0036](0036-script-semantics.md)). A migration's data statements are ordinary statements of the data class: parsed, name-checked, without structural effect.
3. **No guessing.** Removals, renames and destructive writes are never assumed fine: the user answers a question, or the tool proves it.
4. **Protect data from the DBMS: fit, not intent.** A migration never relies on the engine's silent coercion. Every value written, the author's included, must fit its target column: proven, guarded (abort before damage), or asked about. A `-- WARNING:` comment is not protection. UncutSQL does not judge what values mean: `first_name = full_name, last_name = full_name` fits and is the author's bug. [ADR 0042](0042-type-change-guards.md) applied this principle to generated type changes.

## Decision 1 — The model

When a migration needs authored SQL, `generate` writes a **draft pair**, `draft.up.sql` and `draft.down.sql`, instead of the final migration. The author edits both files freely: adds data statements, writes a data-only backfill, or changes the physical plan. `finalize` checks the edited pair, renames it to `NNNNNN.up.sql` / `NNNNNN.down.sql` and writes the lock. The hashed bytes are exactly the bytes that were edited and checked, plus the decisions lines and guards finalize writes before hashing.

- **The author's SQL is the migration.** No separate data file, no expression stored in a decision.
- **No placement inference.** The author places statements; finalize verifies the result. Except for rebase and stale drafts, where carried statements are placed at the dialect's fill point ([ADR 0050 Decision 1](0050-rebase-of-data-migrations.md#decision-1--classification-by-data-flow), decided 2026-12-08).
- **One mechanism for both families.** A data-only migration is a draft with no structural change.
- **The author chooses the physical plan.** UncutSQL writes a sane default and verifies whatever the author writes instead.

## Decision 2 — Commands

```
uncutsql generate [--draft]   # writes draft.up.sql + draft.down.sql when a draft is needed
uncutsql finalize             # checks, asks, renames to NNNNNN.up.sql/.down.sql, writes the lock
uncutsql discard              # removes the draft pair and draft.decisions.json
```

1. **`generate` writes a draft** on demand (`--draft`; with no structural change it writes an empty draft for a data-only migration) or when at least one question is answered "migrate" ([ADR 0047](0047-migrate-answer-and-expand-fill-contract.md)), and says so, naming what to fill and the `finalize` command. Otherwise it writes the final pair and the lock directly, as today.
2. **One write path.** The direct write runs finalize's checks (Decision 4) and guard derivation ([ADR 0049](0049-fit-guards-and-cost-preview.md)). A generated pair passes the checks by construction; running them keeps one definition of "a valid migration".
3. **`finalize` is its own command**, not a `generate` flag: it reads neither the schema files nor `uncutsql.decisions.json`, and its options (Decision 5) differ from generate's. It assigns ID `tip + 1`.
4. **`discard` is a command** so the removal takes the directory writer lock and removes the three draft files together. Deleting them by hand is equivalent and supported.
5. All three take the existing migration directory writer lock. Finalize publishes through `publishMigrationPairs`: stage the pair and the lock, link up then down, rename the lock, then remove the draft files. An interruption after the lock rename leaves a finalized migration and a leftover draft whose parent is now stale: finalize refuses it (Decision 4.1) and `discard` cleans it up.

**Externals (decided 2026-12-07).** `finalize` reads no schema file, so it seeds its replay with the parent lock's externals and writes them unchanged into the new lock. `generate --draft` refuses a diff that adds or changes externals, saying to generate that change without `--draft` first, where `--confirm-externals` applies. A draft whose statements need an external the parent lock does not hold fails finalize's replay at that statement.

**Empty draft (decided 2026-12-07).** `generate --draft` with no structural change writes the empty draft of Decision 2.1. `draft.up.sql` is the chain header (parent: the tip's checksum, or `root`; digest: the parent's replayed schema, which the draft reaches unchanged) followed by the dialect's encoding of an empty plan. `draft.down.sql` is that same encoding, with no decisions line and no unavailable record. The envelope comes from lowering, as [ADR 0007 Decision 4](0007-engine-version-capability-contracts.md#decision-4--header-comments-and-the-transaction-envelope-stay-documented-conventions) requires, so the CLI writes no SQL. A physical plan with no operation and no step now encodes to the dialect's empty envelope, `BEGIN;` then `COMMIT;`, in SQLite (profiles with a transaction envelope; D1's profile has none and still encodes it to nothing) and in PostgreSQL, instead of `""`. The CLI tells "no change" from the schema diff, not from empty SQL. So `generate` without `--draft` still says "No schema changes." and writes nothing, and `uncutsql migration` still prints nothing for identical schemas. The down is the empty envelope rather than the unavailable record because down is a real SQL file the author edits like up ([ADR 0046 Decision 5.1](0046-data-statements-in-migrations.md#decision-5--down)), and the exact inverse of an empty migration is empty. The empty draft runs the same validation and the same externals refusal as any draft. An experimental dialect (`Dialect.experimental`: D1, libSQL, DuckDB, MySQL, MariaDB) refuses `generate --draft` without a structural change and writes nothing, with the message `data statements are not supported yet for <dialect>: a draft without a structural change has nothing to hold.`. The reasons: the empty draft exists only for data-only migrations (Decision 1), [ADR 0046 Decision 2.3](0046-data-statements-in-migrations.md#decision-2--driver-allowlists-and-dialects) refuses data statements on those dialects, and their encoders stay unchanged (roadmap invariant 9).

## Decision 3 — Drafts are ordinary files

1. **Fixed names, no ID.** The draft is always `draft.up.sql` + `draft.down.sql` in the migrations directory. The ID is a guess until finalize because the tip can move; the chain header already records the parent. [ADR 0041](0041-up-down-migration-files.md#names-and-contents) is amended: the reserved draft names are `draft.up.sql` and `draft.down.sql`, not `NNNNNN-draft.*`.
2. **Drafts are the team's files.** People may commit a draft, share it on a branch, merge it and resolve git conflicts. Two drafts meet at the same path, so git shows the collision as an add/add conflict against an empty base: identical hunks pass, the rest conflicts. Drafts are not promised to merge cleanly. **Finalize's checks are the only gate from draft to history.**
3. **Metadata lines are single.** Each file has at most one chain header (up only, first line) and one decisions line, at its fixed position. Finalize refuses a file with two decisions lines, or a decisions line elsewhere, and names both lines. The fix is to delete them and rerun `finalize --write-decisions`; finalize never merges JSON objects.
4. **Edits to the metadata lines.** The chain header must not be edited (the re-parenting of Decision 7 is finalize's own rewrite). The draft's decisions line holds `generate`'s schema answers; finalize validates them against the parent and target schemas as `generate` does, and refuses a line that does not validate. Finalize's own answers are never read from the line, only from `draft.decisions.json` (Decision 5); finding them on a draft's line is an error that names that file.
5. **Down gets a decisions line.** A down the author edits ends the premise of ADR 0041 that down is the encoder's verbatim output. [ADR 0041](0041-up-down-migration-files.md#names-and-contents) is amended: down may start with `-- uncutsql-decisions: <json>\n`; the unavailable record keeps its exact byte-zero form and an unavailable down has no decisions.

## Decision 4 — Finalize checks in this roadmap's first slice

The checks run in this order and stop at the first failure. Each failure names the file and the statement.

1. **Well-formed and current.** Both files are present (a missing one is refused, naming the present one), the metadata lines are single (Decision 3), and the draft's parent is the current tip. A stale parent is refused unless Decision 7 re-parents it.
2. **Same schema.** Replaying up from the parent reaches the schema digest in the chain header. Replaying down from that schema returns to the parent, unless down is the unavailable record. **A statement that does not parse is an error**, not the warning of `verify`: a finalized migration is fully understood. Strict replay is a mode of `replayChain`, not a copy.
3. **Statements that cannot run in the migration's transaction** are refused in a migration holding data statements (every data check assumes each statement runs once, in order, in one transaction):

   | Dialect fact                                                                 | Existing handling                                                                                                                                                     | Finalize                                                                                                                                                                                              |
   | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | PostgreSQL `ALTER TYPE … ADD VALUE`: the new label is unusable before commit | `generate` refuses generated SQL using an added label (`NewEnumValueUsed`, `libs/postgresql/src/migration/enum-changes.ts:212`, [ADR 0028](0028-postgresql-enums.md)) | The same refusal extended to authored data statements. The message names the transactional alternative (type rebuild, [ADR 0047](0047-migrate-answer-and-expand-fill-contract.md)) or two migrations. |
   | PostgreSQL `CREATE/DROP INDEX CONCURRENTLY`                                  | Generated as steps after `COMMIT` ([ADR 0030](0030-postgresql-non-transactional-steps.md))                                                                            | Allowed only as those generated steps; an authored one inside the transaction is refused.                                                                                                             |
   | Anything else outside a transaction (`VACUUM`, other `PRAGMA`s…)             | Outside the parsed subset or the driver allowlist                                                                                                                     | Refused with a message saying why it cannot run inside the migration.                                                                                                                                 |

   SQLite's `PRAGMA foreign_keys=OFF|ON` around a rebuild stays allowed where the generator places it (before `BEGIN`, after `COMMIT`).

   **Mechanism (decided 2026-12-07).** The dialects enforce this check as replay diagnostics located at the statement, so finalize's strict replay, `check` and the editor report it alike, and core and the CLI read no SQL text. The rules apply only inside a document that has a `BEGIN … COMMIT` envelope, so schema files and SQLite scripts written without an envelope are unaffected; generated history never triggers them. PostgreSQL reports `CREATE INDEX CONCURRENTLY` and `DROP INDEX CONCURRENTLY` between `BEGIN` and `COMMIT` (the engine refuses them in a transaction block), a data statement after `COMMIT` (the driver refuses it), and a data statement that uses an enum label added by `ALTER TYPE … ADD VALUE` earlier in the same transaction (the engine refuses the use; the message names the type rebuild of ADR 0047 and splitting into two migrations). SQLite reports a `PRAGMA` statement between `BEGIN` and `COMMIT` (SQLite ignores `foreign_keys` inside a transaction) and a data statement outside the envelope. Anything else that cannot run in a transaction is outside the parsed subset, which strict replay already refuses. These rules hold whether or not the migration holds data statements: each one is an engine or driver refusal, or a silent no-op, in any migration.

4. Later slices add the loss checks ([0046](0046-data-statements-in-migrations.md), [0047](0047-migrate-answer-and-expand-fill-contract.md)), fit guards and the cost preview ([0049](0049-fit-guards-and-cost-preview.md)).

## Decision 5 — Answering finalize's questions

Finalize's questions (from [ADR 0046](0046-data-statements-in-migrations.md) on) use the decision flow `generate` and `rebase` already share:

- `--interactive` asks each pending question;
- `--write-decisions`, `--merge-decisions`, `--rewrite-decisions` write every question into `draft.decisions.json` (next to the draft pair) and finalize nothing; `--write-decisions` doubles as a dry run that lists all questions at once;
- `--decisions [file]` reads the answers; a pending or missing answer stops finalize, as in `generate`.

Two decision files, never mixed:

| File                                     | Holds                              | Read by    | Lifetime                                                                                 |
| ---------------------------------------- | ---------------------------------- | ---------- | ---------------------------------------------------------------------------------------- |
| `uncutsql.decisions.json` (configurable) | `generate`'s schema answers        | `generate` | As today.                                                                                |
| `draft.decisions.json`                   | finalize's statement-keyed answers | `finalize` | Part of the draft: removed by finalize once recorded in the migration, and by `discard`. |

Both carry a format version and a `kind` field; a command given the other kind refuses it by name. The finalize file is written one answer per line, sorted by key, so two branches answering different statements merge line by line. Answers are recorded on the decisions lines of the up and down files before hashing.

**File shapes (decided 2026-12-07).** `uncutsql.decisions.json` gains `"kind": "generate"`; `draft.decisions.json` is `{ "$schema", "kind": "finalize", "version": 1, "decisions": […] }`. `kind` lives in the files only: the CLI's decision-file layer writes it and refuses a file whose `kind` is missing or is the other one, naming the file and the kind it expected; the core decision types and the migrations' decisions lines do not carry it. There is no upgrade path: a generate decision file without `kind` is refused like any wrong kind. Each finalize entry is `{ "file": "up" | "down", "key", "question", "resolution" }`, pending as in the generate file; entries are sorted by `file` then `key` and each is written on one line, so the file merges line by line. On a decisions line, finalize's answers are a `statements` array of `{ "key", "resolution" }` sorted by key, next to `decisions` and `version`: an up line keeps generate's answers in `decisions`; a down line has the same shape and is written only when it holds an answer. A draft's line holding `statements` is refused (Decision 3.4).

## Decision 6 — Other commands while a draft exists

| Command                                  | With a draft present                                                                                                                                                   |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apply`, `verify`                        | **Fail unless `--ignore-draft`.** The flag acknowledges the draft and still skips it; it never runs it. The error names the draft and the flag.                        |
| `rollback`, `rebase`, `compact`, `adopt` | Ignore it. None ships a draft; finalize's stale check catches it afterwards.                                                                                           |
| `generate`                               | Refuses to overwrite it: "finalize or discard the draft first".                                                                                                        |
| `finalize`                               | Checks it (Decision 4).                                                                                                                                                |
| `check`, editor                          | Analyze `draft.up.sql` like any SQL; `draft.down.sql` follows the down rules ([ADR 0046 Decision 6](0046-data-statements-in-migrations.md#decision-6--down-analysis)). |

- **Flag only, never a config key.** The config is committed, so a setting would reach `main` and switch the protection off there. An environment variable may be added if the flag gets tedious.
- A committed data-only draft that `apply` skipped silently would be a backfill the team believes shipped. CI on `main` runs `verify` without the flag and fails on a committed draft; branch pipelines pass `--ignore-draft`.
- `draft.decisions.json` and `uncutsql.decisions.json` are not covered by `--ignore-draft` (they gate nothing).

## Decision 7 — Stale drafts and the disjoint-tables path

A draft is stale when the tip moved since it was generated (a pull, a rebase, someone else's finalize, a draft merged in). Two people finalizing the same ID from the same tip on two machines is the existing divergence case: git shows it and `uncutsql rebase` renumbers the loser's migration. Finalize adds no retry semantics.

**Replaced (2026-12-08):** the interim path below is replaced by [ADR 0050](0050-rebase-of-data-migrations.md) encoding i (5) and (6).

Until classification-based rebase lands ([ADR 0050](0050-rebase-of-data-migrations.md)), one interim rule, computable from name resolution alone, serves both rebase and stale drafts:

1. **Rebase** keeps a migration that holds data statements byte for byte (renumbered, re-chained, replayed and checked as today) when, since the fork, the target branch touched **no table** that migration reads or writes. Otherwise it stops, naming the shared tables, and the user resolves by hand. `regenerate` over a migration holding data statements is refused until [ADR 0050](0050-rebase-of-data-migrations.md#decision-5--regenerate-and-stale-drafts) lands, because it would drop them; the user `skip`s them first to drop them knowingly.
2. **Finalize** re-parents a stale draft under the same condition: it rewrites the chain header to the new tip and target schema, then runs every check. Otherwise it stops, naming the shared tables, and the author regenerates the draft and carries the data statements over by hand.
3. **Unresolved counts as everything.** A statement whose reads or writes cannot be resolved by name counts as touching every table, on either side.
4. "Holds data statements" means any `INSERT`, `UPDATE` or `DELETE`, generated ones included: telling them apart is classification, which does not exist yet. This makes the interim path conservative, never permissive.

The documentation of every release before ADR 0050 lands states this limitation where drafts are described.

## Consequences

- Hand-tuned structural migrations become possible before any data feature, since a draft may change the physical plan as long as the schema checks pass.
- `NNNNNN-draft.*` names are no longer reserved; `draft.*` is.
- `verify` keeps its warning behavior for history; only finalize is strict, so existing chains are unaffected.

## Rejected alternatives

- **A separate data file inlined by `generate`.** Placement must then be inferred, and the hashed SQL is not what anyone edited.
- **Numbered drafts (`NNNNNN-draft.*`) or UUID names.** The ID is unknown until finalize; a UUID hides the collision git would otherwise show.
- **Skipping drafts silently in `apply`.** A committed backfill would never run.
- **A config key to allow drafts.** It would be committed to `main`.
- **Finalize answers in `uncutsql.decisions.json`.** `generate`'s schema-match refusal would see statement keys.
