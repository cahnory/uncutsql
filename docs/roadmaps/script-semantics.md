# SQL script semantics roadmap

## Goal and scope

UncutSQL understands any SQL script it reads as a sequence of statements that change a structure. The structural schema of a script is what its statements produce, applied in order. A schema file, one migration file, and a chain of migrations are all scripts in the same language. For example, `CREATE TABLE a (id int); ALTER TABLE a ADD COLUMN b text;` has the same structural schema as `CREATE TABLE a (id int, b text);`.

The end goal is to understand every statement of each dialect. This roadmap covers the first part, ordered by what unblocks the most:

1. **Every statement the migration generators emit**, in every dialect (SQLite, D1, libSQL, PostgreSQL, MySQL, MariaDB, DuckDB). This includes `ALTER`, `DROP` and `RENAME` statements, the SQLite table rebuild (`CREATE` a temporary table, `INSERT … SELECT`, `DROP`, `ALTER TABLE … RENAME TO`), data statements and transaction statements.
2. **Schema files** may contain the same statements. Code generation, `generate`, `verify` and the language services all use the final structure.
3. **Chain verification:** `uncutsql verify` computes the structure of the migration chain from its SQL and checks it against the headers and the lock.
4. **`rebase`:** moves a branch's unmerged migrations on top of another chain by replaying their SQL, with rebase decisions when a statement no longer applies.

Today, the SQLite, MySQL and DuckDB schema languages accept only `CREATE` statements. PostgreSQL also accepts some `ALTER TABLE` and `ALTER SEQUENCE` forms (`libs/postgresql/src/codecs/alter-table.ts`, `alter-sequence.ts`). Each migration starts with `-- uncutsql-chain v1 <parent sha256> <schema digest>` (`libs/cli/src/generate.ts`), may hold `-- uncutsql-decisions: <json>` and a commented down section (`libs/cli/src/workflow.ts`). `apply` checks the parent hashes (`libs/cli/src/apply.ts`).

Terms used in this roadmap:

- **Static replay:** computing the structural schema of a script from its SQL text, through the dialect's `parse` and `toDatabaseSchema`, without a database.
- **Native replay:** running migrations on a real database and reading its schema back, as `adopt` and `compact` do today ([ADR 0032](../adr/0032-postgresql-adopt.md), [ADR 0033](../adr/0033-postgresql-compact.md), `ReplayOptions` in `libs/core/src/executor.ts`). This roadmap does not change native replay. Tests use it as an oracle for static replay.

## Architectural invariants

