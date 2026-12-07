# ADR 0033 — PostgreSQL compact: replay reuse, baseline rendering, data, restore check, history and slices

**Accepted (PGA-13-1, 2026-12-03).** This ADR decides how PGA-13 implements `uncutsql compact` for PostgreSQL. It reuses the replay environment of [ADR 0032](0032-postgresql-adopt.md) Decisions 1 and 2 unchanged, and decides what the replay reads, how the baseline is written, how data is handled, how the baseline is checked, how databases continue after it, the contract and documentation changes and the implementation slices. Statements marked P*n* come from the native probes on PostgreSQL 18.7 recorded in [Native probes](#native-probes). Statements marked H*n* are hypotheses that the slice named with them confirms.

## Context

- **Contract.** `MigrationExecutor.compact?(migrations)` "replay[s] a verified prefix on an empty database and render[s] its state as one SQL migration" (`libs/core/src/executor.ts:98-99`). ADR 0032 Decision 1 adds an optional `ReplayOptions` (`externals`, `replayDatabase`) and makes PostgreSQL `compact` require `replayDatabase`.
- **CLI** (`compactGenerated`, `libs/cli/src/compact.ts:69-121`):
  - refuses a driver without `compact` with "Driver does not support compaction" (`:80-84`);
  - requires an ID beyond the first migration or the current baseline, up to the last one (`:85-96`);
  - loads the files from 0, so an existing root baseline is the first file of the prefix (`:98-99`);
  - writes `-- uncutsql-chain v1 root <schemaHash>` before the driver's text, and records `baseline: { checkpoint: <tip sha256>, id, sha256 }` in the lock (`:112-115`);
  - publishes the baseline and the lock, then removes the superseded files (`:33-67`).
- **Databases after a baseline** (`loadRange`, `libs/cli/src/apply.ts:41-69`): a database below the baseline ID is refused ("Use the pre-compaction migrations…"), one at it must have the checkpoint as its tip checksum, and `down` at it is refused ("Cannot roll back past compacted baseline N."). An empty database gets the baseline with `baselineCheckpoint`, then the later files. `readDownMigration` reads the down marker on the line after the chain header (`libs/cli/src/lock.ts:151-169`). Core validates a root baseline (`migrationRun`, `executor.ts:124-163`) and continues from it (`continuesRun`, `:166-184`; `nextMigration`, `:187-194`).
- **PostgreSQL history.** `recordMigration` stores `baselineCheckpoint ?? sha256` (`libs/postgresql-driver/src/history.ts:302`). `readHistory` refuses, for `down`, a single row whose ID is not 1 (`:259`).
- **SQLite reference** (`libs/sqlite-driver/src/compact.ts`): it replays in `:memory:` (`:87-101`) and dumps the stored `CREATE` text, the rows of every table as `INSERT`, and `sqlite_sequence` (`:39-79`). The dump starts with `-- uncutsql-down unavailable: Compacted baseline.` (`:45`). It replays the dump in a second in-memory database and requires an identical dump: "Restored baseline differs from the replayed prefix" (`:103-106`).
- **Why PostgreSQL had no compact.** [ADR 0004](0004-postgresql-migrations-and-driver.md) (`0004…:342`): it "needs a data dump (`COPY`) and a restore check".
- **Script protocol.** The body of a migration allows only `CREATE`, `DROP`, `ALTER`, `LOCK TABLE` and `COMMENT ON` forms (`allowed`, `libs/postgresql-driver/src/script.ts:191-242`; ADR 0004 Decision 3). `INSERT`, `COPY`, `SELECT` and `SET` are refused (P2). The only `INSERT` the generator writes is the drop guard's, into a temporary table.
- **Extract machinery** ([ADR 0031](0031-postgresql-extract.md)):
  - `extractSchema(session, options)` (`libs/postgresql-driver/src/extract.ts:212-252`) runs inside the caller's transaction. It runs `inspectForExtract`, reads the definitions under `pg_catalog`, calls `restoreDefinitions`, computes dependents and `inspectExternalReferences`, writes `schemaParts` and checks that they read back. It returns the parts and the omissions. `extract` (`index.ts:350-365`) wraps it in a read-only transaction;
  - the corpus extract stage generates the first migration from the extracted files, as `generate` does, and applies it to a second database (`apps/postgresql-corpus/src/extract-stage.ts:274-297`).
- **What introspection leaves out.** The fingerprint has no current sequence value (`catalog.ts:195-217`; `inspect.ts:401`: "`last_value` and `is_called` are data state and are never read"). It uses ordinal column positions (`:27`), leaves out identity sequence names (`:177`) and does not read `enumsortorder` values (`:118-119`). The lowering renames derived `NOT NULL` constraint names when a table or column is renamed (`libs/postgresql/src/migration/lower.ts:1749-1777`). It changes `START` without `RESTART`, so the next value stays as it is (`:2559`, `:2588`). A materialized view's `WITH [NO] DATA` has no model meaning (`codecs/create-view.ts:41-42`), and the generator never writes `WITH NO DATA`.

## Decision 1 — Baseline rendering

- **Replay.** `compact(migrations, options)` uses ADR 0032 Decision 2 unchanged: validation, one rolled-back transaction on `options.replayDatabase`, stand-ins for `options.externals`, steps without `CONCURRENTLY`, and a snapshot after each migration. The `use` callback runs after migration N's snapshot, on the replay session, with the tip's scope (`public` and the namespaces the prefix created).
- **Reading: extract's.** In the callback, the driver calls `extractSchema(session, { managedSchemas: scope })`. Expressions come back as deparsed text, so defaults, `CHECK`, index expressions, view queries, argument defaults and trigger `WHEN` conditions are kept. The canonical model writer alone (`fromDatabaseSchema` over `inspectDatabase`) would have them as presence only.
  - `extractSchema`'s read-back check runs as it does in `extract`.
  - Its notes (unmanaged schemas, which here are the stand-ins' schemas) are dropped.
  - It runs in the replay's `READ COMMITTED` transaction, not a repeatable-read one. Nothing else can see the uncommitted replayed objects, so every statement reads the same state. **H1 (PGA-13-2):** inside the uncommitted replay transaction, `extractSchema` returns what it returns on a committed copy. ADR 0032 P6 confirms it for the model and the fingerprint only.
- **Omissions fail.** Any omission fails compaction, with no opt-in. The message is "Cannot compact migrations 1 to N: the replayed schema holds objects a baseline cannot write:", then one `formatExtractOmissions` line per object (invariant 2). A baseline without an object would create a different database than the migrations it replaces. Generated migrations create only what the subset reads back (P5), so an omission means a defect or a hand-made object.
- **Writing: the first migration of the extracted schema.** The parts are concatenated, parsed and mapped with `toDatabaseSchema`: this is the model `generate` would read from the extracted files. The driver then plans from `dialect.emptyDatabaseSchema` to that model, as `generate` does for a first migration (`diffDatabases`, `planDatabaseMigration`, `lowerMigration`, `encodeMigration`, the corpus's `applyFirstMigration`). No decisions are needed: a plan from an empty schema only creates. Schema files cannot be the baseline: `DECLARE EXTERNAL` is not SQL, schema files have no transaction envelope, and inline foreign keys in a cycle do not run in file order (ADR 0031 P2).
- **Order** is the lowering's phase order (P5):
  1. schemas;
  2. extensions;
  3. enum types with all their labels;
  4. standalone and serial sequences;
  5. functions;
  6. tables with their inline `CHECK`, primary and unique keys and named `NOT NULL` constraints;
  7. foreign keys by `ALTER TABLE … ADD CONSTRAINT`, which also covers cycles;
  8. `ALTER SEQUENCE … OWNED BY`;
  9. indexes;
  10. materialized views and views;
  11. triggers;
  12. comments.

  Function bodies are not checked at creation (`check_function_bodies = off`, ADR 0032 Decision 2), so a function before the tables it reads is accepted.

- **Extensions.**
  - Managed extensions are written as `CREATE EXTENSION name SCHEMA s [VERSION 'v']`. Objects that extensions own are not written: `CREATE EXTENSION` recreates them, and extract and the fingerprint leave them out.
  - **Version: as the migrations pinned it.** `extractSchema` writes the installed version (P5: `VERSION '1.8'` for a `citext` that the prefix created without a version). The driver removes the version of every extension that the prefix left unpinned before it plans. The prefix pins an extension when its last `CREATE EXTENSION` for that name has `VERSION`, or when an `ALTER EXTENSION … UPDATE TO` follows that statement. `DROP EXTENSION` clears the pin. The driver reads this from the tokens of the parsed scripts (`script.ts`), since these are the only forms the encoder writes (`encode.ts:192-205`). A baseline then installs on each server what the original migrations install there.
- **External objects are never created.** The model's externals come from `extractSchema`, which reads them from the stand-ins (ADR 0032 Decision 2). They are declarations, so the plan writes nothing for them. As with any migration, apply checks them on the target (`checkExternals`). External extensions are not created either.
- **Concurrent-index opt-ins** ([ADR 0030](0030-postgresql-non-transactional-steps.md)) are not written. Introspection cannot see an opt-in, and extract never writes `CONCURRENTLY`, so every index is built inside the baseline's transaction and the baseline has no steps (P5). The tables are created in that same transaction, so a concurrent build would avoid no lock. A plain build gives the same model and fingerprint (ADR 0032 P5).
- **Text.** The driver returns, in this order:
  1. the line `-- uncutsql-down unavailable: Compacted baseline.`, as SQLite;
  2. the encoded script, with the lowering's warning comments;
  3. the position statements of Decision 2, inserted as the last statements before `COMMIT` with `splitScript`;
  4. a final newline.

  The CLI adds the chain header before it (Decision 5).

## Decision 2 — Data

Superseded in part by the amendment below: rows are written, and sequences advanced by `nextval` are written as next values.

- **No rows are written.** The script protocol has no data statement (P2), and the generator writes none, so migrations insert no row into a managed table. A row can only come from a function with side effects that DDL calls: a materialized view whose query calls a function that inserts (P4). The same baseline statement calls the same function again, so the row is reproduced rather than written. The restore check (Decision 3) compares the rows, and a difference fails compaction by table name.
- **Consequently not decided here:** the `INSERT` or `COPY` form, literal type fidelity, generated and identity columns in rows, foreign-key order and trigger suppression while loading. Writing rows would need data statements in the script protocol. Data migrations are outside this roadmap ("Out of scope"), and no migration that UncutSQL accepts could produce such rows. When the protocol admits data statements, a later ADR decides these points. They are not refused permanently.
- **Sequence positions are written.** Generated migrations change `START` without `RESTART` (`lower.ts:2588`). After the prefix, a sequence is therefore at its original start, while the baseline creates it at the new one (P3, P5: `public.counter` at 1 after the prefix and at 100 from the first migration).
  - In the callback, the driver reads `last_value` and `is_called` of every managed sequence: standalone, serial-owned and identity sequences.
  - When `is_called` is false and `last_value` differs from the start the baseline creates, it writes `ALTER SEQUENCE s.n RESTART WITH v`, or, for an identity sequence, `ALTER TABLE s.t ALTER COLUMN c RESTART WITH v`. The protocol accepts both, while `setval` would be a refused `SELECT` (P2). `RESTART` changes neither the model nor the fingerprint, and gives the same next value (P3).
  - When `is_called` is true, `nextval` ran during the prefix, which is again a side effect. `RESTART` cannot reproduce that state (P3), so compaction fails with the omission-style line `unsupported sequence position public.s (nextval was called by the migrations)`, in the same list as the omissions.
- **Materialized views** are created populated, as the generator creates them. Their contents are computed by their query in the baseline's transaction, and are not compared. Their populated flag (`relispopulated`) is compared, because neither the model nor the fingerprint holds it (P4).

### Amendment (2026-12-07, data migrations DMG-07)

**Accepted (2026-12-07), decided by the maintainer.** Implemented by data-migrations tasks DMG-07-4 to DMG-07-6. [ADR 0046 Decision 7.2](0046-data-statements-in-migrations.md#decision-7--compact-adopt-and-schema-files) decides that the baseline holds the rows the replay leaves. Facts are asserted on PostgreSQL 18.7 by `libs/postgresql-driver/tests/compact-rows.native.test.ts`.

**Today.** Seed rows with explicit keys fail the restore check by table name. Seed rows that take a serial or identity default fail earlier, at rendering, with `unsupported sequence position … (nextval was called by the migrations)`.

**1. Row form.**

- Facts: the dialect parses `INSERT … VALUES` and `DEFAULT VALUES`, not `COPY`; the driver refuses `COPY`. A table without columns needs one `DEFAULT VALUES` statement per row.
- Settled: `INSERT`, by roadmap [invariant 2](../roadmaps/data-migrations.md#architectural-invariants) and ADR 0046 Decision 2.1.

**2. Literal fidelity.**

- Facts: the text output of a value, written as `'…'::type`, restores the same row text for `numeric`, `real` and `double precision` (with `NaN`, `±Infinity`), `timestamptz` (read under another `TimeZone`), `bytea`, `json`, `jsonb`, arrays, enums, domains, `interval` and `text`, under the default `DateStyle`, `IntervalStyle` and `extra_float_digits`. A SQL null is written `NULL`.
- Facts: that text also reads the same on a target with `DateStyle = 'SQL, DMY'`, `IntervalStyle = 'sql_standard'` and `extra_float_digits = 0`, so the baseline needs no setting of its own.
- Facts: values change when **written** with one of those three settings and read with the defaults. Migration transactions pin none of them (`connection.ts` `scriptSettings`), and a database or role of the replay server can set them. The restore check reads both sides under the same settings, so it can miss rounded floats.
- Decided: A. The compact replay pins `DateStyle = 'ISO, MDY'`, `IntervalStyle = 'postgres'` and `extra_float_digits = 1` (the server defaults the literal-fidelity facts were asserted under). The pin covers both replay transactions, before any migration runs, so rows are written, read for the baseline and digested by the restore check under the same settings. B is rejected (invariant 4).
- Not probed: `money`, `xml`, `reg*` types, ranges, composite and extension types. The restore check covers a mismatch only as far as the digest does.

**3. Generated and identity columns, sequence positions.**

- Facts: a stored or virtual generated column refuses a value, so the `INSERT` lists the other columns. This is settled by the engine.
- Facts: `GENERATED ALWAYS AS IDENTITY` refuses a value without `OVERRIDING SYSTEM VALUE`. The dialect does not parse that clause (the driver's token allowlist alone would accept it).
- Facts: explicit values advance no sequence. After `nextval`, `RESTART` gives the same next value with `is_called` false instead of true, and fails on an exhausted sequence. `setval` is a `SELECT`, which a migration cannot hold (P2, invariant 2).
- Decided: A, replacing the suggested B. The PostgreSQL dialect parses `INSERT … OVERRIDING { SYSTEM | USER } VALUE`: an optional field of `Insert` in `libs/postgresql/src/codecs/session-data.ts`, replacing the current `rejectWords` on `OVERRIDING`, with a checked canonical print.
- The baseline writes `OVERRIDING SYSTEM VALUE` in the rows of every table that has a `GENERATED ALWAYS AS IDENTITY` column. The column is created as it is, with no `BY DEFAULT` detour.
- Finalize questions do not change: an `INSERT` without `ON CONFLICT DO UPDATE` asks nothing. Data statement reports stay identical.
- Decided: A. The baseline writes `RESTART WITH <next value>`. The next value is `last_value` when `is_called` is false, else `last_value + increment`.
- The restore check compares each sequence's next value instead of `(last_value, is_called)`. This replaces Decision 2's refusal `nextval was called by the migrations`.
- Separate rule: an exhausted sequence (called, no `CYCLE`, `last_value + increment` beyond its bound) fails compaction with the line `unsupported sequence position <schema>.<name> (sequence exhausted)`. A cycling sequence at its bound fails with `unsupported sequence position <schema>.<name> (cycling sequence at its bound)`. Both lines go in the omissions list.

**4. Foreign-key order.**

- Facts: a child before its parent fails; so does either side of a cycle of `NOT NULL` keys, in any order. One multi-row `INSERT` satisfies a self-reference in any row order. Rows loaded before `ADD CONSTRAINT … FOREIGN KEY` are validated by it. Decision 1's order already adds every foreign key after all tables.
- Decided: A. Rows are inserted after the tables are created and before the foreign keys. The PostgreSQL lowering exposes that boundary; the driver does not search the encoded text for it.

**5. Triggers.**

- Facts: user triggers fire on `INSERT`, changing rows and writing other tables. `session_replication_role = replica` needs superuser or a `SET` grant, also skips foreign-key checks (the constraint stays marked valid), does not stop `ENABLE ALWAYS` triggers, and is refused in a migration. `ALTER TABLE … DISABLE TRIGGER USER` needs table ownership (`ALL` needs superuser), is DDL, and is not parsed by the dialect. Decision 1's order creates triggers after tables.
- Decided: A. Rows are inserted before the triggers (point 4's position precedes them). No `DISABLE TRIGGER`, no `session_replication_role`.

Decided by the maintainer 2026-12-07: 2A; 3A for `ALWAYS` identity columns (replacing the suggested 3B); 3A for sequence positions; 4A; 5A.

## Decision 3 — Restore check

- **Where.** On the same replay database, after the first replay has been rolled back. ADR 0032 P6 shows that the database is then empty again. A second replay transaction runs the stand-ins and the baseline as a root-baseline prefix `[{ id: N, baselineCheckpoint: <migration N's sha256>, sha256, sql }]`, through ADR 0032 Decision 2, including `parseScript`. It is rolled back too.
  - No second database is created, so `compact` keeps needing only `--replay-database` and no `CREATEDB`.
  - Two compactions that share a replay database are serialized by the server's catalog locks, as ADR 0032 Decision 1 states for replays.
- **What must be identical** between the tip of the original prefix (read in the first callback) and the restored baseline (read in the second):
  1. the canonical model;
  2. the catalog fingerprint;
  3. data: for each managed table (`relkind` `r` or `p`, not extension-owned), the row count and `md5(string_agg(t::text, E'\n' ORDER BY t::text COLLATE "C"))`; for each managed sequence, `last_value` and `is_called`; for each managed materialized view, `relispopulated`.
- **Failure message:** "Restored baseline differs from the replayed prefix:", then one line per difference, indented by two spaces:
  - model and fingerprint differences use ADR 0032 Decision 4's lines (`describeDifferences`). A model difference that the fingerprint does not show (ADR 0032 H2) is listed with core's model diff;
  - data lines: `changed rows of table public.log: 2 rows instead of 1`, `changed rows of table public.log: contents`, `changed position of sequence public.counter: 100 instead of 1`, `changed population of materialized view public.mv: not populated instead of populated`.

  Nothing is written in that case, so the CLI publishes nothing.

- **Acceptance (roadmap).** A database created from the baseline and a database created from the original migrations have identical introspection. Every compaction checks this through the restore check. The closure slice checks it again across real databases, through the CLI.
- **H2 (PGA-13-3):** prefixes with renamed tables and columns, dropped columns, enum values added after creation and changed column types restore without difference. P5 covers a dropped column, an added enum value, a renamed column, a foreign-key cycle and `START` changes.

## Decision 4 — Databases already past N, history and rollback

Nothing changes in the CLI or core. The PostgreSQL driver relies on what exists:

- **New databases** apply the baseline as migration N (P6). `apply` records one row, N, whose `sha256` is the checkpoint (migration N's checksum, `history.ts:302`), with the live model and fingerprint. The restore check made them equal to the state of a database that applied migrations 1 to N. `checkpoint` returns `{ id: N, sha256: <checkpoint> }`, and migration N+1 applies from there (P6).
- **Databases at N** that applied the original migrations have migration N's checksum as their tip, which equals the lock's `baseline.checkpoint`, so `loadRange` and `continuesRun` accept them. Databases past N continue with the files after N, unchanged. Databases below N are refused by the CLI with its existing message.
- **Rollback.**
  - `down` of N+1 is verified against row N, which both kinds of database hold.
  - `down` of N is refused by the CLI ("Cannot roll back past compacted baseline N."). A database created from the baseline holds no row before N, and the driver's `readHistory` refuses a single-row `down` history whose ID is not 1 (`history.ts:259`). The baseline's down marker gives the reason "Compacted baseline." to any other caller.
- **Adopt** ([ADR 0032](0032-postgresql-adopt.md) Decision 5) already writes rows from the baseline's ID when the prefix starts with a root baseline, and the replay accepts one (P6).
- **Re-compaction.** A prefix that starts with an earlier baseline replays it as a root baseline. Its `RESTART` statements are accepted by the protocol (P2), and the new baseline replaces both.

## Decision 5 — Contract and CLI

- **Core:** no change beyond ADR 0032 Decision 1 (`compact?(migrations, options?: ReplayOptions)`).
- **CLI:** no code change beyond ADR 0032 (`--replay-database` passed to `compact`). The driver's text fits `compactGenerated` as it is:
  - it holds no chain header;
  - its first line is the down marker, which `readDownMigration` reads after the header;
  - it ends with a newline.
- **Driver:** `executor.compact` is exported. Without `options.replayDatabase` it fails with ADR 0032 Decision 1's message. A replay failure uses ADR 0032 Decision 2's message, ending with "Nothing was written." instead of "Nothing was written to the target database.", since compaction has no target.
- **Breaking changes**, recorded in `libs/postgresql-driver/DEVELOPMENT.md`:
  - `uncutsql compact` with PostgreSQL no longer fails with "Driver does not support compaction". It now requires `--replay-database` and writes a baseline;
  - the assertion in `apps/demo/tests/postgresql.test.ts:106` changes.

  Core's and the CLI's interfaces do not change.

## Decision 6 — Documentation per slice

- `libs/postgresql-driver/DEVELOPMENT.md`:
  - PGA-13-2: a "Compact" section on reading and writing the baseline (extract in the replay, the extension pin rule, position statements, refusals);
  - PGA-13-3: the restore check and its data comparison, the changed behavior under "Breaking changes", and `compact` removed from "Unsupported operations". That section is removed once `adopt` (PGA-12-5) has also left it.
- `libs/postgresql-driver/README.md`, PGA-13-3:
  - compaction with its replay database and privileges (ADR 0032 Decision 1);
  - what the baseline contains: no rows, sequence positions kept, extension versions as the migrations pinned them, no concurrent builds;
  - what fails it: omissions, advanced sequences, a restore difference;
  - rollback stopping at the baseline;
  - the nonempty-database note no longer says that `compact` is unavailable.
- `libs/cli/README.md`, PGA-13-4: the commands table and "Compact old migrations" no longer say "SQLite only", and they name `--replay-database` for PostgreSQL. The "neither PostgreSQL nor MySQL supports adopt or compact yet" note becomes a MySQL-only note. `libs/cli/DEVELOPMENT.md` does not change.

## Decision 7 — Tests and implementation slices

Native tests (`libs/postgresql-driver/tests/`, embedded PostgreSQL 18.7):

1. **Rendering.** For the P5 prefix: the rendered text starts with the down marker and passes `parseScript`. It holds no `CONCURRENTLY`, no `VERSION` for `citext` (no `VERSION` was written), and `VERSION` for an extension the prefix pinned. It has `RESTART` for `counter` and the identity of `a`. Applied to a new database, it gives the source's model, fingerprint and data.
2. **Refusals.** A rule on a table created in the transaction gives the omission line. A sequence advanced by a function called by a materialized view gives the position line. Both fail before anything is returned.
3. **Compact.** A prefix of four migrations, compacted at 3. Migration 1: a schema, an enum, a sequence, a function, tables with a foreign-key cycle, identity and serial columns, a trigger, a view and comments. Migration 2: a `START` change, an added enum value, a renamed and a dropped column. Migration 3: a `CONCURRENTLY` index. Migration 4: a new table. Checks:
   - the baseline then 4, applied to a new database, equals 1 to 4 applied to another, in model, fingerprint and data;
   - a database at 3 and one at 4 continue;
   - `down` of 4 is verified against row 3;
   - a second compaction at 4 replays the first baseline;
   - the replay database holds no new object afterward;
   - without `replayDatabase`, the ADR 0032 message.
4. **Externals.** A foreign key and a view to `auth.users` replay over stand-ins. The baseline holds no `auth` object, and applies to a database with the real `auth`.
5. **Restore check.** A unit test of the comparison over fixed snapshots and data gives each line. Natively, the matview side-effect row is reproduced and the check passes.

| Slice    | Owner                         | Scope and files                                                                                                                                                                                                                                                                                                                                                                                                                                        | Tests and docs                                                                                                                                                                    | Depends on                   |
| -------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| PGA-13-2 | `@uncutsql/postgresql-driver` | Decisions 1 and 2 on a session: new `src/compact.ts` with `renderBaseline(session, scope, scripts)` (`extractSchema`, omission failure, plan from the empty schema, the extension pin rule over `script.ts` tokens, position statements and the `is_called` refusal, the down marker) and `readData(session, scope)` (row digests, positions, populated flags). Not exported through `compact` yet                                                     | Native tests 1 and 2 on committed databases, and H1 inside an uncommitted transaction. `DEVELOPMENT.md` ("Compact": reading and writing)                                          | —                            |
| PGA-13-3 | `@uncutsql/postgresql-driver` | Decisions 3 to 5: `compact` in `src/index.ts` over `src/replay.ts` (first replay with the rendering callback, second replay of the baseline, model, fingerprint and data comparison with `describeDifferences` and data lines, messages); exported                                                                                                                                                                                                     | Native tests 3 to 5, H2. `README.md`, `DEVELOPMENT.md` (restore check, "Unsupported operations", breaking changes)                                                                | PGA-12-3, PGA-12-4, PGA-13-2 |
| PGA-13-4 | Closure                       | Milestone acceptance through the CLI in `apps/demo/tests/postgresql.test.ts`: three generated migrations applied to database A; `compact 2 --yes --replay-database <url>` writes `baseline-000002.sql` and the lock; `apply` creates database B from the baseline and migration 3; `apply` on A reports nothing pending; `extract` of A and of B writes identical files; `down` on B at 2 is refused. The "does not support compaction" assertion goes | The acceptance test. `libs/cli/README.md` (Decision 6); the record and milestone record with the corpus acceptance rate in `docs/postgresql-adoption.md`; roadmap tick and status | PGA-13-3, PGA-12-6           |

**Parallelism.** PGA-13-2 depends on no PGA-12 slice and can run alongside PGA-12. PGA-13-3 needs the replay module (PGA-12-4) and the difference lines (PGA-12-3). The closure follows PGA-12's closure, which edits the same CLI README lines and demo test.

## Native probes

PostgreSQL 18.7 was probed through the repository's embedded harness (`startEmbedded` in `libs/postgresql/tests/native/server.ts`), as superuser, with the driver's `parseScript`, `catalogFingerprint`, `inspectDatabase`, `extract` and `apply`, and with core's and the dialect's planning functions. The probe script is not part of the repository.

| #   | Probe                                 | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P1  | Version                               | `server_version` 18.7                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| P2  | Script protocol                       | `parseScript` refuses `INSERT INTO`, `COPY … FROM stdin`, `SELECT pg_catalog.setval(…)` and `SET LOCAL session_replication_role` ("statement 2 is not allowed in a migration"). It accepts `ALTER SEQUENCE public.s RESTART WITH 1`, `ALTER TABLE public.t ALTER COLUMN id RESTART WITH 1`, and a script whose first line is `-- uncutsql-down unavailable: Compacted baseline.`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| P3  | Sequence positions                    | `CREATE SEQUENCE s START 1` then `ALTER SEQUENCE s START 100`, and an identity column then `SET START WITH 50`, leave `(last_value, is_called)` at `(1, false)`, inside the transaction and after commit. A copy created with `START 100` and `START WITH 50` is at `(100, false)` and `(50, false)`, with the same model and fingerprint. After `RESTART WITH 1` on both sequences of the copy, they are at `(1, false)`, the model and fingerprint are unchanged, and `nextval` and an identity insert give 1 on both databases. After `nextval`, the source is at `(1, true)`. `RESTART WITH 2` gives `(2, false)`, a different state                                                                                                                                                                                                                           |
| P4  | Rows and population from DDL          | A `plpgsql` function that inserts into `public.log`, called by `CREATE MATERIALIZED VIEW … AS SELECT public.f()`, inserts one row. `ADD COLUMN … DEFAULT public.f()` on an empty table does not call it. A materialized view `WITH DATA` and one `WITH NO DATA` differ in `relispopulated` (true, false), with equal models and fingerprints                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| P5  | Extract, then a first migration       | A committed prefix of 19 statements: a schema `app`; `citext` without a version; an enum with a value added; a sequence whose `START` changes; a trigger function; an identity column with `SET START`, a generated column, `CHECK` and a `citext` column; a serial column; a foreign-key cycle; a column added then dropped; a renamed column; a partial expression index; a trigger, a view, a materialized view and a comment. Extract over `public` and `app` reports no omission. The first migration from the empty schema runs in the phase order of Decision 1 and has no `CONCURRENTLY`. It writes `CREATE EXTENSION citext SCHEMA public VERSION '1.8'`. Applied to a new database, it gives the same model and fingerprint, and the same enum sort orders (1, 2, 3). It leaves `counter` at 100 and the identity at 10, where the prefix left both at 1 |
| P6  | A root baseline through today's apply | P5's script with the down marker and two `RESTART` statements before `COMMIT`, applied as root baseline 19 with a checkpoint: `parseScript` accepts it. `apply` records one row, 19, whose `sha256` is the checkpoint, and `checkpoint` returns `{ id: 19, sha256: <checkpoint> }`. The model and fingerprint equal the prefix's, and so do the sequence positions. Migration 20 then applies from checkpoint `{ 19, <checkpoint> }` alone                                                                                                                                                                                                                                                                                                                                                                                                                         |

Hypotheses left for the slices:

- **H1** (PGA-13-2): `extractSchema` inside the uncommitted replay transaction returns what it returns on a committed copy.
- **H2** (PGA-13-3): renamed tables and columns, dropped columns, added enum values and changed column types restore without difference.

## Rejected alternatives

- **Schema files as the baseline**, the concatenated extract parts. `DECLARE EXTERNAL` is not SQL, schema files have no envelope, and inline foreign-key cycles and forward references do not run in file order (ADR 0031 P2).
- **The canonical model writer alone** (`fromDatabaseSchema` over `inspectDatabase`). Defaults, `CHECK`, index expressions, view queries and trigger conditions are presence only in that model.
- **A driver-side writer from `pg_get_*def` output**, as `pg_dump` does. That would be a second writer whose text is not the encoder's, which ADR 0031 also rejected.
- **Concatenating the original migrations.** The result keeps every drop, rename and intermediate state, so it compacts nothing.
- **Writing rows with `INSERT` or `COPY`.** No migration that the protocol accepts writes rows. The protocol would need data statements, with their trigger and foreign-key handling, for rows that only side effects produce, and those side effects reproduce them.
- **`setval` for positions.** The protocol refuses `SELECT` (P2). `RESTART` expresses every position a generated prefix leaves.
- **Pinning every extension at the replayed version.** The baseline would install the replay server's version everywhere, where the original migrations install each server's default.
- **A second scratch database for the restore check.** It would need `CREATEDB` or a second URL. The supplied database is empty again after the rollback.
- **Comparing row counts only.** Changed values would pass.
- **`--allow-omissions` for compact.** A baseline without an object creates a different database than the migrations it replaces, and every new database would then drift.

## Consequences

- PostgreSQL gains `compact`. It replays migrations 1 to N on the replay database and extracts the tip there. It writes the tip's first migration from an empty schema, plus `RESTART` statements for sequence positions, behind the down marker. It then replays that baseline on the same database and requires an identical model, fingerprint and data.
- Databases at or past N continue unchanged. New databases start at N, with row N holding migration N's checksum. Rollback stops at the baseline.
- No row is written. Rows that functions called by DDL insert are reproduced and compared. Sequences advanced by `nextval` during the migrations fail compaction.
- Extension versions in the baseline are pinned only where the migrations pinned them.
- **Breaking change:** `uncutsql compact` with PostgreSQL works instead of reporting "Driver does not support compaction", and it requires `--replay-database`. Core's and the CLI's interfaces do not change.
- **Limits:**
  - compaction needs an empty replay database on a PostgreSQL 18 server with the migrations' extensions (ADR 0032);
  - a tip holding anything extract omits cannot be compacted;
  - rows and sequence positions produced by side effects are compared or refused, not written;
  - writing data in a baseline waits for data statements in the script protocol.
