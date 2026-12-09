# ADR 0037 — `uncutsql rebase`: replaying a branch's migrations on another chain

**Accepted (SCR-10-1, 2026-12-03).** This ADR decides `uncutsql rebase` for SCR-11 of the [script semantics roadmap](../roadmaps/script-semantics.md). It builds on [ADR 0036](0036-script-semantics.md): per-statement application (Decision 3), the `statement` and `document` locations of `DiffDiagnostic`, equality with `diffStructures` (Decision 5), chain replay as `verify` does it (Decision 7) and its externals amendment. Decisions are based on the source at `5ab2417`; paths are relative to the repository root. Cross-migration identity and decision tracking stay open (invariant 8): nothing here infers, records or carries a rename or an answer from one statement or migration to another.

## Context

- **Chain.** Each migration starts with `-- uncutsql-chain v1 <parent sha256> <schema digest>` (`libs/cli/src/generate.ts:288-289`). `apply` and `verify` check each parent hash against the previous file's hash (`libs/cli/src/apply.ts:82-84`); only the tip's digest is checked, against `schemaDigest` of the lock's `database` (`libs/cli/src/lock.ts:131`). `compact` copies the digest of the migration it compacts at into the baseline header (`libs/cli/src/compact.ts:116`).
- **Lock.** `SchemaLock` holds `database`, `dialect`, `lastMigrationId`, `lastMigrationSha256` and an optional compacted `baseline` whose `checkpoint` is the hash of the last compacted migration (`lock.ts:13-20`, `:85`). `generate` writes `database` as the model of the schema sources (`generate.ts:250`, `:290-297`) and compares it raw with `diffDatabases` (`generate.ts:259`). It publishes the SQL first and renames the lock last (`publish`, `generate.ts:180-234`), under the directory writer lock (`withMigrationDirectoryLock`, `generate.ts:309-341`).
- **File sections.** After the header, a migration holds a down section (`-- uncutsql-down v1` with `-- | ` lines and `-- uncutsql-up`) or one `-- uncutsql-down unavailable: <reason>` line, then the up SQL, which may start with `-- uncutsql-decisions: <json>` (`libs/cli/src/workflow.ts:83-86`, `:91-127`; read by `readDownMigration`, `lock.ts:151-169`). No code reads the decisions comment; its JSON holds the `before` and `after` models it was answered against (`libs/core/src/decisions.ts:47-52`).
  - **Amendment (UDF-05, [ADR 0041](0041-up-down-migration-files.md#amendments-for-udf-05)).** “The up file starts with the chain header and optional decisions comment, followed by the up SQL. The down file holds the encoded down SQL or one unavailable-reason line.”
- **Migration decisions.** Format `version: 1` with `before`, `after` and `decisions`, each with `candidates` and a `resolution` (`pending`, `drop`, `drop_if_empty`, `rename`) (`decisions.ts:25-52`), validated and merged by core. `--decisions`, `--write-decisions`, `--merge-decisions` and `--rewrite-decisions` select a reader or writer mode (`libs/cli/src/commands/decision-flags.ts:16-34`); `writeDecisions` stages, merges and publishes the file and adds its `$schema` (`libs/cli/src/decision-file.ts:12-38`, `:63-160`). `--interactive` excludes the file options (`libs/cli/src/commands/generate.ts:29-34`) and prompts with `promptDecisions` (`libs/cli/src/prompts/generate.ts:90-119`). The default file is `uncutsql.decisions.json` or the `decisions` setting (`libs/cli/src/config.ts:301-305`).
- **Dialect contract.** `parse`, `toDatabaseSchema`, `format`, `combineSchemas`, `normalizeSchema` (`libs/core/src/dialect.ts`); `diffStructures` (`libs/core/src/structure.ts:13-23`). Nothing edits one statement of a script.

## Decided by the roadmap (SCR-10)

1. The branch's own migrations are those after the longest common prefix of migration hashes between the branch's chain and the target chain.
2. The base structure is the static replay of the target chain, and each branch migration's SQL is replayed on it statement by statement.
3. When every statement applies, the migration keeps its SQL: it is renumbered after the target's tip, its header gets the new parent hash and schema digest, and the lock is rewritten.
4. When a statement fails, rebase records a rebase decision: `retarget` (with a target object), `skip`, `regenerate` (rebuild this step with the existing migration decisions flow) or `pending` (the default: rebase stops, `--interactive` prompts, CI fails). Rebase makes no suggestions (invariant 8).
5. After the last migration, the replayed structure must equal the structure of the branch's schema sources; a difference stops rebase and lists the differences.
6. Rebase is only for migrations that have not reached a shared database. A database that applied the old branch migrations must be rolled back or reset; this is documented, not detected.

## Decision 1 — Inputs: two directories

1. **Target chain:** the directory given with `--onto`, holding the target's `uncutsql.lock.json`, numbered migrations and optional baseline file, as the target branch has them (for example a Git worktree of `main`, or `git archive main <migrations> | tar -x -C <dir>`). Rebase reads its current files and never runs Git, so it never reads a past version of a lock.
2. **Branch chain:** the project's migrations directory (positional or `migrations` setting), as the branch committed it. **Schema sources:** the project's schema (positional or `schema` setting), which must already include the target's schema changes.
3. Both directories pass the checks `verify` runs first (lock, file list, hashes, parent chain: `checkMigrationFiles`, `loadRange` in `verify` mode, `apply.ts:27-110`), and their lock dialects must equal the configured dialect. Rebase reads both under the directory writer lock.
4. **Prefix.** Migrations are compared by position on their file hash. A compacted baseline stands for migrations 1 to `baseline.id` with the hash `baseline.checkpoint`, so a branch forked before the target was compacted still matches. Rebase refuses when the chains share no migration, or when the branch's own migrations would start inside a compacted range.
5. **Base structure.** The target chain is replayed as `verify` replays it (Decision 7 of ADR 0036, with the replay SCR-09-2 adds to `libs/cli/src/apply.ts`), seeded with the externals of the branch's schema sources. A target migration that does not parse or replay is an error naming the file and the statement; replay never falls back to the target's lock (invariant 2).
6. **Documented Git recipe** (README, SCR-11): materialize the target (`git worktree add --detach ../target main`), merge as usual and resolve the schema files, restore the branch's migrations directory (`git rm -r -q migrations && git checkout HEAD -- migrations`), run `uncutsql rebase --onto ../target/migrations`, then stage the directory.

## Decision 2 — Command and output

```text
uncutsql rebase --onto <target-directory> [schema] [migrations]
                [--interactive | --decisions <file> | --write-decisions[=<file>]
                 | --merge-decisions[=<file>] | --rewrite-decisions[=<file>]]
                [--confirm-externals]
```

1. Positionals follow `generate` (schema, then migrations directory); `--onto` is required. `--interactive` cannot be combined with the decision-file options, as in `generate`.
2. **Replay.** Branch migrations are replayed in ID order, each file one document after the target's documents, through `combineSchemas` and `toDatabaseSchema`. Failures are located by `document` and `statement`; as ADR 0036 Decision 3 item 2 says, replay goes on without a failed statement, so one run lists every independent failure. A failure that only appears once an earlier one is answered is found on the next run.
3. **Result when every statement applies or is answered:**
   - The directory receives the target's files byte for byte, then each branch migration numbered after the target's tip. Each rebased header gets the previous file's hash as parent. The tip's digest is `schemaDigest` of the schema sources' model; an earlier migration's digest is `schemaDigest` of the replayed structure after it.
   - The lock is `{ baseline: <target lock's baseline>, database: <model of the schema sources>, dialect, formatVersion: 2, lastMigrationId, lastMigrationSha256: <new tip hash> }`, as `generate` writes it, so a `generate` right after rebase finds no change. The lock format does not change.
   - Writing follows `publish`: files are staged, then renamed into place, numbered files not in the result are removed, and the lock is renamed last. An interrupted rebase leaves files that the lock does not match, which `verify` and `generate` report; the user restores the directory from version control and reruns.
   - A new or changed external entering the lock needs confirmation as in `generate` (ADR 0036 A3, A4): an external is already confirmed when the branch's or the target's lock has the same declaration; otherwise `--confirm-externals` or the prompt under `--interactive`.
4. **Output on success**, one line per change, then the lock:

   ```text
   Copied 000005.sql–000006.sql from ../target/migrations
   Kept 000005.sql as 000007.sql
   Edited 000006.sql as 000008.sql: skipped statement 3, retargeted statement 5
   Regenerated 000007.sql–000009.sql as 000009.sql
   Updated migrations/uncutsql.lock.json
   ```

   When the branch has no own migration, rebase writes the target's chain and lock unchanged. When the target is a prefix of the branch, nothing changes and rebase says so; the final check runs in both cases.

5. **Output when it stops** (exit code 1, nothing written): each pending failure as `<file> statement <n>: <message>`, numbered as `verify` numbers statements, then how to answer (`--interactive`, or `--write-decisions` then `--decisions`). A final check failure lists the changes as `verifySchema` does (`apply.ts:113-148`).

## Decision 3 — Rebase decisions

1. **Kinds of decision.** One per failing statement of a branch migration (id `<branch file sha256>/<statement number>`); one per branch migration that does not parse (id `<sha256>/parse`); one `final` decision when the final check fails. Statement numbers are 1-based, as `verify` prints them, and count the statements of the branch's original file, so an earlier answer never renumbers a later decision.
2. **Resolutions:**
   - `pending`, the default for every new decision.
   - `skip` (statement decisions): the statement is removed from the rebased migration.
   - `retarget` with `target` (statement decisions whose code is `Undeclared<Kind>`): in that statement only, the names that denote the missing object become `target`, an object of the same kind that exists at that statement (for a column, a column of the same table). The edited statement is replayed; if it still fails, rebase stops with the new failure.
   - `regenerate` (statement and parse decisions; on a `final` decision with `from`, a branch migration's original file name): that migration and every later branch migration are replaced by one migration generated from the replayed structure before it to the schema sources' model (Decision 5).
3. **No suggestions, no carrying.** A decision lists no candidate and no default answer. An answer applies to its own statement; a later statement that names the same missing object gets its own decision. Rebase decisions are written nowhere in the chain: the decision file is a working file that the chain does not need afterwards.
4. **Edits go through the dialect.** Core gains an optional `Dialect.editStatements?(source, edits)`, where an edit is `{ statement, action: "skip" }` or `{ statement, action: "retarget", diagnostic, target }`, with the 0-based `statement` index of `DiffDiagnostic`. The dialect parses the source, applies each edit through its AST and codecs (parsing and encoding stay symmetrical), and returns the source with every character outside the edited statements unchanged. Core and the CLI never read SQL text. Without `editStatements`, `skip` and `retarget` are refused as not supported yet for that dialect; `regenerate` works for every dialect.
5. **Down section of an edited migration.** It is replaced by `-- uncutsql-down unavailable: rebase edited statements <n>, … of the up SQL.`, because the recorded down SQL was rendered for the original statements. A kept migration keeps its down section.

**Amendment (UDF-05, [ADR 0041](0041-up-down-migration-files.md#amendments-for-udf-05)).** An edited migration's down file is replaced with `-- uncutsql-down unavailable: rebase edited statements <n>, … of the up SQL.` A kept migration retains its down file byte for byte.

## Decision 4 — Where rebase decisions are written

1. A separate document, `uncutsql.rebase.json` in the configuration directory by default, or the path given to a decision option:

   ```json
   {
     "$schema": "./node_modules/@uncutsql/cli/schemas/rebase.schema.json",
     "version": 1,
     "onto": "<sha256 of the target's tip migration>",
     "decisions": [
       {
         "id": "<sha256>/3",
         "migration": "000006.sql",
         "statement": 3,
         "code": "UndeclaredColumn",
         "message": "ALTER TABLE a DROP COLUMN b: …",
         "resolution": { "action": "pending" }
       }
     ],
     "migration": { "version": 1, "before": {}, "after": {}, "decisions": [] }
   }
   ```

   `migration` is present when a `regenerate` needs migration decisions; it is a migration decisions document in the existing format, validated and merged by core.

2. **The existing format is not extended.** `MigrationDecisions` version 1 and `decisions.schema.json` do not change. `decision-flags.ts` is reused as is; `writeDecisions` and `decisionDocument` take the document's merge function and schema file as parameters, with no change for `generate`. The rebase document is decoded, validated and merged in `libs/cli` (it holds file names and statement indexes, which core does not know), with `libs/cli/schemas/rebase.schema.json`.
3. **Modes**, as for migration decisions: `--write-decisions` creates the file with every failure pending, `--merge-decisions` refreshes it and keeps each answer whose id still fails, `--rewrite-decisions` resets every answer; each writes no migration and exits 0. `--decisions` reads it: an `onto` other than the target's tip, a pending decision, a failure without a decision or a decision that no longer fails stops rebase and names `--merge-decisions`.
4. **Interactive.** `--interactive` asks each pending decision in chain order: Skip, Retarget (a typed name, checked by replay, offered only for `Undeclared<Kind>`), Regenerate this migration and the later ones, Cancel (selected first). No object name is listed. A `regenerate` then asks its migration decisions with `promptDecisions`. Without `--interactive` and without a complete decision file, rebase stops with exit code 1, which is the CI behaviour; it does not detect a terminal.

## Decision 5 — `regenerate`

1. The generated migration goes from the replayed structure before the regenerated migration to the model of the schema sources, through the `generate` flow (`prepareMigrationDecisions`, `resolveMigrationDecisions`, `renderMigrationFile`), including its `-- uncutsql-decisions` comment and down section.
   **Amendment (UDF-05, [ADR 0041](0041-up-down-migration-files.md#amendments-for-udf-05)).** In this item, refer to the “decisions comment and down file”; use “down file” for the same references in the implementation slices and consequences.
2. Both sides go through `normalizeSchema` first, so the migration holds only changes the engine stores and not the written-form differences between a replayed structure and a schema file (ADR 0036 Decision 5 item 4). H1 (SCR-11-4): every dialect's lowering accepts its normal-form models.
3. The intent of one old step on the new base is not reconstructed: it needs a three-way merge of that step onto another structure, which is identity tracking across migrations (invariant 8). The schema sources are the only intent rebase reads.

**Amended 2026-12-08 ([ADR 0050](0050-rebase-of-data-migrations.md) Decisions 1 and 5):** `regenerate` carries the authored data statements of the migrations it replaces onto the generated migration at the dialect's fill point (`carryStatements`) instead of dropping them. It is still refused, naming them, on a dialect without `carryStatements`.

## Decision 6 — The `-- uncutsql-decisions` comment

A rebased migration keeps its `-- uncutsql-decisions` comment verbatim, edited or not. It records the answers that produced the SQL, is part of the hashed text, and is never read to compute a structure (invariant 2). Rewriting its `before` and `after` for the new base would decide what an answer means on another chain (invariant 8); dropping it loses the record. A regenerated migration has the comment `generate` writes.

## Decision 7 — Final check

After the last branch migration, the replayed structure is compared with the model of the schema sources with `diffStructures`. A difference stops rebase: nothing is written, the changes are listed, and a pending `final` decision is recorded, which the user resolves by changing the schema sources, changing another answer, or answering `regenerate` with `from`. Rebase never adds a migration of its own after the branch's: such a migration would hide that a rebased migration does something else on the new base (for example a SQLite rebuild that drops a column the target added, with its data, before the extra migration adds it back empty).

## Decision 8 — Shared databases

Rebase opens no database and reads no history table. The README and the command's description say that rebase is for migrations that no shared database has applied, and that a database that applied the old branch migrations must be rolled back (`uncutsql down` with the old files) or reset before applying the rebased chain. Applying the rebased chain on such a database fails on the parent hash check (`apply.ts:82-84`), which is not presented as a detection.

## Decision 9 — SCR-11 slices

| Slice    | Scope and tests                                                                                                                                                                                                                                                                                                                      | Packages and files                                                                                                                                                         |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SCR-11-1 | Decisions 1, 2 and 7 without decisions: inputs and checks, prefix, base replay, clean rebase, renumbering, headers, lock, publication, externals confirmation, final check that stops. Tests for SQLite and PostgreSQL: two branches that both generated `000005`; branch with no own migration; no common prefix; final check fails | `libs/cli/src/rebase.ts` (new), `commands/rebase.ts` (new), `router.ts`, `api.ts`; tests; `DEVELOPMENT.md`                                                                 |
| SCR-11-2 | `Dialect.editStatements` (Decision 3 item 4) for SQLite (D1 and libSQL through it) and PostgreSQL. Unit tests: skip, retarget of a table and a column, text outside the statement unchanged, an index out of range                                                                                                                   | `libs/core/src/dialect.ts`; `libs/sqlite/src`, `libs/postgresql/src`; tests; both `DEVELOPMENT.md`                                                                         |
| SCR-11-3 | Rebase decisions (Decisions 3, 4): document, schema, modes, `skip`, `retarget`, `pending`, the down section, the prompt. Tests for SQLite and PostgreSQL: a branch statement on a column renamed on the target, resolved by `retarget` and by `skip`, and left `pending` (exit 1)                                                    | `libs/cli/src/rebase-decisions.ts` (new), `decision-file.ts`, `commands/rebase.ts`, `prompts/rebase.ts` (new), `schemas/rebase.schema.json` (new); tests; `DEVELOPMENT.md` |
| SCR-11-4 | `regenerate` (Decision 5), the parse and `final` decisions, H1. Tests for SQLite and PostgreSQL: the renamed column resolved by `regenerate`, with a migration decision; a final check resolved by `regenerate` with `from`                                                                                                          | `libs/cli/src/rebase.ts`, `rebase-decisions.ts`, `prompts/rebase.ts`; tests; `DEVELOPMENT.md`                                                                              |
| SCR-11-5 | README: the command, the Git recipe, rebase decisions, the shared-database limit; `skip` and `retarget` not supported yet for MySQL, MariaDB and DuckDB                                                                                                                                                                              | `libs/cli/README.md`                                                                                                                                                       |

SCR-11-1 follows SCR-09-2 and SCR-09-4; SCR-11-2 is independent; SCR-11-3 follows SCR-11-1 and SCR-11-2; SCR-11-4 follows SCR-11-3; SCR-11-5 comes last. `editStatements` for MySQL, MariaDB and DuckDB is left to a later task.

## Rejected alternatives

- **A Git ref read with `git show`.** The CLI would run Git, map the migrations directory to a repository path and depend on Git's layout; a directory works with any version control, and a worktree or `git archive` gives one.
- **The working tree after a conflicted merge.** Add/add conflicts leave markers in `000005.sql` and the lock, and nothing tells the branch's files from the target's without Git.
- **The target lock's `database` as the base structure.** Invariant 2.
- **Rebase decisions inside `MigrationDecisions`.** Core would validate files, statement indexes and a target hash, and the schema every `generate` user reads would change.
- **Re-encoding a whole migration with `Dialect.format`.** It changes the text of statements that applied and loses comments.
- **Recording answers or renames in the chain, or carrying a `retarget` to later statements.** Identity and decision tracking across migrations (invariant 8).
- **The replayed structure as the lock's `database`.** `generate` compares raw models, so the written-form differences of ADR 0036 Decision 5 item 4 would produce a migration right after rebase.
- **An extra migration when the final check fails** (Decision 7).
- **Detecting a shared database.** Rebase has no database, and history rows do not say which branch wrote a migration.

## Consequences

- `uncutsql rebase` is new; `generate`, `apply`, `adopt`, `compact`, native replay, the lock format, the `uncutsql-chain v1` header and the migration decisions format do not change. No merge driver is added.
- Core gains the optional `Dialect.editStatements`; SQLite and PostgreSQL implement it in SCR-11.
- `decision-file.ts` serves two document types.
