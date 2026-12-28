# ADR 0030 — PostgreSQL non-transactional steps: concurrent index creation, opt-in, partial failure, resumption and history

**Accepted (PGA-10-1, 2026-12-02).** This ADR decides how PGA-10 adds `CREATE INDEX CONCURRENTLY` and `DROP INDEX CONCURRENTLY` to PostgreSQL migrations: the per-index opt-in in schema files, where concurrent steps go in a migration, the script format and driver protocol, the migration lock outside a transaction, progress recording, partial failure and resumption with cleanup of invalid indexes, introspection and drift, the native test plan and the implementation slices. Statements marked P*n* come from the native probes on PostgreSQL 18.7 recorded in [Native probes](#native-probes). Others are hypotheses that the slice implementing them confirms natively.

## Context

- **Invariant 4** of the [roadmap](../roadmaps/postgresql-adoption.md): migrations stay transactional by default. A step that PostgreSQL cannot run in a transaction needs an explicit opt-in, and partial failure and resumption must be defined for it, following the MySQL implicit-commit work. Invariant 2 also applies: nothing is silently dropped, and unsupported forms are rejected by name.
- **Scope today.**
  - [ADR 0003](0003-postgresql-schema-subset.md) leaves `CONCURRENTLY` out of the subset (`0003…:146`). The index codec rejects it by name after `INDEX` (`libs/postgresql/src/codecs/create-index.ts:102-105`), as do the fixture `libs/postgresql/tests/fixtures/schema/rejected/out-of-scope/index-concurrently.sql` and the conformance list (`libs/postgresql/tests/conformance.test.ts:350`). `IF NOT EXISTS` is accepted (`create-index.ts:359`).
  - [ADR 0004](0004-postgresql-migrations-and-driver.md) Decision 3 makes every migration one transaction: `encodeMigration` writes `BEGIN;`, one statement per operation and `COMMIT;`, and never `CONCURRENTLY` (`libs/postgresql/src/migration/encode.ts:18-24`, `:305-332`). The driver recognizes the envelope without executing it and runs the body in its own transaction. Its allowlist refuses `CREATE [UNIQUE] INDEX CONCURRENTLY` and `DROP INDEX CONCURRENTLY` (`libs/postgresql-driver/src/script.ts:209-224`).
  - Lowering drops removed, changed and dependent indexes in phase 4 and creates indexes in phase 12. A changed index that equals the old one modulo renames, compared by `sameIndexDefinition` with its options, is left alone (`libs/postgresql/src/migration/lower.ts:1953-2028`, `canonical.ts:518-526`). Comments of created and recreated indexes are written in phase 12c (ADR 0029 Decision 3).
- **Driver.**
  - Each migration runs in `BEGIN ISOLATION LEVEL READ COMMITTED`, `SET LOCAL` settings with `lock_timeout = '5s'` when the session has none, then `pg_advisory_xact_lock(8461810105991786860)` (`libs/postgresql-driver/src/index.ts:287-301`, `connection.ts:194-200`; ADR 0004 "Locking"; `docs/architecture.md`, "Migration execution").
  - Under the lock, every run reads the history tip, inspects and verifies the applied state. Every up transaction then runs the extension and external checks (ADR 0026 Decision 7, ADR 0024 Decision 5), executes the body, inspects again, and inserts the history row in the same transaction (`index.ts:302-375`).
  - The history row stores the canonical live model and the catalog fingerprint (`history.ts:23-32`). `checkpoint` reads the latest row without a lock (`index.ts:210-234`).
- **Introspection** reads indexes from `pg_index` without `indisvalid`, `indisready` or `indislive` (`libs/postgresql-driver/src/inspect.ts:279-323`, `catalog.ts:167-176`). Only the externals check reads `indisvalid` (`externals.ts:81`). An invalid index therefore reads as a valid one today, and `pg_get_indexdef` gives the same text for both (P2).
- **MySQL precedent.** [ADR 0010](0010-mysql-migrations-and-driver.md) Decision 3 handles implicit commits with a script without envelope, a per-statement progress table, partial-failure messages, resumption by comparing recorded and live states, no abandonment, and an unchanged core whose `checkpoint` returns the last completed file (`libs/mysql-driver/src/script.ts`, `progress.ts`, `history.ts`). [Decision 7](#decision-7--reuse-of-the-mysql-implicit-commit-approach) lists what this ADR reuses.
- **Enums.** [ADR 0028](0028-postgresql-enums.md) refuses a migration that adds an enum value and uses it (`NewEnumValueUsed`), and defers splitting a migration in two transactions to PGA-10 (`0028…:206-211`).
- **Corpus** (`rg -i concurrently apps/postgresql-corpus/corpus`): 2 occurrences, both in `hatchet` (`ddl`), both `CREATE INDEX CONCURRENTLY IF NOT EXISTS "…" ON "…" (…)` on a quoted table ([report](../postgresql-corpus-report.md), rank 26 of the `ddl` table). `hatchet` is a migration history with other blockers.

## Decision 1 — Opt-in: per index, in the schema file

- **Granularity: per index.** A concurrent build matters for an index on a large table that applications write to. Other indexes of the same migration gain nothing from it, and each concurrent step is a separate point of partial failure. A per-migration switch would make every index step of a migration concurrent, or none.
- **Where: the schema file.** The opt-in is written `CREATE [UNIQUE] INDEX CONCURRENTLY name ON …`, which is how PostgreSQL users and the corpus write it (Decision 2). It stays in the schema across generations and is reviewed with the index it governs.
- **Model: a namespaced index option** (ADR 0020 Decision 5): `options["postgresql:concurrently"] = true` on `DatabaseIndex`. Core is unchanged: options are an open map, so the lock format and its decoding do not change, and core's diff compares the key like any option.
- **Meaning.** When a migration creates or drops the index and the index's table exists both before and after the migration, the step runs as `CREATE INDEX CONCURRENTLY` or `DROP INDEX CONCURRENTLY` after the migration's transaction (Decision 3).
  - The key in the after model governs a creation. The key in the before model (the lock) governs a drop, since a removed index has no declaration left. A changed index uses both.
  - The key is a migration option, not live state. `canonicalDatabaseSchema` removes it, introspection never reports it, and `sameIndexDefinition` ignores it.
- **Changing only the opt-in.** Adding or removing `CONCURRENTLY` on a kept index is an `IndexChanged` in core with no statement to run. Lowering emits no operation and marks the plan, which encodes to its comment line, `BEGIN;` and `COMMIT;`. The migration file records the new model, so a later drop sees the opt-in, and applying it runs an empty transaction and records the history row. `generate` thus never meets "The dialect returned empty SQL for a nonempty schema diff" (`libs/cli/src/generate.ts:281-287`). An empty plan still encodes to `""`.
- **Without the opt-in**, lowering emits exactly today's plan, and the script is byte-identical: one transaction, no statement after `COMMIT`. The driver executes it as today, and creates no progress table (Decision 5). Only the lock acquisition changes for every run (Decision 4), without changing what is atomic.
- **Not chosen:**
  - **A CLI flag or configuration option.** The choice would be in neither the schema nor the lock, and `Dialect.lowerMigration` has no options parameter (`libs/core/src/dialect.ts:23-27`), so core and the CLI would change.
  - **The decision file.** Core decisions resolve ambiguous changes (rename or drop, `drop_if_empty`), and every question must be answered (`libs/core/src/decisions.ts:25-34`). An index build is not ambiguous. A decision for it would either prompt for every index or need a new kind of optional decision in core, for one dialect.
  - **A general core field**, as ADR 0029 added `comment`. Only PostgreSQL needs it. MySQL 8.4 adds secondary indexes online by default, and SQLite and DuckDB lock the database. The namespaced key needs no core change.

## Decision 2 — Syntax and model

- **Accepted:** `CREATE [UNIQUE] INDEX CONCURRENTLY [IF NOT EXISTS] name ON [schema.]table …`, with everything the subset accepts after the index name. The `hatchet` form is accepted. The rejection after `INDEX` is removed. `ONLY` and every other rejection stay.
- **Still rejected, by name:**
  - an index on a materialized view, which the model does not hold (ADR 0020 Decision 6), whether or not it is concurrent;
  - `DROP INDEX`, `REINDEX` and `ALTER INDEX`, which are not schema statements.
- **Model.** `toDatabaseSchema` sets `postgresql:concurrently: true` and no other value. The decoder accepts only `true`, and an absent key means no opt-in.
- **Formatting and canonical output.** The formatter keeps `CONCURRENTLY` after `INDEX`, before `IF NOT EXISTS`, as PostgreSQL writes it. `fromDatabaseSchema` writes `CREATE [UNIQUE] INDEX CONCURRENTLY name ON …` when the key is set. A parse-format-parse round trip is a fixed point.
- **Extract (PGA-11)** never writes `CONCURRENTLY`, because the catalog does not record it. Invariant 7 still holds: the canonical model removes the key on both sides.
- **Language service.** The statement names nothing new, so invariant 8 needs no change.
- **Fixtures.** `rejected/out-of-scope/index-concurrently.sql` moves to the accepted fixtures as a table plus its `CREATE INDEX CONCURRENTLY`. The native fixture check runs each concurrent statement as a query of its own, since a multi-statement query is a transaction block (P1). The conformance string moves to `accepted`.

## Decision 3 — Lowering: a transaction, then concurrent steps

**Position.** The transaction keeps phases 1 to 13 of ADR 0004 Decision 2 (as amended by ADRs 0022 to 0029), without the concurrent steps. Those come after `COMMIT`, in this order:

1. **Concurrent drops**, in phase 4 order: `DROP INDEX CONCURRENTLY schema.name`, one index per statement, never `CASCADE` (P1: refused).
2. **Concurrent creations**, in phase 12 order: `CREATE [UNIQUE] INDEX CONCURRENTLY name ON schema.table …`. The index's phase 12c `COMMENT ON INDEX` follows its build, since the index exists only then. `COMMENT ON` runs outside a transaction (P1).

Why after the transaction:

- A failure in the transaction leaves nothing applied, as today. Non-transactional steps start only once the transactional part has committed.
- A creation needs what the transaction creates: tables, columns, functions, enum labels, extension operator classes.
- A drop after the transaction is safe because of the fallback rules below: nothing in the transaction needs the index gone.

A changed concurrent index is dropped, then built again. Between the two steps, the table has neither index. For a unique index, uniqueness is not enforced in that interval, so lowering warns: "unique index public.orders.orders_ref_key is not enforced between its concurrent drop and build".

**When a step stays in the transaction.** A concurrent step must be independent of the transaction. Otherwise, it runs in the transaction as today, and lowering writes a warning naming the index and the reason: `-- WARNING: index public.orders.i is built in the migration transaction: <reason>`. Invariant 2 holds because the opt-in is never ignored silently:

- **Creation:**
  - the table is created by the migration. The index is built in the transaction without a warning: the new table is empty and invisible to other sessions until commit, so a concurrent build gains nothing. The README states this;
  - a foreign key added by the migration resolves its referenced columns only through this unique index. Remedy in the warning: "add the foreign key in a later migration".
- **Drop:**
  - the table is dropped by the migration. Nothing is emitted, as today;
  - a statement of the transaction needs the index gone: a column it uses is dropped or retyped, a function it calls is dropped or recreated (ADR 0023), it reads a column retyped to or from an enum (ADR 0028), or a relation created in the transaction takes its name.

**Interactions.**

- **Drop guards** (ADR 0004 Decision 4) stay in phase 1 of the transaction. A guarded table or column drop never yields a concurrent step: the indexes of a dropped table go with it, and an index on a dropped column stays in the transaction. The guard's `LOCK TABLE` is released at commit, before the concurrent steps.
- **Extension and external checks** run in the first transaction of every run and in the migration's transaction, as today. A resumed run passes them again before continuing (Decision 5). Concurrent steps only use objects of the managed scope and of the extensions those checks verified.
- **`NewEnumValueUsed`** is not reported for an index built after `COMMIT`, whose predicate or expression may use a label added in the same migration: the label is committed by then. Every other use stays refused, as ADR 0028 decided. Splitting the rest of a migration into a second transaction is still rejected. `ADD VALUE` runs in a transaction, and a split would add a second point of partial failure for statements that do not need one. The two-migration remedy is explicit.
- **Down plans** use the same rules on the reversed models (`lowerMigration(down, after, before)`). A down migration drops the up's concurrent creations concurrently (the key is in its before model) and rebuilds the up's concurrent drops concurrently. Rollback executes it with the same protocol (Decision 5).

**Plan and script.** `MigrationPlan` gains a list of steps after the transaction: `CreateIndex` and `DropIndex` with `concurrently: true`, and `CommentOn` for their comments. `encodeMigration` writes:

```sql
-- WARNING: …
-- Statements after COMMIT run one at a time outside the transaction: a failed apply resumes at the failed one.
BEGIN;
ALTER TABLE public.orders ADD COLUMN created_at timestamptz;
COMMIT;
DROP INDEX CONCURRENTLY public.orders_status_idx;
CREATE INDEX CONCURRENTLY orders_created_idx ON public.orders (created_at);
COMMENT ON INDEX public.orders_created_idx IS 'Recent orders.';
```

The second comment line is fixed, and appears only when steps follow `COMMIT`. A migration whose only change is concurrent has an empty envelope, `BEGIN;` then `COMMIT;`, followed by its steps.

## Decision 4 — Driver: script protocol and locking

**Script protocol** (`libs/postgresql-driver/src/script.ts`, ADR 0004 Decision 3 amended):

1. **Split** unchanged.
2. **Envelope.** The first statement is exactly `BEGIN`. The envelope ends at the first statement that is exactly `COMMIT`, and the statements after it are the **steps**.
3. **Body allowlist** unchanged. `CONCURRENTLY` stays refused in the body, where PostgreSQL would fail anyway (P1).
4. **Step allowlist**, exactly:
   - `CREATE [UNIQUE] INDEX CONCURRENTLY name ON …`, without `IF NOT EXISTS`. A re-run must fail on an existing name instead of skipping an invalid index (P2);
   - `DROP INDEX CONCURRENTLY schema.name`, one name, without `IF EXISTS` or `CASCADE`;
   - `COMMENT ON INDEX`.

   Anything else after `COMMIT` is refused: "statement 7 is not allowed after COMMIT: …". Transactional statements are refused there too, because each step commits on its own. Amended by [ADR 0075](0075-postgresql-operational-statements.md) Decision 14: maintenance statements and `DETACH PARTITION … CONCURRENTLY` are steps too.

5. **Reserved names.** `__uncutsql_progress` is refused like `__uncutsql_migrations`. The `__uncutsql_` prefix rule already covers it.
6. **Execution.** Each step runs as a single simple query, outside any transaction (P1). A multi-statement query would be a transaction block.

**Session settings for steps.** `SET LOCAL` has no effect outside a transaction (P1), so before the first step the driver sets `search_path`, `standard_conforming_strings` and `client_encoding` with session-level `SET` to the values of `transactionSettings`.

`lock_timeout` keeps the session's value: the target's `options`, or none. The 5 s default does not apply to steps:

- a concurrent build waits for every transaction that may write the table, and for every older snapshot in the database (P2: `virtualxid` wait; P5: a repeatable-read snapshot on another table);
- waiting without blocking writers is its purpose (P2: inserts proceed during the wait);
- a 5 s bound would fail behind any longer application transaction.

A user who wants a bound sets `lock_timeout` in the target. A timeout leaves an invalid index (P2), which Decision 5 cleans up.

**The migration lock becomes a session lock, polled outside a transaction.**

**Amended (2026-12-04, SCR-15-1)** by [ADR 0039](0039-migration-lock-wait.md): `apply` and `down` poll without a deadline and say once which database they wait for, so steps 2 and 3 and the deadline under "Interrupted client" apply to `adopt` only. The `lock_timeout` rules for steps are unchanged.

- A run that waits on `pg_advisory_xact_lock` or `pg_advisory_lock` holds a snapshot while it waits. A concurrent build holding the lock then waits for that waiter, and the deadlock detector cancels one of them (P6: the waiter got "deadlock detected"). If the build's own wait started earlier, it could be the one cancelled, leaving an invalid index.
- A run that polls `pg_try_advisory_lock` never blocks the build (P6).
- Every run therefore acquires the lock as follows:
  1. after connecting and before any transaction, run `SELECT pg_try_advisory_lock(8461810105991786860)` as a single statement every 100 ms, until it returns true or the deadline passes;
  2. the deadline is the session's `lock_timeout`, or 5 s when it is `0`, as today's bound;
  3. on timeout, fail with "Another uncutsql run, or a statement of an interrupted run, holds the migration lock; retry when it has finished". Nothing has started at that point.
- The lock is held across all transactions and steps of the run, and released by `pg_advisory_unlock` at the end, or by the end of the session on any failure (P7). It survives the rollback of a transaction (P6).
- `pg_advisory_xact_lock` is no longer taken. A driver from before this change still takes it, and it conflicts with the session lock on the same key (P6), so mixed versions stay serialized.
- `checkpoint` is unchanged: a short read-only transaction without a lock. A concurrent build waits for it at most for its duration.
- **Interrupted client.** As in ADR 0010 Decision 3, the server finishes or fails the running statement after the client goes away, then ends the session and releases the lock. The next run waits for the lock, or fails on its deadline with the message above, and never inspects a half-executed step.

## Decision 5 — Progress, partial failure and resumption

**Progress table**, created in the transaction of the first migration that has steps, then kept, empty, for later runs. A database whose migrations never had steps never gets it.

```sql
CREATE TABLE public."__uncutsql_progress" (
  id integer CONSTRAINT "__uncutsql_progress_pkey" PRIMARY KEY CHECK (id > 0),  -- the migration
  sha256 text NOT NULL,
  direction text NOT NULL,       -- 'up' or 'down'
  steps_total integer NOT NULL,  -- statements after COMMIT
  steps_done integer NOT NULL,
  database_json text NOT NULL,   -- canonical live model at the commit of the transaction
  catalog_json text NOT NULL,    -- catalog fingerprint at the same point
  last_error text,
  updated_at timestamptz NOT NULL
);
```

It holds at most one row. It is validated from `pg_attribute`, as the history table is (`history.ts:122-153`), and introspection, the fingerprint and the script protocol exclude it.

**History.** The history table, its rows and `format_version` do not change. No fingerprint entry is added, and no older row needs a new decoding.

- A migration is in the history table only when its transaction and all its steps completed and the result was verified, as in MySQL.
- `checkpoint` keeps reading only the history table, so it returns the last completed migration.

**Execution of a migration with steps:**

1. **Transaction**, as today, under the session lock: history and progress checks, applied-state verification, extension and external checks, the body, the temporary-schema check, and inspection.
   - Instead of the history row, it inserts the progress row with `steps_done = 0` and the inspected state, then commits.
   - A failure before `COMMIT` rolls everything back, including the progress row: nothing is applied, exactly as today.
2. **Steps.** For each step `k` after `steps_done`:
   - execute it;
   - then `UPDATE` the row to `steps_done = k`, as a single autocommitted statement.

   Unlike MySQL, the driver does not inspect after each step: a step changes only its index and that index's comment.

3. **Completion**, in one transaction:
   - inspect;
   - check that the live state differs from the recorded state only in the indexes and index comments that the steps name;
   - on the last file of the run, verify the desired model;
   - insert the history row with the live state, delete the progress row, and commit.

**Partial failure.** A step that fails with a server error leaves the transactional part and the earlier steps committed. The driver:

- records `last_error` and keeps `steps_done`;
- if the failed step is a `CREATE INDEX CONCURRENTLY` and an index of that name is now invalid, runs `DROP INDEX CONCURRENTLY` on it at once (P2, P3), as best effort. PostgreSQL's documentation states that an invalid index still costs update overhead, and that a unique index enforces uniqueness from its second table scan on, so it should not stay;
- fails with this message:

> Migration 3 stopped at statement 7 of 8 (`CREATE INDEX CONCURRENTLY orders_created_idx ON public.orders (created_at)`): canceling statement due to lock timeout. Its transaction (statements 1–5) and statement 6 are committed. The invalid index public.orders_created_idx was dropped. Run apply again to resume at statement 7. Migrations 1, 2 were committed before this failure.

When the cleanup itself fails, the message says "The invalid index public.orders_created_idx remains; the next apply drops it". `PostgresExecutionError` gains `statementNumber?` and `statementCount?`, as `MysqlExecutionError` has. The CLI prints only the message.

**Resumption.** In the first transaction of every run, under the lock, after the history check, a progress row means a migration is unfinished:

1. **Same checks and messages as ADR 0010 Decision 3.** The row's migration must be the next file in the run's direction ("Migration 3 is partly applied (statements 1–6 of 8); run apply to complete it before rolling back", "The rollback of migration 3 stopped at statement 4 of 5; run down again to complete it"). The file's checksum must equal `sha256`.
2. **Invalid indexes** in the managed scope are read from `pg_index`: `indisvalid`, `indisready` or `indislive` false.
   - Only step `c + 1` can have been in flight, where `c = steps_done`. An invalid index that is the target of that step is handled: for a `CREATE`, it is dropped with `DROP INDEX CONCURRENTLY`, after the transaction (P2: plain `DROP INDEX` also works, but takes an `ACCESS EXCLUSIVE` lock); for a `DROP`, the step simply runs again (P4).
   - Any other invalid index is refused (Decision 6).
3. **State.** The live state must equal the recorded state, except for the indexes and comments of steps 1 to `c + 1`. Otherwise the driver refuses with ADR 0010's message: "Migration 3 stopped after statement 6 of 8, and the database differs from the recorded state beyond statement 7: <entries>. Restore those objects, then run apply again."
4. **Continue at `c + 1`.** If step `c + 1`'s effect is already present (a valid index of that name on that table, an absent index, or the same comment), its progress update was lost: the driver records it and continues at `c + 2`. Otherwise it runs it.

**Idempotency.** Re-running a step after this cleanup is safe:

- a `CREATE` meets no index of its name;
- a `DROP` meets the index, valid or invalid (P2, P4);
- a `COMMENT ON` sets the same text.

Step 4 can mistake an index of the right name but another definition, created by hand on exactly that table, for the step's result, as ADR 0010 accepts for its statement-level case. The desired verification after the last file still reports it, and the README documents it.

**No abandonment**, as in MySQL. A partly applied up can only be completed by `apply`, and its down script assumes a complete up. A partly applied down can only be completed by `down`. Restoring a backup is the documented alternative.

**Core is unchanged**, for ADR 0010's reasons. `checkpoint` returns the last completed migration, the CLI passes the partly applied file again (`libs/cli/src/apply.ts`), and `continuesRun` and `nextMigration` select it. No `ExecutionResult` member changes.

## Decision 6 — Introspection and drift of invalid indexes

- **Read.** Introspection reads `indisvalid`, `indisready` and `indislive` for every index of the managed scope.
- **Refused by name** (invariant 2): an invalid index that is not a target handled by resumption. Invalid means any of the three flags false. The message names the remedies: "index public.orders_created_idx is invalid (a failed or interrupted concurrent build or drop): drop it with DROP INDEX CONCURRENTLY, or rebuild it with REINDEX INDEX CONCURRENTLY" (P2: both work).
  - The refusal applies to every run, with or without the opt-in. It also covers indexes left by a failed `REINDEX CONCURRENTLY` or created by hand. Until now, such an index read as a valid one, although the planner ignores it (P2).
  - A hand-made index was drift anyway, so the new message only names the cause.
- **Fingerprint and canonical model.** Neither changes. An invalid index never reaches them, because inspection refuses it first, or resumption removes it.
- **Externals.** The external check keeps its own `indisvalid` test for referenceable keys (ADR 0024).

## Decision 7 — Reuse of the MySQL implicit-commit approach

| ADR 0010 Decision 3                                            | PostgreSQL (this ADR)                                                                                                                                                                                 |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No transaction envelope: every statement commits               | **Differs.** The envelope stays and remains atomic. Only the steps after `COMMIT` commit one by one, and only for indexes that opt in                                                                 |
| Allowlist by leading key words, refusals by name               | Reused, with a separate, narrow step allowlist                                                                                                                                                        |
| Progress table with at most one row, next to history           | Reused (`__uncutsql_progress`), created only when a migration has steps                                                                                                                               |
| Live state inspected and recorded after every statement        | **Differs.** The state is recorded once, at the transaction's commit, in the same transaction. Steps only advance `steps_done`, because each changes only its index                                   |
| Partial-failure message with committed statements and remedy   | Reused, plus the cleanup of the failed build's invalid index                                                                                                                                          |
| The server finishes the statement after the client is lost     | Reused: the lock is released when the server ends the session (P7)                                                                                                                                    |
| Resumption: next file, checksum, state compared modulo targets | Reused, plus the cleanup of invalid indexes, which MySQL's atomic statements do not leave                                                                                                             |
| No abandonment; a failed up is never reverted automatically    | Reused                                                                                                                                                                                                |
| Core unchanged; `checkpoint` returns the last completed file   | Reused                                                                                                                                                                                                |
| Guards: `CHECK` constraints added first, removed on failure    | **Differs.** PostgreSQL guards stay in the transaction (ADR 0004 Decision 4)                                                                                                                          |
| `GET_LOCK` session lock with a 5 s wait                        | **Differs.** A session-level advisory lock polled with `pg_try_advisory_lock` outside a transaction, because a waiting session would block a concurrent build (P6). The default deadline is still 5 s |

## Decision 8 — Native test plan

The driver's native suite (`libs/postgresql-driver/tests/native.test.ts`, embedded PostgreSQL 18.7) gains the following. Each test starts from a table with rows.

1. **Without the opt-in.**
   - The lowering fixtures produce byte-identical scripts.
   - A failing statement in such a migration leaves nothing: no table change, no history row, and no progress table.
2. **Build.** A migration adds a `CONCURRENTLY` index.
   - The script has one step.
   - After apply, `indisvalid` is true, the history row is recorded, the progress table is empty, and the desired model is verified.
   - While the build waits, another session's `INSERT` into the table succeeds.
3. **Interrupt by lock timeout, then resume.**
   - Setup: a second session holds an open transaction that inserted a row, and the target sets `options=-c lock_timeout=1s`.
   - First apply: it fails at the step with the Decision 5 message. The immediate cleanup waits for the same transaction and times out too, so the message says the invalid index remains. `checkpoint` returns the previous migration, `steps_done` is 0, and `indisvalid` is false.
   - Second apply, after the second session commits: it drops the invalid index, builds the index and records the migration.
4. **Interrupt by cancellation, then resume.** `pg_cancel_backend` on the driver's backend while the build waits. Same expectations as test 3.
5. **Lost progress update.** Apply a two-step migration whose second step times out, run the second step by hand, then apply. The driver records it without running it again.
6. **Failed unique build, immediate cleanup.**
   - Duplicates make the build fail. Nothing blocks the cleanup, so the invalid index is dropped at once, and the message says so.
   - After the duplicates are removed, apply resumes and completes.
7. **Other invalid indexes.** An invalid index created by hand (a build interrupted as in P2) is refused by name, with or without a progress row.
8. **Concurrent drop.** A migration removes a `CONCURRENTLY` index. Interrupt it as in test 3, and the next apply completes it from the invalid state (P4).
9. **Rollback.**
   - `down` of a migration with steps drops its index concurrently.
   - `down` refuses a partly applied up, and `apply` refuses a partly applied down.
10. **Lock.** A second apply started during a build fails on its lock deadline and does not cancel the build. The build completes, and the index is valid.
11. **Fallbacks and toggles.**
    - A `CONCURRENTLY` index on a table created by the migration is built in the transaction.
    - A foreign key that needs the index gives the warning.
    - A migration that only adds `CONCURRENTLY` applies its empty envelope and records the history row.
12. **Enum label.** A partial concurrent index on a label added by the same migration is built after `COMMIT` and applies.

Plan tests in `libs/postgresql/tests/` cover each fallback reason, step ordering, comment placement, down plans and the encoded form. Script tests in `libs/postgresql-driver/tests/script.test.ts` cover each allowed and refused step, the step position, and `IF NOT EXISTS`, `IF EXISTS`, `CASCADE` and multi-name drops.

## Decision 9 — Implementation slices

Each slice is one session with green validation. A slice that changes what the PostgreSQL parser accepts regenerates the [corpus report](../postgresql-corpus-report.md), which `pnpm check` verifies.

| Slice    | Owner                         | Scope and files                                                                                                                                                                                                                                                                                                                                                                                                            | Acceptance                                                                                                                                                                                                                                                                                                         | Depends on |
| -------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| PGA-10-2 | `@uncutsql/postgresql`        | Syntax and model (Decision 2): `CONCURRENTLY` in `src/codecs/create-index.ts`, the `postgresql:concurrently` key in `src/model/indexes.ts`, `fromDatabaseSchema`, `canonicalDatabaseSchema` and `sameIndexDefinition` (`src/migration/canonical.ts`). Lowering refuses the key by name ("concurrent index builds are not supported yet") until PGA-10-3. Fixtures and conformance list moved                               | Codec, formatting and model tests: the `hatchet` spelling, `UNIQUE`, `IF NOT EXISTS`, a fixed point, canonical removal of the key. The accepted fixture runs natively with its concurrent statement alone. Corpus report regenerated. `libs/postgresql/README.md` (accepted syntax), `DEVELOPMENT.md` (model key)  | —          |
| PGA-10-3 | `@uncutsql/postgresql`        | Lowering and encoding (Decisions 1 and 3): steps after `COMMIT`, fallback rules and warnings, comment placement, the changed-unique warning, the toggle-only plan, `NewEnumValueUsed` exemption, down plans. `src/migration/plan.ts`, `lower.ts`, `comments.ts`, `enum-changes.ts`, `encode.ts`                                                                                                                            | Plan and encoding tests per rule, and the byte-identical scripts of every existing fixture. `DEVELOPMENT.md` (phases, script format, breaking changes), `README.md` (concurrent indexes, fallbacks, limits). The driver still refuses scripts with steps                                                           | PGA-10-2   |
| PGA-10-4 | `@uncutsql/postgresql-driver` | Protocol, locking and invalid indexes (Decisions 4 and 6): the step allowlist in `src/script.ts`, the polled session lock and step settings in `src/index.ts` and `src/connection.ts`, `indisvalid`, `indisready` and `indislive` in `src/inspect.ts` with the named refusal. Steps are still refused at execution until PGA-10-5                                                                                          | Script tests (Decision 8, last paragraph). Native: the lock deadline message, mixed `pg_advisory_xact_lock` and session lock, the refusal of a hand-made invalid index, unchanged transactional runs. `DEVELOPMENT.md` (protocol, locking), `README.md` (invalid indexes refused)                                  | PGA-10-3   |
| PGA-10-5 | `@uncutsql/postgresql-driver` | Execution, progress and resumption (Decision 5): `src/history.ts` (progress table, validation), a new `src/progress.ts` (the pure resumption rule), step execution, immediate cleanup, messages, `PostgresExecutionError` fields, rollback direction                                                                                                                                                                       | Unit tests of the resumption rule. Native tests 2 to 12 of Decision 8. `DEVELOPMENT.md` (execution, progress table, breaking changes: older drivers refuse a database with a progress table, which their introspection reads as a user table), `README.md` (partial failure, resumption, `lock_timeout` for steps) | PGA-10-4   |
| PGA-10-6 | Closure                       | Native acceptance through the CLI in `apps/demo/tests/postgresql.test.ts`: generate a migration that adds a `CONCURRENTLY` index on a table with rows, interrupt its build with a lock timeout while another session holds a write transaction, apply again to resume, and check that a migration without the opt-in fails atomically. Corpus acceptance per [ADR 0019](0019-postgresql-adoption-priorities.md) Decision 4 | The acceptance test passes. `docs/postgresql-adoption.md` milestone record with the corpus rate; roadmap ticks and status; `apps/demo/README.md` if the demo schema changes                                                                                                                                        | PGA-10-5   |

PGA-10-2 to PGA-10-5 are sequential, because each slice's refusal keeps the previous one safe. The CLI needs no change: warnings print at `generate`, errors print their message, and a partly applied file is passed again. PGA-10-6 confirms this through the CLI.

## Native probes

PostgreSQL 18.7 (`aarch64-apple-darwin24.6.0`) was probed through the native harness that the driver tests use (`libs/postgresql/tests/native/server.ts`, embedded `embedded-postgres` 18.7). Each probe ran in a fresh database created from `template0`, with a table `t` of 1,000 rows and further connections opened to the same database. The probe script is not part of the repository.

| #   | Probe                                          | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | Transaction blocks and multi-statement queries | `CREATE INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY` and `REINDEX INDEX CONCURRENTLY` after `BEGIN` fail with "… cannot run inside a transaction block" (`25001`). So does a multi-statement simple query containing one, whether it comes first or last. A single statement succeeds, with or without a trailing `;`, and so does a named (extended-protocol) query. `DROP INDEX CONCURRENTLY` refuses two names ("does not support dropping multiple objects", `0A000`) and `CASCADE` (`0A000`). `IF EXISTS` on a missing index gives a notice. `COMMENT ON INDEX` succeeds outside a transaction. `SET LOCAL` outside a transaction only warns "SET LOCAL can only be used in transaction blocks"                                                                                                                                                                                                                                                                     |
| P2  | Interrupted builds                             | A second session holds an open transaction that inserted a row. A build with `lock_timeout = '1s'` fails with "canceling statement due to lock timeout" (`55P03`), one with `statement_timeout = '1s'` with "canceling statement due to statement timeout" (`57014`), and `pg_cancel_backend` with "canceling statement due to user request" (`57014`). While blocked, the builder waits on `Lock`/`virtualxid` and holds `ShareUpdateExclusiveLock` on `t`, and a third session's `INSERT` into `t` succeeds. Each interruption leaves the index with `indisvalid = false`, `indisready = false`, `indislive = true`, and `pg_get_indexdef` identical to a valid index's. The planner does not use it. Building the same name again fails with "relation … already exists" (`42P07`). `IF NOT EXISTS` skips with a notice and leaves it invalid. `REINDEX INDEX CONCURRENTLY` makes it valid. `DROP INDEX CONCURRENTLY`, and plain `DROP INDEX` in a transaction, drop it |
| P3  | Failed unique build                            | `CREATE UNIQUE INDEX CONCURRENTLY` on a column with duplicates fails with "could not create unique index" (`23505`) and leaves an invalid index with `indisready = false`. A duplicate `INSERT` then succeeds. `DROP INDEX CONCURRENTLY` removes it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| P4  | Interrupted `DROP INDEX CONCURRENTLY`          | A second session holds an open transaction that read `t`. The drop with `lock_timeout = '1s'` fails with "canceling statement due to lock timeout" and leaves the index with `indisvalid = false`, `indisready = true`. After the other session commits, running the same `DROP INDEX CONCURRENTLY` again removes it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| P5  | Waits for other snapshots                      | A build with `lock_timeout = '1s'` times out behind a `REPEATABLE READ` transaction that only read another table, leaving an invalid index. It completes behind an idle `READ COMMITTED` transaction that read another table                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| P6  | Advisory locks outside a transaction           | `pg_advisory_lock` taken inside a transaction stays held after `ROLLBACK`. While it is held, another session's `pg_try_advisory_lock` and `pg_try_advisory_xact_lock` return false, its `pg_advisory_xact_lock` times out under `SET LOCAL lock_timeout`, and its `pg_advisory_lock` outside a transaction times out under `lock_timeout = '1s'` (`55P03`). The holder can take `pg_advisory_xact_lock` on the same key. While the holder runs a build, another session waiting in `pg_advisory_xact_lock` (in a transaction) or in `pg_advisory_lock` (autocommit) gets "deadlock detected" (`40P01`) after about 0.7 s, and the build then completes and is valid. Another session polling `pg_try_advisory_lock` every 100 ms outside a transaction does not delay a build (3 ms)                                                                                                                                                                                       |
| P7  | Session lock at disconnect                     | After `pg_terminate_backend` on the holder, another session's `pg_try_advisory_lock` returns true                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## Rejected alternatives

- **A per-migration opt-in** through a CLI flag, configuration or the decision file (Decision 1).
- **Concurrent steps before the transaction.** A failure of the transaction would then leave dropped indexes without the migration, while a failure before `COMMIT` currently leaves nothing applied. Creations also need objects that the transaction creates.
- **Concurrent steps interleaved with several transactions**, in phase order. Each boundary would be another partial-failure point. The fallback rules keep one transaction instead.
- **Silently building in the transaction** whenever a concurrent step depends on it. That ignores an explicit opt-in. Each fallback is a warning instead.
- **Accepting `IF NOT EXISTS` on steps for idempotency.** It skips an invalid index of the same name (P2), so a resumed build would report success on an unusable index. Cleanup and resumption give idempotency instead.
- **Partial rows in the history table** (a status column or a `format_version` 2). `checkpoint` and older drivers read the history table. A separate progress table keeps both unchanged, as in MySQL.
- **Inspecting after every step**, as MySQL does. Steps change only their index, and the state recorded at commit with the steps' targets is enough to decide resumption.
- **Keeping `pg_advisory_xact_lock` in each transaction plus a session lock** taken by waiting. A waiting session holds a snapshot and deadlocks with a build (P6).
- **The 5 s `lock_timeout` for steps.** A build waits for long transactions by design (P2, P5).
- **Leaving invalid indexes to drift.** They read as valid today (P2), so a failed hand-made build would pass as applied, against invariant 2.
- **Splitting enum additions and their uses into two transactions** (ADR 0028). This is not needed for concurrent steps, and it is still rejected.
- **Discarding a partly applied migration.** Its down script assumes a complete up. Restoring a backup is the remedy, as in MySQL.

## Consequences

- Schema files accept `CREATE [UNIQUE] INDEX CONCURRENTLY`, modeled as `postgresql:concurrently: true`. Core, the lock format and the CLI do not change.
- A migration that creates or drops an opted-in index on a table that survives runs `CREATE` or `DROP INDEX CONCURRENTLY` after its transaction, with its comment. Steps that depend on the transaction stay in it, with a warning. Migrations without the opt-in are byte-identical and stay one transaction.
- The script format gains steps after `COMMIT`, with a fixed comment line and a step allowlist. This is a recorded breaking change in `libs/postgresql/DEVELOPMENT.md` and `libs/postgresql-driver/DEVELOPMENT.md`.
- Every run takes the migration lock as a polled session-level advisory lock instead of `pg_advisory_xact_lock`. Its deadline is unchanged.
- A new `__uncutsql_progress` table records an unfinished migration. A failed step is reported with its statement, the cleanup of its invalid index and the remedy, and `apply` (or `down`) resumes it. A database with this table is refused by drivers from before this change.
- Invalid indexes in the managed scope are refused by name, except the target of an unfinished step, which resumption removes.
- `NewEnumValueUsed` no longer applies to indexes built after `COMMIT`.
- Limits:
  - between the drop and the build of a changed concurrent index, the table has neither index;
  - a concurrent build waits for older snapshots in the whole database, without a bound unless the target sets `lock_timeout`;
  - an index of the right name created by hand during an interruption can be mistaken for the step's result until the desired verification;
  - extract does not write `CONCURRENTLY`.
