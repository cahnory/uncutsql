# Up and down migration files roadmap

## Goal and scope

Every migration becomes two plain SQL files: `NNNNNN.up.sql` and `NNNNNN.down.sql`. They replace the single `NNNNNN.sql` file, whose down script is embedded as commented lines (`-- uncutsql-down v1`, `-- | …`, `-- uncutsql-up`) or replaced by a `-- uncutsql-down unavailable: <reason>` line.

Why:

- The down script becomes real SQL: readable in PR diffs, editable, and checkable by the same tools as the up script.
- The envelope parser (`readDownMigration`, `libs/cli/src/lock.ts:151`), the down-section rewrite of `rebase` (`editedBody`, `libs/cli/src/rebase.ts:524`) and the compacted baseline marker become plain file operations.
- It is the prerequisite of the preferred data-migration authoring model, "draft, edit, finalize" (idea F of the maintainer's local data-migration exploration notes, which are not in the repository; this roadmap carries everything it needs from them). A draft and a final migration will have the same shape, so finalizing a draft is a rename plus the lock write.

This roadmap changes the file format only. It is independent of data migrations: drafts, finalize, decisions in the down file and fit checks are out of scope.

Today, `generate` renders one file (`renderMigrationFile`, `libs/cli/src/workflow.ts:91`): the chain header `-- uncutsql-chain v1 <parent sha256> <schema digest>`, then the down section, then the up SQL, which may start with `-- uncutsql-decisions: <json>`. The whole file is hashed (`hashMigration`, `lock.ts:23`). That hash is the lock's `lastMigrationSha256`, the next migration's parent and the checkpoint stored in the database history. Core checks it again before a run (`migrationRun`, `libs/core/src/executor.ts:174`), and each driver hashes `MigrationSource.sql` with its own digest function (for example `libs/sqlite-driver/src/index.ts:47`). Executors already receive the down script separately, as `MigrationSource.down` (`executor.ts:10-21`).

Terms used in this roadmap:

- **Migration pair:** the up file and the down file of one migration, or of the compacted baseline.
- **Pair checksum:** the single checksum of a migration pair. It replaces the file checksum everywhere a migration checksum is used today.

## Architectural invariants

1. **Format only.** Planning, decisions, lowering and execution do not change. The up file holds what the up part of today's file holds, the down file holds today's down SQL without the `-- | ` prefixes. `rollback` still undoes one migration.
2. **Always two files.** Every migration and every compacted baseline has both files. When down is impossible (compacted baseline, refused down, rebase edit), the down file holds only `-- uncutsql-down unavailable: <reason>`. A missing or orphan file is always an error, never "no down".
3. **One checksum per migration.** The pair checksum covers both files, so a changed down file is detected like a changed up file. The lock, the next chain header and the database history keep one value each. The exact construction is decided once, in core, and every driver uses it.
4. **SQL is the source of truth.** No new metadata file, no side blocks. CLI lines stay `-- ` comments (ADR 0007 Decision 4). The chain header and the decisions comment stay in the up file.
5. **Flat files.** `NNNNNN.up.sql` and `NNNNNN.down.sql` side by side, not a directory per migration: every editor tab would read `up.sql`. Interrupted writes are handled by the existing staged publication, extended to two files.
6. **The two-file format is the only format.** No compatibility, detection, conversion or version check for single-file migrations: once this lands, the code, tests and docs read as if the single-file format never existed. The lock's `formatVersion` goes from 2 to 3: the literal `2` becomes `3` where it appears (`SchemaLock`, `decodeLock`, the lock writers), with no message, branch or test for version 2.
7. **Room for drafts, nothing more.** The ADR fixes a listing rule that a later `NNNNNN-draft.up.sql` / `NNNNNN-draft.down.sql` pair cannot be mistaken for a migration. Draft handling itself (refusals, `verify`, finalize) belongs to the data-migration work.
8. **Dialect priorities.** SQLite and PostgreSQL are the targets ([dialects roadmap](dialects.md)). The experimental drivers (MySQL, MariaDB, DuckDB, D1, libSQL) are adapted in the same milestones so their tests keep passing, with no extra work beyond that.
9. Core never interprets SQL text ([dialects invariants](dialects.md#architectural-invariants)). Core hashes the pair, it does not read its comments.

## Milestones

| ID     | Depends on     | Deliverable                       | Status   |
| ------ | -------------- | --------------------------------- | -------- |
| UDF-01 | —              | Up and down files ADR             | ✅ Done  |
| UDF-02 | UDF-01         | Pair checksum in core and drivers | ⬜ To do |
| UDF-03 | UDF-02         | `generate`, `apply`, `verify`     | ⬜ To do |
| UDF-04 | UDF-03         | `rebase` and `compact`            | ⬜ To do |
| UDF-05 | UDF-03, UDF-04 | Documentation and examples        | ⬜ To do |
| UDF-06 | UDF-05         | Release                           | ⬜ To do |

```mermaid
flowchart TD
    U1[UDF-01 ADR] --> U2[UDF-02 Pair checksum]
    U2 --> U3[UDF-03 generate, apply, verify]
    U3 --> U4[UDF-04 rebase and compact]
    U3 --> U5[UDF-05 Docs and examples]
    U4 --> U5
    U5 --> U6[UDF-06 Release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class U1 done
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### UDF-01 — Up and down files ADR

- [x] Record an inventory in the ADR: every writer and reader of the migration file format, with file and line. At least: `renderMigrationFile` (`libs/cli/src/workflow.ts`), `migrationFilename`, `baselineFilename`, `hashMigration`, `readMigrationFile`, `readCompactedBaseline`, `readDownMigration` (`lock.ts`), `migrationFiles`, `validateMigrationFiles`, `publish` (`generate.ts`), `loadRange` (`apply.ts`), `editedBody` and the rebase publication (`rebase.ts`), the CLI `compact` (`libs/cli/src/compact.ts`), every driver's `compact` and history digest, `migrationRun` and `MigrationSource` (`libs/core/src/executor.ts`), the conformance `upLine` and `source` (`libs/conformance/src/migration.ts`), `init`, and the committed example migrations under `apps/demo/examples/`.
- [x] Record an ADR (0041 unless taken: check `origin/main` and every `roadmap/*` branch first) that decides:
  - **Names.** `NNNNNN.up.sql`, `NNNNNN.down.sql`, `baseline-NNNNNN.up.sql`, `baseline-NNNNNN.down.sql`. The listing rule: which names are migrations, which are reserved for drafts (`NNNNNN-draft.up.sql`, `NNNNNN-draft.down.sql`) and how they are treated until drafts exist, and what happens to any other name.
  - **Contents.** The up file: chain header, optional decisions comment, up SQL. The down file: the dialect's down SQL as encoded, or the single `-- uncutsql-down unavailable: <reason>` line. Whether the down file has a header of its own (for example a format marker) or none, given invariant 3 already ties it to its up file.
  - **Pair checksum.** Its exact construction (for example a SHA-256 over a fixed prefix, the up file's SHA-256 and the down file's SHA-256), the core function that computes it, and how `MigrationSource` carries it. Today `migrationRun` checks `sha256(migration.sql) === migration.sha256` and each driver hashes `sql` itself; decide what replaces both, including for a down that is unavailable (the down file's bytes still count).
  - **Publication.** How `generate`, `rebase` and `compact` stage and publish two files plus the lock, and how an interrupted publication is detected (one file of a pair present).
  - **Superseded parts.** The format parts of ADR 0007 Decision 4 and ADR 0037 (file sections, item 5 of the rebase decisions), and the down-section wording of ADR 0038. Each gets an amendment note pointing to the new ADR; their other decisions stand.
  - **Language services.** What the editor and `check` do with a `.down.sql` file opened alone (it only makes sense against the schema after its up file). Decide the minimum for this roadmap (for example no false diagnostics), and leave a full down-file context to later work.
  - Implementation slices for UDF-02 to UDF-04.

[ADR 0041](../adr/0041-up-down-migration-files.md) accepted.

**Acceptance:** the ADR is accepted, it decides every item above, and the inventory covers every reader and writer found by searching for `uncutsql-down`, `uncutsql-up`, `migrationFilename`, `baselineFilename` and `hashMigration` in `libs/` and `apps/`.

**Depends on:** —

**Design:** this roadmap's Goal and scope and invariants.

### UDF-02 — Pair checksum in core and drivers

- [ ] Add the pair checksum to `libs/core` as the ADR decides, export it, and change `MigrationSource` and `migrationRun` (`libs/core/src/executor.ts`) to check it instead of the hash of `sql`.
- [ ] Use it in every driver that hashes migrations or records them in its history: SQLite, PostgreSQL, and the experimental MySQL, MariaDB, DuckDB, D1 and libSQL drivers.
- [ ] Update `libs/conformance`: remove `upLine` and build `MigrationSource` values as pairs, so every driver's conformance and native tests exercise the pair checksum, including a changed down file being refused.

**Acceptance:** `pnpm check` passes. A test in core shows that changing only the down script changes the checksum and makes `migrationRun` refuse the run. Every driver's tests pass with the new conformance helpers.

**Depends on:** UDF-01

**Design:** UDF-01 ADR.

### UDF-03 — `generate`, `apply`, `verify`

- [ ] `generate` renders and publishes the pair (`renderMigrationFile`, `publish`), with the down file as plain SQL, and writes the lock with `formatVersion: 3` and the pair checksum as `lastMigrationSha256`. The next chain header's parent is the pair checksum.
- [ ] Listing and validation (`migrationFiles`, `validateMigrationFiles`, `readBaseline`) follow the ADR's naming rule: a missing half, an orphan half and an interrupted publication each have their own message.
- [ ] Reading (`readMigrationFile`, `readCompactedBaseline`, `loadRange`) reads both files, checks the pair checksum, and reads the down script from the down file. `readDownMigration`'s envelope parsing is removed.
- [ ] `apply`, `rollback`, `verify`, `adopt`, `diff` and `status` work on pairs. `verify` checks both files' presence and the pair checksum; it keeps not replaying the down script.

**Acceptance:** `pnpm check` passes. CLI tests cover, for SQLite and PostgreSQL: generate then apply then rollback with the pair; a refused down (unavailable marker) refusing rollback with its reason; an edited down file failing `verify` and `apply`; a missing half, an orphan half and an interrupted publication.

**Depends on:** UDF-02

**Design:** UDF-01 ADR.

### UDF-04 — `rebase` and `compact`

- [ ] `rebase` writes the down file of an edited migration as `-- uncutsql-down unavailable: rebase edited statements <n>, … of the up SQL.` instead of rewriting a section (`editedBody`), carries both files of a kept migration unchanged, and recomputes the pair checksums of the moved chain.
- [ ] `compact` writes `baseline-NNNNNN.up.sql` and `baseline-NNNNNN.down.sql`, and removes both files of every compacted migration. The driver `compact` contract returns the baseline up SQL only: the SQLite and PostgreSQL drivers stop writing `-- uncutsql-down unavailable: Compacted baseline.` (`libs/sqlite-driver/src/compact.ts`, `libs/postgresql-driver/src/compact.ts`), and the CLI writes that line as the down file. Experimental drivers that implement `compact` follow.
- [ ] Rebase and compact publications are interrupted-safe for pairs, as the ADR decides.

**Acceptance:** `pnpm check` passes. The existing rebase and compact tests pass on pairs. New tests: rebase with `skip` or `retarget` leaves a kept migration's down file byte-identical and an edited one's down file with the marker; compact leaves exactly one baseline pair, and a fresh database from the baseline equals one from the full history.

**Depends on:** UDF-03

**Design:** UDF-01 ADR; [ADR 0037](../adr/0037-rebase.md) and [ADR 0033](../adr/0033-postgresql-compact.md) for the behavior that does not change.

### UDF-05 — Documentation and examples

- [ ] `libs/cli/README.md`: "Migration files and the lock", "Roll back a migration", "Rebase decisions" (the down file of an edited migration), "Compact old migrations", and any other mention of the down section. Explain that the down file can be read and reviewed, and still must not be edited once generated.
- [ ] Regenerate the committed example migrations (`apps/demo/examples/postgresql-adoption/migrations/` and any other found by the UDF-01 inventory) and update the demo README if it names files.
- [ ] Add the amendment notes to ADRs 0007, 0037 and 0038 decided in UDF-01, and update `docs/script-semantics.md` and `DEVELOPMENT.md` files that describe the embedded down section.

**Acceptance:** searching `libs/`, `apps/` and `docs/` for `uncutsql-down v1`, `-- | ` and `uncutsql-up` finds only ADRs' historical context and amendment notes. The demo examples run with the new files.

**Depends on:** UDF-03, UDF-04

### UDF-06 — Release

- [ ] Changesets ([releasing](../releasing.md)) for `@uncutsql/cli`, `@uncutsql/core`, `@uncutsql/conformance` and every driver whose contract changed. They describe the two-file format, with no upgrade path.
- [ ] Close the project: every milestone status in this roadmap is done.

**Acceptance:** `pnpm check` passes, the changesets are in the branch, and the PR description describes the two-file format.

**Depends on:** UDF-05
