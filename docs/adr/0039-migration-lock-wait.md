# ADR 0039 — Waiting for the migration lock

**Accepted (SCR-15-1, 2026-12-04).** This ADR amends [ADR 0004](0004-postgresql-migrations-and-driver.md) "Locking", [ADR 0010](0010-mysql-migrations-and-driver.md) "The lock", [ADR 0014](0014-duckdb-migrations-and-driver.md) "One writer per file" and [ADR 0030](0030-postgresql-non-transactional-steps.md) Decision 4 for SCR-15 of the [script semantics roadmap](../roadmaps/script-semantics.md). It records the decided list, and decides the optional bound, progress reporting and the implementation slices. Decisions are based on the source at `4d77adc`; paths are relative to the repository root. The lock format, the chain header, native replay, `adopt` and `compact` do not change, and cross-migration identity stays open (invariant 8).

## Context

A run that finds the migration lock held gives up after 5 s with "retry when it has finished". The bound was taken from the table-lock waits (`lock_timeout`, `lock_wait_timeout`), where it keeps a DDL statement from queuing application traffic behind it. Only uncutsql runs take the PostgreSQL and MySQL migration locks, so waiting on them blocks nothing but the waiting run. A second `apply` started during a long one fails instead of waiting and finding everything applied, and a run after an interruption does not wait for the interrupted statement, although ADR 0010 "The lock" says it does.

- **PostgreSQL.** `acquireMigrationLock` (`libs/postgresql-driver/src/connection.ts:261-294`) polls `pg_try_advisory_lock` every 100 ms until the session's `lock_timeout`, or 5 s when it is `0`. `apply`, `down` and `adopt` use it (`withLockedClient`, `src/index.ts:246-249`). `checkpoint` takes no lock.
- **MySQL and MariaDB.** `acquireLock` runs `GET_LOCK(name, 5)` (`libs/mysql-driver/src/history.ts:460-493`) as the uninterruptible acquire of the run (`src/index.ts:280-281`). `checkpoint` takes no lock.
- **DuckDB.** The file lock is the migration lock. `openInstance` retries a refused open every 50 ms for 5 s (`libs/duckdb-driver/src/connection.ts:120-161`), inside one promise that is an uninterruptible acquire. Both `checkpoint` and the run open the file (`src/execute.ts:161-183`, `:226`). Any process that opens the file holds this lock, an application included.
- **CLI.** `applyGenerated` calls `executor.checkpoint` while it holds the migration directory lock (`libs/cli/src/apply.ts:505-548`), a file that a killed process leaves behind (`withMigrationDirectoryLock`, `src/generate.ts:351-383`). It runs the migrations after releasing it. The CLI installs no `SIGINT` handler outside prompts, so Ctrl-C ends the process.
- **Driver to CLI.** An executor reports through its result, its error, and `extract`'s `notes` (`libs/core/src/executor.ts`). Nothing reports during a run. The CLI's `onWarning` and ADR 0038's `onExternalUse` are callbacks.
- **VS Code.** The extension (`apps/vscode`) uses `loadLanguageService`, `resolveConfig` and `schemaFiles` only. It has no apply or run path and loads no driver.

## Decision 1 — Two separate waits

The wait for the migration lock is separate from the table-lock waits. Table-lock waits keep their 5 s bound and the target's configured value: PostgreSQL's `SET LOCAL lock_timeout = '5s'` when the target sets none, with steps keeping the target's value (ADR 0030 Decision 4), and MySQL's and MariaDB's `lock_wait_timeout`. No target setting bounds the wait for the migration lock in `apply` or `down`.

## Decision 2 — A run waits until the lock is released

`apply` and `down` wait until the migration lock is released, then continue as today: the history is read under the lock. A second `apply` finds the first one's migrations applied and succeeds, or applies or resumes what the first left. A `down`, or an `apply`, whose checkpoint the other run moved backwards or past the rollback is refused by the existing checkpoint recheck.

