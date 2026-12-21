# ADR 0038 — Externals checked at up and down

**Accepted (SCR-13-1, 2026-12-03).** This ADR amends [ADR 0024](0024-postgresql-managed-scope-and-external-objects.md) Decision 5 for SCR-13 of the [script semantics roadmap](../roadmaps/script-semantics.md). It records the decided list, and decides the history fingerprint question, the reading of older rows and the implementation slices. Decisions are based on the source at `a10c511`; paths are relative to the repository root. Cross-migration identity stays open (invariant 8). Nothing is written into migration files, and the chain header, native replay, `adopt` and `compact` do not change.

## Context

- **Apply-time check.** `checkExternals` (`libs/postgresql-driver/src/externals.ts:256-281`) compares every external of a model with the live catalog. It returns one `PostgresExecutionError` whose message joins the mismatch strings, and names no migration. `runMigrations` (`libs/postgresql-driver/src/index.ts:318-723`) calls it with `desired`, the lock's model, in every up transaction: on resumption (`:484-487`) and after the history verification (`:532-537`). Down transactions do not call it. `adopt` checks the replay option's externals (`:778-782`).
- **Transactions.** `runMigrations` takes the advisory lock (`withLockedClient`, `:446`), then runs one transaction per migration (`:451`). The first one reads the history and may create the history table (`readHistory(session, down, true)`, `:453`), so a failure in it still commits nothing, but runs after that table exists.
- **Rollback.** `rollback` undoes only the most recent migration (`libs/core/src/executor.ts:118-119`). `loadRange` in `down` mode loads the one file at the database checkpoint (`libs/cli/src/apply.ts:60-61`), with its down SQL from the `-- uncutsql-down v1` section (`readDownMigration`, `libs/cli/src/lock.ts:151-169`). The down range is therefore one down script.
- **Amendment (UDF-05, [ADR 0041](0041-up-down-migration-files.md#amendments-for-udf-05)).** “Rollback loads the pair at the database checkpoint and reads its down file as one script.”
- **Sources.** `MigrationSource` carries `id`, `sha256`, `sql`, an optional `baselineCheckpoint` and `down` (`executor.ts:5-13`). `applyGenerated` (`apply.ts:291-328`) gives the executor the range and `lock.database`, and has no dialect (`libs/cli/src/commands/database.ts:52-57`).
- **Static replay.** `verify` replays the chain from the baseline through `Dialect.parse` and `Dialect.toDatabaseSchema`, seeded with the schema files' externals (`replayChain`, `apply.ts:198-255`; [ADR 0036 amendment](0036-script-semantics.md#amendment-2026-12-03-scr-14-1--externals-in-static-replay) A2). Seeded externals resolve references and are left out of the result (`libs/postgresql/src/model/seeded-externals.ts:53-126`, `libs/postgresql/src/database.ts:1956`, `:2192-2196`). Diagnostics carry `document` and `statement` (`apply.ts:156-167`). Nothing reports which externals a document used.
- **Lock externals.** They are confirmed (amendment A3) and, through `verify`, cover every column, key and function the chain uses (amendment A1).
- **History.** Rows hold `database_json` and `catalog_json` (`libs/postgresql-driver/src/history.ts:25-45`). `validateColumns` (`history.ts:126-163`) refuses a table with any other column set ("Unrecognized applied-history table format"). `catalog_json` entries are compared with the live fingerprint for drift, and entries added later decode as empty (`history.ts:72-80`, `:177-223`). ADR 0024 Decision 4 gives externals no fingerprint entry, so a change by the owning tool is not drift.

## Decision 1 — What a migration relies on

- **Derived by static replay, never stored.** A migration relies on the externals that its statements resolve against, with the columns, keys and functions they reference. Nothing is written into the migration file, the lock or the header.
- **Dialect report.** `Dialect.toDatabaseSchema` options gain `onExternalUse?: (use: ExternalUse) => void`, honored when `supportsExternals` is `true`:

  ```ts
  export interface ExternalUse {
    /** Index of the document in a combined schema, as in `DiffDiagnostic`. */
    readonly document?: number;
    readonly statement: number;
    /** The part used: a table with only the used columns and keys, a function, an enum or an extension. */
    readonly externals: DatabaseExternals;
  }
  ```

  The conversion is the same one, with the same result and diagnostics: this is a report of what references resolved against, not a mode. Core only defines the type and never interprets SQL. The PostgreSQL dialect reports a use where a reference resolves to an external, seeded or declared in the document, with that declaration's shape:
  - a foreign key: the target table, the referenced columns (the primary key's for an implicit list) and the key it matches;
  - a view `FROM` item: the table, with no column (view column references are not checked, ADR 0024 Decision 2);
  - a function call in a default, `CHECK`, generated column, index, view or trigger: the function;
  - a column, argument or result of an external enum type: the enum;
  - an object of an external extension: the extension.
  - **Amended (2026-12-21, PGC-11)** by [ADR 0073 Decision 17](0073-postgresql-catalog-objects.md#decision-17--database-wide-objects-managed-by-declaration-external-publications-wrappers-and-servers): a reference to an external server or foreign data wrapper, and an `ALTER PUBLICATION` table form on an external publication, are uses of that external.

- **Seed.** The CLI seeds the derivation with the lock's externals. They are the shapes that `apply` already checks (Decision 5), and `apply` does not read schema files. The derivation computes no structure that is compared with anything, so invariant 2 holds: the lock is the declared side of the check, not a source of structure.
- **Range.** Migration `k` relies on the union of the uses whose `document` is `k`, in a replay of the chain from its first file (the compacted baseline when there is one) through the last migration of the range. A rollback replays the chain through the database tip, then the down SQL of the tip as one more document. Reading the down section's SQL for this computes no structure.
  - **Amendment (UDF-05, [ADR 0041](0041-up-down-migration-files.md#amendments-for-udf-05)).** “The range preflight replays the chain through the tip and reads the tip's down SQL as one more document to derive external uses without computing structure.” External checks and history semantics stand.
- **Not replayable.** When a file does not parse or replay (a statement not supported yet, a precondition failure), that migration and every later one in the range rely on every lock external. The CLI warns, as `verify` does, naming the file and the reason. A down script that does not replay relies on every lock external.

## Decision 2 — Preflight

- **Input.** `MigrationSource` gains `externals?: DatabaseExternals` (what the up SQL relies on), and `down: { sql, externals? }` (what the down SQL relies on). The CLI sets them when the lock has externals.
- **When.** Under the advisory lock, before the first migration transaction of `apply` and of a rollback, in a read-only transaction that reads the history without creating it (`readHistory(session, down, false)`). It covers the migrations from the history tip to the end of the run, including a partly applied one ([ADR 0030](0030-postgresql-non-transactional-steps.md) Decision 5), or the tip's down script.
- **What is checked.**
  - `apply`: the externals of `desired`, with Decision 5's compatibility rules. The set is unchanged (invariant 9); the per-migration parts only attribute each mismatch. A source without `externals` relies on every external of `desired`.
  - Rollback: the `down.externals` of the tip. A down source without `externals` checks nothing, as today.
- **Report.** When a part is incompatible, nothing runs and the history table is not created. One `PostgresExecutionError`, every mismatch in Decision 5's order, each with the migrations that rely on it, then the window of each external the range relies on:

  ```
  External objects are not compatible with the migrations to apply; nothing was applied:
    table auth.profiles column email is text, declared character varying(255): needed by migrations 4, 6
    function auth.uid() is missing: needed by migration 5
    table auth.audit is missing: declared in the lock; no migration to apply relies on it
  Migrations relying on each external (change one before the first or after the last):
    table auth.profiles: 4–6
    function auth.uid(): 5
  ```

  A rollback says "the rollback of migration 7" and "nothing was rolled back", and each mismatch is "needed by the down script of migration 7". With nothing pending, the report lists no migration and no window. `externals.ts` returns mismatches with their external and part (column, key or whole object) so that the driver can attribute them. A whole-object mismatch (missing, wrong kind) goes to every migration relying on any part of the object.

## Decision 3 — Per-transaction check

- Up transactions keep Decision 5's check of `desired`, in the same places. Another tool may change an external between transactions.
- Down transactions check the `down.externals` of the migration they roll back, after the history verification and before the script, and on resumption of a partly rolled-back migration.
- A failure uses the report format of Decision 2 for that migration only, rolls the transaction back and keeps `appliedIds` as today.

## Decision 4 — No external fingerprint in history rows

History rows do not record the live declared parts of each external, and no run reports "changed since migration N was applied".

- The preflight already gives the declared and the live shape, which is what the user acts on. When the owning tool changed it is in that tool's history.
- Recording it needs a new history column, which `validateColumns` makes every older driver refuse, or a `catalog_json` entry, which would make a change by the owning tool drift, against ADR 0024 Decision 4.
- A recorded shape would be the declared shape of the lock at that time, which a later lock may have changed. Comparing them adds a second notion of compatibility to Decision 5.

**Older rows.** Rows keep their format, and rows written before and after this change are read the same way. Nothing reads or writes external shapes in rows.

## Decision 5 — Commands

- `apply`/`up` and `down` need the configured dialect when the lock has externals, and fail as `verify` does when none is configured. Without lock externals, they derive nothing and need no dialect, as today.
- `verify`, `adopt`, `compact`, `extract` and `generate` do not change. The apply output on success does not change.
- ADR 0024 Decision 5's "`down` does not" check is replaced by Decisions 2 and 3.

## Decision 6 — Implementation slices

Each slice is one session with green validation. Deriving uses needs the dialect, so the first slice changes `libs/core` and `libs/postgresql` as well as the roadmap's two packages.

| Slice    | Scope and tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Files                                                                                                                                                                                                                  |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SCR-13-2 | Decision 1's dialect report and Decision 2's source fields. Tests: a foreign key to an external column and to an implicit primary key reports the column and the key; a view reports the table only; a default calling an external function; an enum column; an extension; a document's own `DECLARE EXTERNAL` reports its shape; uses carry `document` and `statement` in a combined replay; the result and diagnostics are the same with and without the callback                                                                                                                                              | `libs/core/src/dialect.ts`, `executor.ts`, `index.ts`; `libs/postgresql/src/database.ts`, `src/model/` (where references resolve to externals) and tests; `libs/core/DEVELOPMENT.md`, `libs/postgresql/DEVELOPMENT.md` |
| SCR-13-3 | Driver: attributed mismatches, the preflight (Decision 2), the down check (Decision 3) and the report. Native tests, with sources built through the PostgreSQL dialect's report: an up range where a middle migration needs an external column that the live database lacks (nothing applied, no history table, the report names the migration and the window); a rollback whose down script recreates a foreign key to an external whose key column changed type (nothing rolled back); a compatible range that applies; an external changed between transactions; down resumption; sources without `externals` | `libs/postgresql-driver/src/externals.ts`, `index.ts` and native tests; `libs/postgresql-driver/README.md`, `DEVELOPMENT.md`                                                                                           |
| SCR-13-4 | CLI: derivation in `applyGenerated` (Decision 1), the dialect requirement (Decision 5) and the warning for files that do not replay. Tests with a recording executor: per-migration and down externals, a compacted baseline, a file with a statement not supported yet and the migrations after it, no dialect with and without lock externals                                                                                                                                                                                                                                                                  | `libs/cli/src/apply.ts`, `commands/database.ts`, `api.ts` and tests; `libs/cli/README.md`, `DEVELOPMENT.md`                                                                                                            |

SCR-13-2 first; SCR-13-3 and SCR-13-4 follow it in either order.

## Rejected

- Seeding the derivation with the schema files' externals: `apply` would need the schema files where it runs.
- Deriving uses by replaying with one part removed from the seed at a time: one replay per part and migration, through the same API.
- Checking only the parts the range relies on in up transactions: it changes `apply`, which still fails today on any declared external that does not match.
- Recording external shapes in history rows (Decision 4).

## Consequences

- Core gains `ExternalUse`, the `onExternalUse` option and the `externals` fields of `MigrationSource`. Executors that ignore them behave as before.
- `apply` fails before any transaction, without creating the history table, when an external does not match, and says which migrations need it. A rollback fails when its down script needs an incompatible external, which it did not check before.
- `apply` and `down` need a dialect when the lock has externals.
- History rows, the lock, the chain header and migration files do not change.
