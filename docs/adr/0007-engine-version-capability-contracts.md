# ADR 0007 — Engine, version, capability and provider contracts

**Accepted (DIA-07-1, 2026-11-30).** This ADR records which engine, version, capability and provider contracts SQLite and PostgreSQL justify before MySQL (DIA-10), Cloudflare D1 (DIA-12) and libSQL (DIA-13). The [multi-dialect roadmap](../roadmaps/dialects.md#dia-07--engine-version-and-capability-contracts) tracks implementation status. The decisions are based on the source at `31b77a8`, the [integration-boundary audit](../dialects-audit.md#integration-boundaries) §1–§3, and ADRs [0002](0002-multi-dialect-grammar-composition.md), [0003](0003-postgresql-schema-subset.md) and [0004](0004-postgresql-migrations-and-driver.md). Paths are relative to the repository root.

The acceptance rule is the roadmap's: every contract has at least two real consumers or one scheduled consumer. The outcome is that **no new core type is justified**. Every difference the two engines actually exhibit is either already carried by an existing member, or is read only inside the package that owns it. The decisions below record each case, the conventions that stay documented rather than typed, and the seam DIA-12 starts from.

## Context

- **The `Dialect` contract** (`libs/core/src/dialect.ts:9-39`) has two flag-like members. `supportsDropGuards?: boolean` (`:34`) has no doc comment. `emptyDatabaseSchema?: DatabaseSchema` (`:19-20`) is a value, not a capability: the model of an empty database. Two other optional members, `combineSchemas` (`:18`) and `resolveSemanticSchema` (`:31-33`), are capabilities expressed by presence; the CLI checks them where it uses them (`libs/cli/src/schema-input.ts:65-67`, `libs/cli/src/codegen.ts:114-117`).
- **The `MigrationExecutor` contract** (`libs/core/src/executor.ts:24-55`) is identified only by `dialect: string` (`:48`). Optional operations (`adopt`, `compact`, `extract`, `rollback`) are capabilities by presence, and the CLI reports "Driver does not support …" when one is missing (ADR 0004 line 341-345). `MigrationSource.sql` (`:11`) is the whole migration file: the CLI passes `file.sql` unchanged (`libs/cli/src/apply.ts:65,76,86`), headers included.
- **Plugin loading** checks only `name` (or `dialect`) and the required functions (`libs/cli/src/plugins.ts:52-67`). `UncutConfig.dialect` and `driver` are bare specifier strings with no options (`libs/cli/src/config.ts:25-26`).
- **Drop guards.** Core carries `DropGuard { table, column? }` (`libs/core/src/diff.ts:105-109`) from the `drop_if_empty` decision (`libs/core/src/decisions.ts:17,310-329`) into `DatabaseMigration.dropGuards` (`libs/core/src/migration.ts:30`). The CLI reads the flag in three places:
  - `renderUp` fails with "Dialect … does not support drop_if_empty." when guards are present and the flag is not `true` (`libs/cli/src/workflow.ts:70-77`). This is the path of decisions read from a file. It is tested (`libs/cli/tests/workflow.test.ts:45-58`).
  - `renderMigrationFile` marks the down migration unavailable when the inverted plan has guards and the flag is falsy (`workflow.ts:107-109`). No test covers it.
  - `generate` passes `dialect.supportsDropGuards === true` (`libs/cli/src/commands/generate.ts:79-84`) to the interactive prompt, which offers `drop_if_empty` only then and makes it the default (`libs/cli/src/prompts/generate.ts:19-27,43`). No test covers it. The audit's remark that the decision is offered whatever the dialect (`docs/dialects-audit.md:334`) predates this gate.

  Both dialects set the flag to `true` (`libs/sqlite/src/dialect.ts:25`, `libs/postgresql/src/dialect.ts:37`), and both lower guards inside the migration transaction: SQLite with a `CheckDrop` scratch table under `BEGIN IMMEDIATE` (`libs/sqlite/src/migration.ts:451-456,481-496,540-542`), PostgreSQL with `LockTable` and `CheckEmpty` (`libs/postgresql/src/migration/lower.ts:1225-1244`, ADR 0004 Decision 4). `libs/postgresql/tests/package.test.ts:66-70` pins the PostgreSQL value.

- **Rebuild versus ALTER.** SQLite lowering chooses `RebuildTable` for any alteration other than added columns and index changes (`libs/sqlite/src/migration.ts:292-320`). PostgreSQL never rebuilds: it lowers to granular `ALTER TABLE` and refuses what `ALTER` cannot express with diagnostics (`libs/postgresql/src/migration/plan.ts:96-103`; ADR 0004 line 451). Core's procedures exclude physical operations (`libs/core/src/migration.ts:9-10`).
- **Transactional DDL and the envelope.**
  - SQLite's `encodeMigration` emits `BEGIN;` or `BEGIN IMMEDIATE;` … `COMMIT;` (`libs/sqlite/src/migration.ts:539-545`), and `PRAGMA foreign_keys=OFF/ON` outside the envelope around rebuilds (`:632-644`). The SQLite driver's authorizer accepts exactly one envelope and only those pragmas outside it (`libs/sqlite-driver/src/script.ts:20-43`), and never executes them (`:86-97`). The driver's own `PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;` is the real transaction (`libs/sqlite-driver/src/index.ts:295`). Its compaction dump writes the same shape (`libs/sqlite-driver/src/compact.ts:42-47,78`) and replays through the same function (`:85-92`).
  - PostgreSQL's `encodeMigration` emits `BEGIN;` … `COMMIT;` with no statement outside (`libs/postgresql/src/migration/encode.ts:173-200`). Its DDL is transactional, with no implicit commit (ADR 0004 line 192). The driver requires exactly `BEGIN` first and `COMMIT` last and executes only the body (`libs/postgresql-driver/src/script.ts:236-247`, `libs/postgresql-driver/src/index.ts:110-132`).
  - Each driver depends on its own dialect package for trivia (`libs/sqlite-driver/src/script.ts:4`, `libs/postgresql-driver/src/script.ts:5`). Neither core nor the CLI reads the envelope.
- **Namespaces.** Core's model has optional namespaces (ADR 0003 line 398). SQLite refuses namespace models (`libs/sqlite/src/database.ts:187-190`) and namespace procedures (`libs/sqlite/src/migration.ts:159-176`). PostgreSQL lowers them, with diagnostics for catalogs, options and `public` (`libs/postgresql/src/migration/lower.ts:251-283`), and declares its empty baseline (`libs/postgresql/src/dialect.ts:30`), which the CLI reads in `readBaseline` (`libs/cli/src/generate.ts:132-160`).
- **Versions.** The PostgreSQL driver refuses a server whose `server_version_num` is not `18xxxx` (`libs/postgresql-driver/src/connection.ts:225-248`). It checks on every connection (`libs/postgresql-driver/src/index.ts:157`), records the version in history (`libs/postgresql-driver/src/history.ts:30,254`) and names a version change in drift errors (`index.ts:93-99`). The SQLite side has no runtime check. Its library is the one bundled with Node's `node:sqlite`, which `engines` pins to Node ≥ 24.11.0 (`libs/sqlite-driver/package.json:39-40`). No dialect package and no CLI code reads a version.
- **Migration-file headers.** The CLI writes `-- uncutsql-chain v1` (`libs/cli/src/generate.ts:287`, `libs/cli/src/compact.ts:114`), `-- uncutsql-decisions:` (`workflow.ts:84-86`), `-- uncutsql-down unavailable:`, `-- uncutsql-down v1`, `-- | ` and `-- uncutsql-up` (`workflow.ts:102-126`), and reads them back (`libs/cli/src/lock.ts:127,151-168`). Drivers receive them as comments in `MigrationSource.sql` and skip them with their dialect's trivia scanner (`libs/sqlite-driver/src/script.ts:67`, `libs/postgresql-driver/src/script.ts:88`). The SQLite driver's compaction also writes `-- uncutsql-down unavailable: Compacted baseline.` (`libs/sqlite-driver/src/compact.ts:44`), which the CLI then prefixes with the chain header (`libs/cli/src/compact.ts:113-114`). ADR 0002 asked DIA-07 to address this assumption and the envelope (`docs/adr/0002-multi-dialect-grammar-composition.md:327`).
- **Dialect identity.** `generate` writes `dialect.name` into the lock (`libs/cli/src/generate.ts:291`). `apply`, `adopt` and `compact` read the lock with `executor.dialect` (`libs/cli/src/apply.ts:155,192`, `libs/cli/src/compact.ts:79`), and a different string is refused (`libs/cli/src/lock.ts:66-72`). Each driver also stores and checks its string in its history table (`libs/sqlite-driver/src/index.ts:142,206`, `libs/postgresql-driver/src/history.ts:219,254`). No code checks that the configured driver matches the configured dialect otherwise (`docs/dialects-audit.md:344`).
- **ADR 0004** deferred engine and version profiles to this milestone (line 458) and left version ranges to it (line 248).

## Decision 1 — Inventory of the capability differences actually used

"Consumer" means code that reads the difference to decide something. The package that produces a difference is not its consumer.

| Difference                | Owner today                                                                                                                                                                                                                | Consumers                                                                                                                                                                          | Decision                                                                                                                                                                                                                             |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Drop guards               | Each dialect's lowering (`libs/sqlite/src/migration.ts:451-456`, `libs/postgresql/src/migration/lower.ts:1225-1244`); `supportsDropGuards` on both records                                                                 | CLI: `workflow.ts:70-77`, `workflow.ts:107-109`, `commands/generate.ts:83` → `prompts/generate.ts:19,43`                                                                           | **Stays a flag** (Decision 2). It is the only capability core and the CLI read, and both engines set it to `true`.                                                                                                                   |
| Rebuild versus ALTER      | Each dialect's lowering (`libs/sqlite/src/migration.ts:292-320`; `libs/postgresql/src/migration/plan.ts:96-103`)                                                                                                           | None outside the owning lowering                                                                                                                                                   | **Internal to lowering** (invariant 7). A flag would have no reader. The CLI already reports what lowering refuses through `MigrationPlanError`.                                                                                     |
| Transactional DDL         | Each dialect's encoder chooses the envelope; each driver owns the real transaction (`libs/sqlite-driver/src/index.ts:295`; `libs/postgresql-driver/src/index.ts:110-132`)                                                  | None outside the dialect–driver pair. Both engines commit each migration atomically, and the executor already reports `appliedIds` on failure (`libs/core/src/executor.ts:17-21`)  | **Internal to lowering and the driver.** MySQL's implicit commits (DIA-10) are the first case where a migration can be partly applied. DIA-10 decides whether that needs an `ExecutionResult` extension, with MySQL as its consumer. |
| Transaction envelope      | Dialect encoder (producer); the same family's drivers (consumers)                                                                                                                                                          | `libs/sqlite-driver/src/script.ts:20-43,86-97` and `compact.ts:85-92`; `libs/postgresql-driver/src/script.ts:236-247`; scheduled: the DIA-12 driver, which executes SQLite scripts | **Documented convention of each dialect family** (Decision 4). It is not a core type.                                                                                                                                                |
| Namespaces                | Model data in core (ADR 0003); support in each dialect's `toDatabaseSchema` and lowering (`libs/sqlite/src/database.ts:187-190`, `libs/sqlite/src/migration.ts:159-176`; `libs/postgresql/src/migration/lower.ts:251-283`) | CLI `readBaseline` reads `emptyDatabaseSchema` (`libs/cli/src/generate.ts:152-160`); core validation reads `namespaces` only when present                                          | **No flag.** Namespaces are model data. Unsupported namespace changes are lowering diagnostics, and the empty baseline stays the existing `emptyDatabaseSchema` value member.                                                        |
| Engine version            | The PostgreSQL driver (`libs/postgresql-driver/src/connection.ts:225-248`); Node's `engines` for SQLite (`libs/sqlite-driver/package.json:39-40`)                                                                          | None outside the driver                                                                                                                                                            | **No version contract** (Decision 3).                                                                                                                                                                                                |
| Migration-header comments | CLI (writer and reader)                                                                                                                                                                                                    | Both drivers' trivia scanners; the SQLite driver's compaction (`compact.ts:44`)                                                                                                    | **Documented CLI convention** (Decision 4).                                                                                                                                                                                          |
| Dialect identity string   | `Dialect.name`, `MigrationExecutor.dialect`, history rows                                                                                                                                                                  | `libs/cli/src/lock.ts:66-72` through `apply.ts:155,192` and `compact.ts:79`; both history readers                                                                                  | **Kept, with a documented rule** for derived targets (Decision 5).                                                                                                                                                                   |

No row has two consumers that need different values, except drop guards, which already has a member. So no capability profile, `Engine` type or `Target` type is introduced. The engine concept stays what it is today: a dialect package's lowering plus its driver package. A target is the configured `dialect` and `driver` pair (`libs/cli/src/config.ts:25-26`).

## Decision 2 — `supportsDropGuards` stays a flag

**Decision.** `Dialect.supportsDropGuards?: boolean` keeps its name, type and optionality. No profile replaces it.

**Why not a profile.** The roadmap allows a profile when two engines justify it. Both engines support guards, and no second capability has a reader in core or the CLI (Decision 1). A profile would hold one member. That is a rename that breaks every dialect record and every third-party dialect, with no new consumer.

**What the flag promises.** Slice DIA-07-2 states this in its doc comment: when `true`, `lowerMigration` turns every `DatabaseMigration.dropGuards` entry into a check that runs in the migration's transaction, before any drop. The check aborts the whole migration if the table has a row, or the column has a non-NULL value. When absent or `false`, a migration with guards is refused before lowering.

**How the CLI uses it.** The behavior stays as it is:

- **Interactive `generate`.** `drop_if_empty` is offered, first and as the default, only when the flag is `true` (`libs/cli/src/prompts/generate.ts:19-27,43`).
- **Decisions from a file.** A `drop_if_empty` answer for a dialect without the flag fails before lowering (`libs/cli/src/workflow.ts:70-77`). DIA-07-2 makes the message actionable: "Dialect <name> does not support drop_if_empty; answer drop or rename instead."
- **Down migrations.** A down plan that needs guards on such a dialect is recorded as unavailable with a reason (`workflow.ts:107-109`), never as an unguarded drop (invariant 10).

The three reads use `=== true`, `!== true` and a falsy test. These agree for a boolean or absent member, and the loader does not validate optional members (`libs/cli/src/plugins.ts:52-67`). They are left unchanged.

**Breaking changes.** None for `@uncutsql/core`, `@uncutsql/sqlite`, `@uncutsql/postgresql` or `@uncutsql/cli`.

**When to revisit.** A profile becomes justified when a second capability has a reader outside its own package, and two targets give it different values. The first candidate is a D1 target that cannot run SQLite's guard, if DIA-12 verifies that. Even then, that target exports its own record with `supportsDropGuards: false` (Decision 5). That is still one flag.

## Decision 3 — No version contract

**Decision.** No `Version` concept enters core, the `Dialect` record or the executor.

- **Where version checks live.** In drivers, the only code that sees the server. The PostgreSQL driver keeps its exact-major check and history column (`libs/postgresql-driver/src/connection.ts:225-248`, `history.ts:30,254`). The SQLite driver keeps relying on the SQLite library that its Node `engines` range bundles (`libs/sqlite-driver/package.json:39-40`), with no runtime check.
- **Why.** Each engine supports exactly one version, so no code chooses between versions. Lowering assumes the supported version: PostgreSQL 18 behavior is listed in ADR 0004 line 248. Dialects cannot observe the server, because `generate` loads no driver (`docs/dialects-audit.md:342`). So a version visible to lowering would have to be configuration, and dialects take no options today (`libs/cli/src/config.ts:25-26`).
- **Documentation.** DIA-07-3 states the supported engine version, and where it is enforced, in each driver README.
- **When to introduce one.** When one dialect package must lower differently for two versions of one engine, both of which it supports. Examples are PostgreSQL 17 and 18, or two MySQL versions in DIA-10. That task designs how the target version reaches lowering, either as dialect options or as one record per version, with both versions as consumers. A newer server alone does not qualify: the driver refuses it, as today.

## Decision 4 — Header comments and the transaction envelope stay documented conventions

**Migration-header comments: a CLI convention.**

- Every line the CLI adds to a migration file starts with `-- ` (two hyphens and a space), and the CLI is their only writer and reader. The one exception is the SQLite driver's compaction header (`libs/sqlite-driver/src/compact.ts:44`), which the CLI reads back. It stays, as part of what `compact` returns.
- **Engine requirement.** The executed text (`MigrationSource.sql`) includes these lines, so every target engine must treat `--` up to the end of the line as a comment, and its driver must skip them.
  - SQLite and PostgreSQL do, through `skipSqliteTrivia` and `skipPostgresTrivia`.
  - The required space after `--` is what MySQL and MariaDB require for this comment style ([MySQL comment syntax](https://dev.mysql.com/doc/refman/8.4/en/comments.html)). The scheduled DIA-10 and DIA-11 targets therefore need no other form.
  - DIA-12 verifies that the D1 execution path accepts these lines, as part of its restriction check.
- **No `Dialect.lineComment` member.** It would have no consumer with a different value.
- **Documentation.** DIA-07-2 documents the header lines and their engine requirement in `libs/cli/README.md`. DIA-07-3 adds driver tests that run a script carrying the full header set.
- **Amendment (UDF-05, [ADR 0041](0041-up-down-migration-files.md#amendments-for-udf-05)).** “The CLI writes and reads the chain and optional decisions comments in the up file and the unavailable reason in the down file. Every CLI metadata line begins with `-- `. Drivers skip up metadata as SQL comments, and compact returns baseline up SQL. The CLI writes the baseline down marker.” This supersedes the driver exception and the description of which lines appear in executed SQL. The dialect transaction-envelope convention stands.

**Transaction envelope: a convention of each dialect family.**

- Lowering chooses the envelope (invariant 7), and the paired driver recognizes it and owns the real transaction (invariant 8). The two are coupled through the dialect package, which the driver already depends on. Core and the CLI never read it.
- Today each format has exactly one consuming driver. SQLite's gains a second, scheduled consumer: the DIA-12 driver, which receives SQLite scripts.
- **No core type.** A core type, such as `Dialect.transaction: { begin, commit }` or an executor that receives the plan, would make core describe SQL statements, against invariant 7. It would also bypass the checksummed file, which is what the user reviews and the driver executes.
- **Documentation.** DIA-07-3 documents each script format in its dialect README, under "Migration script format":
  - SQLite: one `BEGIN` or `BEGIN IMMEDIATE`/`COMMIT` envelope; only `PRAGMA foreign_keys=OFF` before it and `=ON` after it; `-- WARNING:` lines and the rebuild comment first; the scratch and guard tables in `temp`.
  - PostgreSQL: exactly `BEGIN` first and `COMMIT` last; the allowlist; the guard forms.

  These sections are the contract a second driver reads. A change to either format is a breaking change of that dialect package, recorded in its README.

## Decision 5 — The provider seam for DIA-12

**Scheduled consumer:** DIA-12 (Cloudflare D1). The seam names only what DIA-12 can use without a change to core or the CLI. It assumes no D1 behavior: which branch DIA-12 takes depends on the restrictions it verifies first, which are its first roadmap item.

1. **A provider target is a `dialect` and `driver` pair.** It is configured like any other (`libs/cli/src/config.ts:25-26`). Its driver implements `MigrationExecutor` (`libs/core/src/executor.ts:24-55`), with any unsupported optional operation left out, as PostgreSQL does (ADR 0004 line 336-345). No `provider` field and no `Provider` or `Target` type is added.
2. **Connection.** The driver parses its own `target` string and reads secrets from the environment, as the PostgreSQL driver does with `PGPASSWORD` (ADR 0004 line 242). If one string cannot address a D1 database, DIA-12 proposes driver options in configuration, with D1 as their consumer, in its own ADR.
3. **Dialect record.** When SQLite's lowering and encoding are valid on the provider, the target reuses `@uncutsql/sqlite`'s `dialect` unchanged. Otherwise the provider package exports its own `Dialect` record, composed from SQLite's public exports: `lowerMigration`, `encodeMigration`, `MigrationPlan`, `MigrationOperation`, `MigrationDiagnostic` and `MigrationPlanError` (`libs/sqlite/src/index.ts:150-158`).
   - Its `lowerMigration` can inspect SQLite's plan and fail with `MigrationPlanError` diagnostics for operations the provider cannot run, such as a `RebuildTable`. This is the "explicit diagnostics" branch of DIA-12's second item, and it needs no SQLite change.
   - It sets `supportsDropGuards` to what the provider verifiably supports.
   - The "lowering variant" branch, a different encoding inside SQLite, is designed by DIA-12 from its verified restrictions. It is expressed as an explicit parameter of SQLite's encoder that does not name the provider (invariant 1).
4. **Identity.** `Dialect.name` and `MigrationExecutor.dialect` name the format of the scripts and lock models; core and the CLI compare them only for equality (`libs/cli/src/lock.ts:66-72`).
   - A target that reuses SQLite's record keeps `"sqlite"`.
   - A target whose record can produce scripts that the `"sqlite"` driver would refuse, or whose driver refuses scripts that SQLite's record produces, uses its own name. Its driver declares the same name, so a mismatched pair is refused when the lock is read, before any statement runs.
   - DIA-12 chooses that name. A driver must still refuse any statement it cannot run with an actionable error (invariant 10), because a lock is only checked at its tip.
5. **Script format.** The DIA-12 driver consumes the SQLite script format documented by Decision 4.

DIA-13 (libSQL) is an engine target, not a provider. It composes its grammar through SQLite's override hooks (ADR 0002) and exports its own record and name. This ADR adds nothing for it.

## Decision 6 — Implementation slices

Each slice fits one session and ends with `pnpm check` green. It updates the DIA-07 status in `docs/roadmaps/dialects.md`. No slice adds a core type or changes a public signature.

1. **DIA-07-2 — Drop-guard contract and CLI conventions.**
   - Files: `libs/core/src/dialect.ts` and `libs/core/src/executor.ts`, doc comments only:
     - `supportsDropGuards`: Decision 2's promise;
     - `MigrationExecutor.dialect`: equal to the `Dialect.name` that produced the lock, compared only for equality (Decision 5, item 4);
     - `MigrationSource.sql`: the whole file, with the CLI's `-- ` header lines.
   - Files: `libs/cli/src/workflow.ts` (the actionable message of Decision 2) and `libs/cli/README.md` (the migration-file header lines and their engine requirement, Decision 4).
   - Tests in `libs/cli/tests/`:
     - the interactive prompt omits `drop_if_empty` when the flag is not `true` and offers it first when it is. Drive `promptDecisions` with non-TTY input, or export `chooseResolution` for the test.
     - `renderMigrationFile` writes `-- uncutsql-down unavailable:` with the guard reason when the down plan has guards and the dialect lacks the flag;
     - the existing `workflow.test.ts:57` assertion, extended to the new message.
2. **DIA-07-3 — Script formats and version documentation.**
   - Files: `libs/sqlite/README.md` and `libs/postgresql/README.md`, a "Migration script format" section each (Decision 4).
   - Files: `libs/sqlite-driver/README.md` and `libs/postgresql-driver/README.md`, the supported engine version and where it is enforced (Decision 3).
   - Tests:
     - `libs/sqlite-driver/tests/executor.test.ts`: a migration whose text carries the chain, decisions and `down v1` header lines is applied, and its rollback executes the down body;
     - `libs/postgresql-driver/tests/script.test.ts`, without a server: `scriptBody` accepts the same header set and returns only the body statements.
3. **DIA-07-4 — Closure.**
   - Files: `docs/roadmaps/dialects.md`, with the DIA-07 items, Outcome and Status, and the Engine and Version rows of the Concepts table pointing to this ADR.
   - Files: `docs/architecture.md`, one paragraph under "Portable engine and dialect adapters" that points to this ADR.
   - Checks: the full `pnpm check`, and greps confirming that `libs/core/src` gained no exported type and still contains no `sqlite`, `postgres`, `pg_` or `public` token.

## Rejected alternatives

- **A capability profile in core**, for example:

  ```ts
  readonly capabilities?: {
    readonly dropGuards: boolean;
    readonly namespaces: boolean;
    readonly transactionalDdl: boolean;
    readonly tableRebuild: boolean;
  };
  ```

  Only `dropGuards` has a reader outside its package. The CLI could read the other members only to branch on migration strategy, which invariant 7 assigns to lowering. A one-member profile breaks every dialect record and gains nothing.

- **A `transactionalDdl` flag read by the CLI** to warn about partial application. Both engines are transactional, and partial application is reported through `ExecutionResult` already. DIA-10 decides with MySQL as the consumer.
- **A version contract**: a `versions` member on `Dialect`, or a `serverVersion` operation on the executor. Nothing would read either value. The driver already refuses unsupported servers (Decision 3).
- **`Engine` and `Target` types.** The engine's semantics live in its dialect's lowering and its driver. A target is the configured pair. Neither has a reader as a value.
- **A core transaction envelope, or executing plans instead of files.** See Decision 4. The checksummed file is what the user reviews and what the driver must execute.
- **`Dialect.lineComment`, or headers in a sidecar file.** Every target in the roadmap accepts `-- ` comments. A sidecar would break the single checksummed artifact (`libs/cli/src/workflow.ts:90`).
- **A `provider` member on `MigrationExecutor`, or driver options in configuration now.** They have no consumer until DIA-12 has verified what D1 needs (Decision 5, item 2).
- **SQLite encoder parameters for D1 now**, such as a foreign-key toggling strategy. They would assume unverified D1 behavior.

## Consequences

- Core, the CLI and both dialects keep their public API. DIA-07 adds doc comments, one clearer CLI message, documentation of the conventions and the tests that pin them.
- The two conventions that ADR 0002 flagged, header comments and the transaction envelope, become documented package contracts with tests, rather than implicit assumptions.
- DIA-12 starts from existing seams: the executor contract, a composed dialect record and the identity rule. Any new contract it needs is justified by the D1 restrictions it has verified.
- Version and transactional-DDL contracts are deferred to the first target with two consumers: DIA-10 for implicit commits, and the first multi-version dialect for versions.
- The roadmap's Concepts table no longer names PostgreSQL as the first target requiring an Engine concept. DIA-07-4 updates it.