- **PostgreSQL** keeps ADR 0030's polling of `pg_try_advisory_lock` every 100 ms outside a transaction, without a deadline. `lock_timeout` is no longer read for it.
- **MySQL and MariaDB** wait in `GET_LOCK` with no timeout. A first `GET_LOCK(name, 0)` tells whether to report a wait. MySQL then passes a negative timeout. The value is the profile's: the MariaDB slice probes whether MariaDB accepts a negative one, and otherwise re-issues a one-year timeout while the result is `0`. A `NULL` result is an error. The slice also probes that `max_execution_time` and `max_statement_time` do not end the wait, and lifts them for the wait if they do.
- **DuckDB** keeps retrying the file lock every 50 ms, without a deadline, in `checkpoint` and in the run. Only the lock conflict is retried. It waits for any process that holds the file, not only for uncutsql runs.
- **Message.** The run says once, on stderr, which database it is waiting for (Decision 5). A run that gets the lock at once says nothing.
- **`adopt`** does not change: PostgreSQL's keeps the `lock_timeout` or 5 s deadline and today's message. MySQL, MariaDB and DuckDB have no `adopt`.

## Decision 3 — Interruption

Ctrl-C stops a waiting run with nothing applied: it has run no statement of a migration and created no history table.

- In the CLI, `SIGINT` ends the process. The server or the operating system releases what the session held. The CLI holds no migration directory lock while a run may wait (Decision 5).
- For library users, interrupting the effect ends the wait, in all drivers. Each attempt to take the lock is atomic, so an interrupted run never keeps it. MySQL and MariaDB destroy the connection rather than end it, since ending it waits for the pending `GET_LOCK`. The slice probes natively that a killed or destroyed waiter does not keep the lock after the holder releases it.

## Decision 4 — No optional bound

No CLI option and no target parameter bounds the wait, so there is no message for a reached bound.

- The wait blocks nothing else, and the message says what the run waits for.
- Whoever wants a bound has one that covers the whole run: Ctrl-C, the CI job's timeout, or, for library users, interruption (`Effect.timeout`).
- A bound would need a name and a meaning in four drivers, and `lock_timeout` cannot be reused (Decision 1). It can be added later as a field of the options of Decision 5.

## Decision 5 — Progress

- **Channel.** Core adds executor options, and `checkpoint`, `apply` and `rollback` take them as a last optional parameter (`checkpoint(target, options?)`, `apply(target, migrations, desired, verifySchema, checkpoint?, options?)`):

  ```ts
  export interface ExecutionOptions {
    /** Told, at most once per call, that the call is waiting for the migration lock. */
    readonly onLockWait?: (message: string) => Effect.Effect<void>;
  }
  ```

  The driver writes the message, as it writes its errors, and core and the CLI never read it. Without the callback, the driver writes the message to stderr itself (`Console.error`), so an older CLI and library users see it. An older driver ignores the options at runtime. A driver wrapper that spreads all its arguments into a runner with a fixed number of parameters needs a type-only edit to compile against the new contract.

- **Messages.**
  - PostgreSQL, MySQL and MariaDB: `Waiting for the migration lock of database <database>: another uncutsql run, or a statement of an interrupted run, holds it.`
  - DuckDB: `Waiting for the DuckDB database <path>: another process holds it (DuckDB allows one writing process): <engine message>`. The engine's message names the process ID.
- **CLI.** `ApplyOptions` gains `onLockWait`. `applyGenerated` passes it to `checkpoint` and to the run, and calls it for the first message only, so a command says it once. `apply`, `up` and `down` print the message to stderr, followed by `Nothing is applied while waiting; press Ctrl-C to stop.` There is no periodic output and no message when the wait ends. Standard output and exit codes do not change.
- **Directory lock.** `applyGenerated` calls `executor.checkpoint` outside the migration directory lock: the checks that precede it today still do, under the lock; it is released for the call and taken again to read the lock and load the files. A waiting or interrupted run then leaves no writer file and does not block `generate`.
- **VS Code.** Nothing changes: the extension runs no migration. A `uncutsql apply` in its terminal shows the CLI's message. There is no extension slice and no extension changeset.

## Decision 6 — Implementation slices

Each slice is one session with green validation. SCR-15-2 first; SCR-15-3 and SCR-15-4 follow it in either order; SCR-15-5 is last. SCR-15-5 documents the wait of all four engines in `libs/cli/README.md` and ticks the roadmap's implementation item.

DuckDB has no table-lock wait: its file lock excludes every other process (ADR 0014). The acceptance scenario "a table-lock wait still fails after its bound" therefore applies to PostgreSQL, MySQL and MariaDB only, and SCR-15-5 checks instead that other failures to open are not retried.