1. One language. Schema files, migration files and concatenated chains go through the same `Dialect.parse` and `Dialect.toDatabaseSchema`. There is no migration-only parser, mode or flag.
2. Structure comes from SQL statements only. Static replay never reads the lock snapshot, Git, or comments (`-- uncutsql-chain`, `-- uncutsql-decisions`, the down section) to compute a structure. It is seeded with the externals that the schema files declare with `DECLARE EXTERNAL` ([ADR 0036 amendment](../adr/0036-script-semantics.md#amendment-2026-12-03-scr-14-1--externals-in-static-replay)). Commands may still compare the result with the lock or a header.
3. Statements apply in source order. Several documents apply in `Dialect.combineSchemas` order.
4. A statement whose precondition fails (missing object, existing object, incompatible change) is an error located at that statement. It is never skipped or applied partly.
5. Two structures are equal when `diffDatabases` reports no change between them after the dialect's normal form, which ignores only distinctions the engine does not store ([ADR 0036](../adr/0036-script-semantics.md) Decision 5). `generate` still compares raw models with `diffDatabases`.
6. Every generated migration can be replayed statically. For every conformance fixture, the static replay of the generated up file gives the fixture's model, and the up file followed by the teardown file gives the baseline.
7. The [dialects roadmap invariants](dialects.md#architectural-invariants) apply, in particular: core never interprets SQL text, a base dialect never branches on its derivatives, shared components are extracted only when two dialects need them, and parsing and encoding stay symmetrical for every new statement.
8. Left open on purpose: how decisions and object identity (renames) are tracked across migrations, whether by reading the SQL or by metadata. No task decides it, adds metadata for it, or infers renames across migrations. Rebase decisions are resolved by the user, with no suggestions.
9. Existing behavior does not change unless a milestone says so: the lock format, the `uncutsql-chain v1` header, `apply`, `adopt`, `compact` and native replay. SCR-14 adds that `verify` needs a dialect and reads the schema files, and that `generate` needs confirmation to write a new or changed external into the lock; the lock format, the chain header and native, adopt and compact replay do not change.
10. User-facing documentation describes statements that are not understood yet as "not supported yet", never as excluded.

## Milestones

| ID     | Depends on                             | Deliverable                         | Status  |
| ------ | -------------------------------------- | ----------------------------------- | ------- |
| SCR-01 | —                                      | Script semantics ADR                | ✅ Done |
| SCR-02 | SCR-01                                 | Static replay conformance checks    | ✅ Done |
| SCR-03 | SCR-02                                 | SQLite                              | ✅ Done |
| SCR-04 | SCR-03                                 | D1 and libSQL                       | ✅ Done |
| SCR-05 | SCR-02                                 | PostgreSQL                          | ✅ Done |
| SCR-06 | SCR-02                                 | MySQL and MariaDB                   | ✅ Done |
| SCR-07 | SCR-02                                 | DuckDB                              | ✅ Done |
| SCR-08 | SCR-03, SCR-05                         | Language services                   | ✅ Done |
| SCR-09 | SCR-04, SCR-05, SCR-06, SCR-07, SCR-14 | Chain verification                  | ✅ Done |
| SCR-10 | SCR-01                                 | Rebase ADR                          | ✅ Done |
| SCR-11 | SCR-09, SCR-10                         | `rebase` command                    | ✅ Done |
| SCR-12 | SCR-08, SCR-11, SCR-13, SCR-15         | Release                             | ✅ Done |
| SCR-13 | SCR-09                                 | Externals at up and down            | ✅ Done |
| SCR-14 | SCR-05                                 | Externals in static replay (design) | ✅ Done |
| SCR-15 | —                                      | Waiting for the migration lock      | ✅ Done |

```mermaid
flowchart TD
    S1[SCR-01 Semantics ADR] --> S2[SCR-02 Conformance checks]
    S2 --> S3[SCR-03 SQLite]
    S3 --> S4[SCR-04 D1 and libSQL]
    S2 --> S5[SCR-05 PostgreSQL]
    S2 --> S6[SCR-06 MySQL and MariaDB]
    S2 --> S7[SCR-07 DuckDB]
    S3 --> S8[SCR-08 Language services]
    S5 --> S8
    S4 --> S9[SCR-09 Chain verification]
    S5 --> S9
    S6 --> S9
    S7 --> S9
    S5 --> S14[SCR-14 Externals in static replay]
    S14 --> S9
    S1 --> S10[SCR-10 Rebase ADR]
    S9 --> S11[SCR-11 rebase command]
    S10 --> S11
    S8 --> S12[SCR-12 Release]
    S11 --> S12
    S9 --> S13[SCR-13 Externals at up and down]
    S13 --> S12
    S15[SCR-15 Migration lock wait] --> S12
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class S1,S2,S3,S4,S5,S6,S7,S8,S9,S10,S11,S12,S13,S14,S15 done
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### SCR-01 — Script semantics ADR

- [x] Record an inventory in `docs/script-semantics.md`: for each dialect and derived target, every statement form its migration lowering and encoding can emit (with the source file that emits it), and every statement form its schema language accepts today.
  - Done (SCR-01-1): [inventory](../script-semantics.md).
- [x] Record an ADR (next free number in `docs/adr/` on this branch and on `main`) that decides:
  - statement classes (structural, data, session and transaction, not supported yet); which data and session statements a schema file may contain, with diagnostics; structural preconditions and diagnostics (invariant 4); per-dialect multi-statement patterns (SQLite rebuild, PostgreSQL enum and type changes); structural equality (invariant 5); language services inside a script; `verify` (SCR-09) on unsupported statements; implementation slices for SCR-03 to SCR-07.
  - Done (SCR-01-1): [ADR 0036](../adr/0036-script-semantics.md); Decision 5 compares structures with `diffDatabases` after a per-dialect normal form, amending invariant 5.

**Acceptance:** the ADR is accepted, it decides every item above, and the inventory lists every dialect and derived target.

**Depends on:** —

**Design:** [ADR 0036](../adr/0036-script-semantics.md). Decided: the rule in Goal and scope and invariants 1 to 4 and 6 to 10; Decision 5 amends invariant 5. Out of this ADR: cross-migration decision and identity tracking (invariant 8).

### SCR-02 — Static replay conformance checks

- [x] Add a static replay check to `libs/conformance` next to `migrationFiles` (`libs/conformance/src/migration.ts`): for each schema fixture, `toDatabaseSchema(parse(up file))` equals the fixture's model, and `toDatabaseSchema(parse(up file + teardown file))` equals the baseline, with the equality decided by SCR-01.
  - Done (SCR-02-1): [`replayConformance`](../../libs/conformance/README.md), with core `diffStructures`.
- [x] Add equivalence fixtures in the format the ADR decides: pairs of scripts that must give equal structures (for example `CREATE TABLE` + `ALTER TABLE … ADD COLUMN` against one `CREATE TABLE`).
  - Done: SQLite, D1, libSQL (SCR-02-2, [shared pairs](../../libs/sqlite/DEVELOPMENT.md#verification)); PostgreSQL, MySQL, MariaDB, DuckDB (SCR-02-3, [PostgreSQL pairs](../../libs/postgresql/DEVELOPMENT.md#verification)).
- [x] Wire the check into each dialect's conformance test with an explicit list of fixtures not replayable yet. Each dialect milestone empties its own list.
  - Done: SQLite, D1, libSQL (SCR-02-2); PostgreSQL, MySQL, MariaDB, DuckDB (SCR-02-3), whose lists map failing fixtures to the fixing slice. `@uncutsql/core` changeset is `minor` (SCR-02-4).

**Acceptance:** `pnpm check` passes. Every dialect's conformance test runs the check, and the lists of fixtures not replayable yet are explicit in the test files.

**Depends on:** SCR-01

**Design:** SCR-01 ADR.

### SCR-03 — SQLite

- [x] Parse, encode and format every statement form of the SQLite inventory, symmetrically (dialects invariant 6), in `libs/sqlite`.
- [x] Apply them in `toDatabaseSchema` in source order, with the preconditions and diagnostics of the ADR, including the rebuild pattern of `libs/sqlite/src/rebuild.ts`.
  - SCR-03-1: source order, statement locations, session statements ([notes](../../libs/sqlite/DEVELOPMENT.md#static-replay-adr-0036-s3-1)).
  - SCR-03-2: four `DROP` forms, end resolution of dropped references ([notes](../../libs/sqlite/DEVELOPMENT.md#static-replay-drops-adr-0036-s3-2)).
  - SCR-03-3: `ALTER TABLE … RENAME TO` and `ADD COLUMN` ([notes](../../libs/sqlite/DEVELOPMENT.md#static-replay-alter-table-adr-0036-s3-3)).
  - SCR-03-4: data statements, system relations; SQLite, D1, libSQL not-replayable lists empty ([notes](../../libs/sqlite/DEVELOPMENT.md#static-replay-data-statements-adr-0036-s3-4)).
- [x] Accept them in schema files as the ADR decides; document them in `libs/sqlite/README.md`.
- [x] Compare static replay with native replay on the conformance fixtures in `libs/sqlite-driver` (in-memory database).
  - SCR-03-5: static and native replay agree, no SQLite normal form needed ([notes](../../libs/sqlite/DEVELOPMENT.md#static-replay-native-comparison-adr-0036-s3-5)).
  - SCR-03-6: `IF NOT EXISTS` over an equal object is a no-op, over a different one `IgnoredIfNotExists`.

**Acceptance:** `pnpm check` passes. The SQLite list of fixtures not replayable yet is empty, and the equivalence fixtures pass. On every conformance fixture, static replay equals the model the SQLite driver reads back after native replay.

**Depends on:** SCR-02

**Design:** SCR-01 ADR and its SQLite slice.

### SCR-04 — D1 and libSQL

- [x] Cover the statement forms that the D1 and libSQL lowering profiles emit differently from SQLite (for example `INSERT` instead of `INSERT OR ROLLBACK` in the rebuild copy), in `libs/d1` and `libs/libsql`, without SQLite branching on them.
  - Done: D1 and libSQL scripts replay, both lists empty ([D1 notes](../../libs/d1/DEVELOPMENT.md#static-replay-adr-0036-s4-1), [libSQL notes](../../libs/libsql/DEVELOPMENT.md#static-replay-adr-0036-s4-2)).
- [x] Document accepted statements in their README.md.

**Acceptance:** `pnpm check` passes, and the D1 and libSQL lists of fixtures not replayable yet are empty.

**Depends on:** SCR-03

**Design:** SCR-01 ADR; [dialects roadmap](dialects.md#dia-12--cloudflare-d1-provider-target) for how these targets derive from SQLite.

### SCR-05 — PostgreSQL

- [x] Parse, encode and format every statement form of the PostgreSQL inventory in `libs/postgresql`, extending the existing `ALTER TABLE` and `ALTER SEQUENCE` codecs.
- [x] Apply them in `toDatabaseSchema` in source order, with the preconditions and diagnostics of the ADR, including types, enums, sequences, functions and comments.
- [x] Accept them in schema files as the ADR decides; document them in `libs/postgresql/README.md`.
- [x] Compare static replay with native replay on the conformance fixtures in the `libs/postgresql-driver` native tests.
  - SCR-05-1, SCR-05-2: table, column and constraint drops and renames, `ADD COLUMN`, every `ALTER COLUMN` action ([notes](../../libs/postgresql/DEVELOPMENT.md#static-replay-tables-and-columns-adr-0036-s5-1)).
  - SCR-05-3: index, view and trigger drops ([notes](../../libs/postgresql/DEVELOPMENT.md#static-replay-indexes-views-and-triggers-adr-0036-s5-2)).
  - SCR-05-4: `DROP TYPE` and type and enum value renames ([notes](../../libs/postgresql/DEVELOPMENT.md#static-replay-types-and-enums-adr-0036-s5-3)).
  - SCR-05-5: `DROP SEQUENCE`, `ALTER SEQUENCE` actions and `DROP FUNCTION` ([notes](../../libs/postgresql/DEVELOPMENT.md#static-replay-sequences-and-functions-adr-0036-s5-4)).
  - SCR-05-6: schema and extension changes and comment removal ([notes](../../libs/postgresql/DEVELOPMENT.md#static-replay-schemas-extensions-and-comments-adr-0036-s5-5)).
  - SCR-05-7: session, data and drop-guard statements, temporary tables, normal form and native comparison; no fixture left unreplayable ([notes](../../libs/postgresql/DEVELOPMENT.md#static-replay-session-data-and-normal-form-adr-0036-s5-6)).

**Acceptance:** `pnpm check` passes. The PostgreSQL list of fixtures not replayable yet is empty, the equivalence fixtures pass, and the native comparison passes where the native tests run.

**Depends on:** SCR-02

**Design:** SCR-01 ADR and its PostgreSQL slice; [ADR 0024](../adr/0024-postgresql-managed-scope-and-external-objects.md) for external objects.

### SCR-06 — MySQL and MariaDB

- [x] Parse, encode and format every statement form of the MySQL inventory in `libs/mysql`, including `CHANGE`, `MODIFY`, `RENAME TABLE` and `RENAME INDEX`, and apply them in `toDatabaseSchema`.
  - SCR-06-1: source-order replay with statement locations, `ALTER DATABASE` and `DROP DATABASE`, MariaDB included ([notes](../../libs/mysql/DEVELOPMENT.md#static-replay-databases-adr-0036-s6-1)).
  - SCR-06-2: `DROP TABLE`, `RENAME TABLE` and `DROP VIEW` replay ([notes](../../libs/mysql/DEVELOPMENT.md#static-replay-tables-and-views-adr-0036-s6-2)).
  - SCR-06-3: `ALTER TABLE` column actions replay ([notes](../../libs/mysql/DEVELOPMENT.md#static-replay-columns-adr-0036-s6-3)).
  - SCR-06-4: key and constraint actions and drop guards replay; MySQL list empty ([notes](../../libs/mysql/DEVELOPMENT.md#static-replay-keys-and-constraints-adr-0036-s6-4)).
- [x] Cover the forms MariaDB emits differently, in `libs/mariadb`, without MySQL branching on it.
  - SCR-06-5: `DROP CONSTRAINT` and MariaDB replay rules through generic hooks; MariaDB list empty ([notes](../../libs/mariadb/DEVELOPMENT.md#static-replay-adr-0036-s6-5)).
  - SCR-06-6: a MariaDB column CHECK reading another column refuses that column's drop (1054).
- [x] Accept them in schema files as the ADR decides; document them in both README.md files.

**Acceptance:** `pnpm check` passes, and the MySQL and MariaDB lists of fixtures not replayable yet are empty.

**Depends on:** SCR-02

**Design:** SCR-01 ADR and its MySQL slice; [ADR 0010](../adr/0010-mysql-migrations-and-driver.md), [ADR 0012](../adr/0012-mariadb-target.md).

### SCR-07 — DuckDB

- [x] Parse, encode and format every statement form of the DuckDB inventory in `libs/duckdb`, including its rebuild through a temporary table, and apply them in `toDatabaseSchema`.
  - SCR-07-1: source-order replay, `BEGIN`/`COMMIT` and the four `DROP` forms; H3 confirmed ([notes](../../libs/duckdb/DEVELOPMENT.md#static-replay-source-order-session-and-drops-adr-0036-s7-1)).
  - SCR-07-2: every `ALTER TABLE` action; H7 confirmed and corrected; native lowering of some column drops and retypes on indexed tables still open ([notes](../../libs/duckdb/DEVELOPMENT.md#static-replay-alter-table-adr-0036-s7-2)).
  - SCR-07-3: rebuild and drop guards replay, normal form sorts table constraints; H9 confirmed, DuckDB list empty ([notes](../../libs/duckdb/DEVELOPMENT.md#static-replay-rebuild-drop-guard-and-normal-form-adr-0036-s7-3)).
- [x] Accept them in schema files as the ADR decides; document them in `libs/duckdb/README.md`.

**Acceptance:** `pnpm check` passes, and the DuckDB list of fixtures not replayable yet is empty.

**Depends on:** SCR-02

**Design:** SCR-01 ADR and its DuckDB slice; [ADR 0014](../adr/0014-duckdb-migrations-and-driver.md).

### SCR-08 — Language services

- [x] Report the diagnostics of failed preconditions at their statement in the SQLite and PostgreSQL language services.
- [x] Apply the ADR's decisions on what completion, hover, go-to-definition and rename see inside a script, including objects changed by `ALTER` or `RENAME`.
- [x] Cover each decision with unit tests in each service and in the extension-host test (`pnpm --filter uncutsql-vscode check:editor`).
- [x] VS Code: say "has errors" for suspended checks and refused rename, since they also cover failed preconditions (wording only). Done.

Limits recorded for [SQLite](../../libs/sqlite/DEVELOPMENT.md#language-service-inside-a-script-adr-0036-decision-6) and [PostgreSQL](../../libs/postgresql/DEVELOPMENT.md#language-service-inside-a-script-adr-0036-decision-6).

**Acceptance:** `pnpm check` and `pnpm --filter uncutsql-vscode check:editor` pass. A schema file that adds a column with `ALTER TABLE` offers that column at the completion sites of [ADR 0025](../adr/0025-language-service-completion.md), as the ADR decides.

**Depends on:** SCR-03, SCR-05

**Design:** SCR-01 ADR; [ADR 0006](../adr/0006-language-service-dialect-selection.md), [ADR 0018](../adr/0018-language-service-rename.md), [ADR 0025](../adr/0025-language-service-completion.md).

### SCR-14 — Externals in static replay (design)

Generated PostgreSQL migrations carry no `DECLARE EXTERNAL`, so a valid chain that uses an external type or table does not replay on its own (`UndeclaredType`, `UndeclaredTable`).

- [x] Amend invariants 2 and 9 and [ADR 0036](../adr/0036-script-semantics.md) Decision 7, and note the change in [ADR 0024](../adr/0024-postgresql-managed-scope-and-external-objects.md). Decided, to be recorded:
  - Recorded in the [ADR 0036 amendment](../adr/0036-script-semantics.md#amendment-2026-12-03-scr-14-1--externals-in-static-replay): replay is seeded from schema-file externals; a declaration stays while any migration since the baseline relies on it (`compact` frees it, `verify` fails otherwise); `generate` asks for confirmation before it writes new or changed externals into the lock; `verify` fails when no dialect is configured.
- [x] Decide the implementation slices (core `Dialect` input, `libs/postgresql`, `generate` confirmation, SCR-09) and the confirmation flag.
  - Same amendment: the flag is `--confirm-externals`, and it sets the slices, SCR-09 included.

**Acceptance:** the amendments are accepted and decide every item above.

**Depends on:** SCR-05

**Design:** this milestone's decided list; [ADR 0024](../adr/0024-postgresql-managed-scope-and-external-objects.md), [ADR 0036](../adr/0036-script-semantics.md).

### SCR-09 — Chain verification

Slices, files and test scenarios: A6 of the [ADR 0036 amendment](../adr/0036-script-semantics.md#amendment-2026-12-03-scr-14-1--externals-in-static-replay).

- [x] SCR-09-1: seed static replay with externals (`libs/core`, `libs/postgresql`).
  - Done: `toDatabaseSchema` takes `options.externals` ([notes](../../libs/postgresql/DEVELOPMENT.md#seeded-externals)); core exports `changedExternals`.
- [x] SCR-09-2: `uncutsql verify` statically replays the chain, handles statements not supported yet as Decision 7 says, and checks that the replayed tip is structurally equal to the lock's `database`; document the check in `libs/cli/README.md`.
  - Done ([notes](../../libs/cli/DEVELOPMENT.md#static-replay-in-verify)).
- [x] SCR-09-3: verify a chain from a compacted baseline.
  - Done; a SQLite baseline with rows or `AUTOINCREMENT` tables only gets the "not supported yet" warning.
- [x] SCR-09-4: `generate` confirms new or changed externals (`--confirm-externals`).
  - Done ([notes](../../libs/cli/DEVELOPMENT.md#confirmation-of-externals)).
- [x] SCR-09-5: add the missing `@uncutsql/cli` changeset for `generate`'s externals confirmation.
  - Done: `.changeset/generate-confirm-externals.md`.

**Acceptance:** `pnpm check` passes. CLI tests cover, for SQLite and PostgreSQL: a valid chain, an edited non-tip migration, a lock snapshot that differs from the chain, a compacted baseline, and a migration with a statement not supported yet. They also cover the confirmation of externals.

**Depends on:** SCR-04, SCR-05, SCR-06, SCR-07, SCR-14

**Design:** SCR-01 ADR; SCR-14 amendment.

### SCR-10 — Rebase ADR

- [x] Record an ADR (next free number in `docs/adr/` on this branch and on `main`) for `uncutsql rebase`. Decided, to be recorded:
  - Done (SCR-10-1): [ADR 0037](../adr/0037-rebase.md) records the branch's own migrations (after the common hash prefix), statement-by-statement replay on the target chain's static replay, renumbering with a rewritten header and lock on success, rebase decisions (`retarget`, `skip`, `regenerate`, `pending` by default, no suggestions) on failure, the final check against the schema sources, and rebase only for migrations not on a shared database (documented, not detected).
- [x] Decide, in the same ADR:
  - Done (SCR-10-1): a `--onto` directory (no lock history read from Git), a separate `uncutsql.rebase.json`, the decisions comment kept, stop only when the final check fails, and slices SCR-11-1 to SCR-11-5.

**Acceptance:** the ADR is accepted and decides every item above.

**Depends on:** SCR-01

**Design:** [ADR 0037](../adr/0037-rebase.md), on this milestone's decided list and [ADR 0036](../adr/0036-script-semantics.md). Out of it: cross-migration identity and decision tracking (invariant 8).

### SCR-11 — `rebase` command

- [x] Implement `uncutsql rebase` in `libs/cli` as the SCR-10 ADR decides, with rebase decisions in the decision flow (`libs/cli/src/decision-file.ts`, `libs/cli/src/commands/decision-flags.ts`) and the interactive prompt.
  - Done (SCR-11-1 to SCR-11-4): [rebase](../../libs/cli/DEVELOPMENT.md#rebase), [`Dialect.editStatements`](../../libs/core/DEVELOPMENT.md#statement-edits) (SQLite, PostgreSQL), [rebase decisions](../../libs/cli/DEVELOPMENT.md#rebase-decisions) incl. `regenerate`.
- [x] Document the command, rebase decisions and the shared-database limit in `libs/cli/README.md`.
  - Done (SCR-11-5, SCR-11-6): [README](../../libs/cli/README.md#rebase-migrations).

**Acceptance:** `pnpm check` passes. CLI tests cover, for SQLite and PostgreSQL: two branches that both generated `000005` (rebased cleanly); a branch statement on a column renamed on the target, resolved by `retarget`, by `skip` and by `regenerate`, and left `pending` (rebase stops with a nonzero exit); and a final check that fails.

**Depends on:** SCR-09, SCR-10

**Design:** SCR-10 ADR.

### SCR-12 — Release

- [x] Add changesets for every changed package: the dialects (statements accepted in schema files), `@uncutsql/cli` (`verify` chain check, `rebase`), the language services and the VS Code extension where they changed.
      Done: added `postgresql-script-statements`, `sqlite-script-statements`, `mysql-script-statements`, `duckdb-script-statements`, `edit-statements`, `rebase-command` and `vscode-script-statements`, and marked breaking CLI and PostgreSQL driver entries `major`. `@uncutsql/conformance` is never versioned, and the other drivers changed only tests and maintainer notes.
- [x] Check that every README lists the newly accepted statements and describes the others as not supported yet.
      Done: gaps fixed in the PostgreSQL, MySQL, MariaDB and libSQL READMEs. SCR-15 is covered by the item below.
- [x] After SCR-15: add changesets for the drivers it changes (@uncutsql/postgresql-driver, @uncutsql/mysql-driver, @uncutsql/mariadb-driver, @uncutsql/duckdb-driver as applicable) and, if users of the extension see the change, uncutsql-vscode; check that libs/cli/README.md describes the wait for the migration lock.
      Done: `postgresql-driver-lock-wait` (major), `mysql-mariadb-driver-lock-wait` and `duckdb-driver-lock-wait` (minor). No VS Code changeset ([ADR 0039](../adr/0039-migration-lock-wait.md) Decision 5); the CLI README already describes the wait for all four engines.

**Acceptance:** `pnpm check` passes and the branch is ready for a pull request. Running Prepare release stays with the maintainer ([releasing](../releasing.md)).

**Depends on:** SCR-08, SCR-11, SCR-13, SCR-15

**Design:** [releasing](../releasing.md).

### SCR-13 — Externals at up and down

`apply` and rollback check, before running anything, that the externals each migration in the range relies on are compatible, naming the migration that needs each.

- [x] Record an ADR (next free number) amending [ADR 0024](../adr/0024-postgresql-managed-scope-and-external-objects.md) Decision 5. Decided, to be recorded:
  - Done: [ADR 0038](../adr/0038-externals-at-up-and-down.md) Decisions 1–3 (uses derived from SQL by static replay, preflight before up and down ranges, down transactions checked, per-external migration window in the report).
- [x] Decide, in the same ADR: whether history rows record a fingerprint of the live declared parts of each external when a migration is applied, and report "changed since migration N was applied" on later runs; how rows written before this change are read; and the implementation slices.
  - Done: no fingerprint, history rows unchanged ([ADR 0038](../adr/0038-externals-at-up-and-down.md) Decision 4); slices in Decision 6.
- [x] Implement it in `libs/postgresql-driver` and `libs/cli` as the ADR decides, and document it in `libs/cli/README.md`.
  - Done: SCR-13-2 dialect external uses ([notes](../../libs/postgresql/DEVELOPMENT.md#external-uses)); SCR-13-3 driver preflight and down check ([notes](../../libs/postgresql-driver/DEVELOPMENT.md#external-objects-adr-0024-decision-5)); SCR-13-4 CLI derivation ([notes](../../libs/cli/DEVELOPMENT.md#migration-externals-in-apply-and-down)).

**Acceptance:** `pnpm check` passes. Native PostgreSQL tests cover: an up range where a middle migration needs an external column that the live database lacks (nothing applied, the report names the migration); a rollback whose down script recreates a foreign key to an external whose key column changed type (nothing rolled back); and a compatible range that applies.

**Depends on:** SCR-09

**Design:** this milestone's decided list; [ADR 0024](../adr/0024-postgresql-managed-scope-and-external-objects.md).

### SCR-15 — Waiting for the migration lock

A run that finds the migration lock held gives up after 5 s with "retry when it has finished". That bound was taken from the table-lock waits (`lock_timeout`, `lock_wait_timeout`), where it keeps a DDL statement from queuing application traffic behind it. The migration lock is only taken by uncutsql runs, so waiting on it blocks nothing but the waiting run. Today a second `apply` started during a long one fails instead of waiting and finding everything applied, and a run after an interruption does not wait for the interrupted statement to finish, as [ADR 0010](../adr/0010-mysql-migrations-and-driver.md) "The lock" says it does.

- [x] Record an ADR (next free number in `docs/adr/` on this branch and on `main`) amending [ADR 0004](../adr/0004-postgresql-migrations-and-driver.md), [ADR 0010](../adr/0010-mysql-migrations-and-driver.md), [ADR 0014](../adr/0014-duckdb-migrations-and-driver.md) and [ADR 0030](../adr/0030-postgresql-non-transactional-steps.md) Decision 4. Decided, to be recorded:
  - the wait for the migration lock is separate from the table-lock waits, which keep their 5 s bound and the target's configured value;
  - a run waits for the migration lock until it is released (`GET_LOCK` with no timeout on MySQL and MariaDB; PostgreSQL keeps ADR 0030's `pg_try_advisory_lock` polling, without the `lock_timeout` deadline; DuckDB keeps retrying the file lock), and says once, on stderr, which database it is waiting for;
  - Ctrl-C stops a waiting run with nothing applied.
  - Done: [ADR 0039](../adr/0039-migration-lock-wait.md) Decisions 1–3.
- [x] Decide, in the same ADR: whether an optional bound on the wait is offered (CLI option or target parameter) and its message when reached; how a waiting run reports progress in the CLI and in the VS Code extension; and the implementation slices.
  - Done: no bound, a driver callback printed once by the CLI, nothing in the extension ([ADR 0039](../adr/0039-migration-lock-wait.md) Decisions 4–5); slices SCR-15-2 to SCR-15-5 in Decision 6.
- [x] Implement it in `libs/postgresql-driver`, `libs/mysql-driver` (MySQL and MariaDB) and `libs/duckdb-driver` as the ADR decides, and document it in `libs/cli/README.md`.
  - Done: SCR-15-2 (core and CLI), SCR-15-3 ([PostgreSQL](../../libs/postgresql-driver/DEVELOPMENT.md#locking-adr-0030-decision-4-amended-by-adr-0039)), SCR-15-4 ([MySQL](../../libs/mysql-driver/DEVELOPMENT.md#locking-adr-0010-the-lock-amended-by-adr-0039), [MariaDB](../../libs/mariadb-driver/DEVELOPMENT.md#waiting-for-the-migration-lock-adr-0039)) and SCR-15-5 ([DuckDB](../../libs/duckdb-driver/DEVELOPMENT.md#waiting-for-the-file-adr-0014-one-writer-per-file-amended-by-adr-0039), CLI README).

**Acceptance:** `pnpm check` passes. Native tests, for PostgreSQL, MySQL, MariaDB and DuckDB: two concurrent applies both succeed, the second finding every migration applied, even when the first holds the lock longer than 5 s; a run waits on a lock held by another session and proceeds once it is released; a table-lock wait still fails after its bound. The concurrent-apply tests of `libs/mysql-driver` and `libs/mariadb-driver` go back to requiring both runs to succeed.

**Depends on:** —

**Design:** [ADR 0039](../adr/0039-migration-lock-wait.md).

## Planning rules

- SCR-01 is the entry milestone. It is one task (inventory and ADR together); plan nothing else until the ADR is accepted.
- SCR-03 to SCR-07 follow the slices of the SCR-01 ADR. They are independent of each other except SCR-04 after SCR-03; the preferred order is SQLite, D1 and libSQL, PostgreSQL, MySQL and MariaDB, DuckDB.
- SCR-14 is one design task; SCR-09 is planned after it is accepted, along its slices: 1, 2, 3 in order, and 4 after 1.
- SCR-10 may be planned as soon as SCR-01 is accepted. SCR-11 waits for SCR-09 and SCR-10.
- SCR-15 is independent of the other milestones: its ADR task first, then the driver slices it decides.
- A shared helper (for example in `libs/core`) is planned only when two dialect milestones have implemented the same structural operation, and it never interprets SQL text.

## Out of scope

- Cross-migration tracking of decisions or object identity, and retarget suggestions in rebase (invariant 8). A later roadmap decides them.
- Statements that no migration generator emits, beyond what the SCR-01 ADR includes. Understanding every statement of each dialect is the end goal for later roadmaps.
- Native replay, `adopt` and `compact`, apart from using native replay as a test oracle.
- A new chain header version, a Git merge driver, multiple heads in the migration history, and generating migrations only on the main branch.
- Parser performance.

## References

- [ADR 0036](../adr/0036-script-semantics.md) and the [statement inventory](../script-semantics.md): script semantics.
- [Dialects roadmap](dialects.md) and its invariants.
- [ADR 0004](../adr/0004-postgresql-migrations-and-driver.md): migration files and decisions.
- [ADR 0032](../adr/0032-postgresql-adopt.md) and [ADR 0033](../adr/0033-postgresql-compact.md): native replay.
- `libs/cli/src/generate.ts`, `libs/cli/src/lock.ts`, `libs/cli/src/apply.ts`, `libs/cli/src/workflow.ts`: chain header, lock, parent checks, decisions comment.
- `libs/conformance/src/migration.ts`: generated migration fixtures.