| Slice    | Scope and test scenarios                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Files                                                                                                                                                                                   |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SCR-15-2 | Core's `ExecutionOptions` and Decision 5's CLI behavior. Tests with a recording executor: the options reach `checkpoint`, `apply` and `rollback`; two reports in one command print once, on stderr; a run without a wait prints nothing; the directory holds no writer file during `checkpoint`, and `generate` can run meanwhile; the checks before `checkpoint` still fail without calling it; a CLI process sent `SIGINT` while its driver waits exits and leaves no writer file                                                                                                                                                                                                                                                                                                                                              | `libs/core/src/executor.ts`, `index.ts`; `libs/cli/src/apply.ts`, `commands/database.ts`, `api.ts` and tests; `libs/core/DEVELOPMENT.md`, `libs/cli/DEVELOPMENT.md`                     |
| SCR-15-3 | PostgreSQL: Decisions 2 and 3. Tests: two concurrent applies both succeed, the second finding every migration applied, with the first holding the lock longer than 5 s (blocked on a table a third session releases after 6 s, with a longer `lock_timeout` on the first run's target); a run waits longer than 5 s, and longer than its target's `lock_timeout`, on a lock held by another session, reports once with the database, and proceeds once it is released; the same behind `pg_advisory_xact_lock`; a second apply during a concurrent build waits and succeeds; an interrupted waiting run applies nothing and creates no history table; a table-lock wait still fails after 5 s without a `lock_timeout` and after the target's value with one; `adopt` still fails on its deadline                                | `libs/postgresql-driver/src/connection.ts`, `index.ts`, `tests/connection.test.ts`, `tests/native.test.ts`, `tests/adopt.native.test.ts`; `README.md`, `DEVELOPMENT.md` of that package |
| SCR-15-4 | MySQL and MariaDB: Decisions 2 and 3, with the probes. Tests, in both packages: the concurrent-apply tests require both runs to succeed, the second finding every migration applied; the same with the first run holding the lock longer than 5 s (delayed through `StatementHook`); a run waits longer than 5 s on a `GET_LOCK` held by another session, reports once with the database, and proceeds once it is released (replaces "GET_LOCK times out against a held migration lock"); a run after an interrupted statement waits for it; an interrupted waiting run applies nothing, creates no history table and does not keep the lock; a table-lock wait (a metadata lock held by another session) still fails after 5 s, and after a configured `lock_wait_timeout`; a server statement time limit does not end the wait | `libs/mysql-driver/src/history.ts`, `index.ts`, `connection.ts`, `profile.ts` and tests; `libs/mariadb-driver/src/profile.ts` and tests; `README.md`, `DEVELOPMENT.md` of both packages |
| SCR-15-5 | DuckDB: Decisions 2 and 3, and the CLI README. Tests: two concurrent applies from two processes both succeed, the second finding every migration applied, with the first holding the file longer than 5 s; a run waits longer than 5 s in `checkpoint` and in `apply` on a file held by a child process, reports once per call with the path and the engine's message, and proceeds once it is released; an interrupted waiting run applies nothing; an open that fails for another reason fails at once; two concurrent applies in one process still record each migration once. `retryFor` stays an internal option for tests, unbounded by default                                                                                                                                                                            | `libs/duckdb-driver/src/connection.ts`, `execute.ts` and tests; `libs/duckdb-driver/README.md`, `DEVELOPMENT.md`; `libs/cli/README.md`; the roadmap                                     |

## Rejected

- An optional bound as a CLI option or a target parameter (Decision 4).
- Keeping `lock_timeout` as the PostgreSQL deadline when the target sets one: it is a table-lock setting (Decision 1).
- Drivers writing to stderr with no callback: the CLI could not print once per command or add how to stop.
- An Effect service for the report: the executor already passes what a run needs as parameters, and a service with a default hides it from the contract.
- Structured wait events for the CLI to format: the CLI would need to know each engine's cause.
- Periodic progress messages: the run knows nothing new while it waits.
- Letting DuckDB's `checkpoint` keep a bound: it is the first open of the command, so the command would still fail during a long run.

## Consequences

- Concurrent `apply` runs succeed, and a run after an interruption waits for the interrupted statement.
- A run waits without limit behind a holder that never releases: a hung session or, with DuckDB, an application that keeps the file open. The message names the database, and for DuckDB the process.
- A PostgreSQL target's `lock_timeout` no longer bounds the wait of `apply` and `down`. Scripts that relied on a quick failure need their own timeout.
- Core gains `ExecutionOptions`. Executors that ignore it behave as before.
- SQLite, libSQL and D1 do not change.
