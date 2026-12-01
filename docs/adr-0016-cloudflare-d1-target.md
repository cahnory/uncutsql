# ADR 0016 — Cloudflare D1 as a SQLite provider target

**Accepted (DIA-12-1, 2026-12-01).** This ADR records what D1 accepts, verified against Cloudflare's documentation and a local D1, and how the D1 target composes SQLite with a provider under [ADR 0007 Decision 5](adr-0007-engine-version-capability-contracts.md#decision-5--the-provider-seam-for-dia-12). The [multi-dialect roadmap](../ROADMAP.dialects.md#dia-12--cloudflare-d1-provider-target) tracks the status.

The ADR is based on the source at `db51292` and on ADRs [0002](adr-0002-multi-dialect-grammar-composition.md), [0006](adr-0006-language-service-dialect-selection.md), [0007](adr-0007-engine-version-capability-contracts.md), [0008](adr-0008-shared-components-and-conformance-suite.md), [0012](adr-0012-mariadb-target.md) and [0014](adr-0014-duckdb-migrations-and-driver.md). Paths are relative to the repository root.

- **Documentation.** Cloudflare pages are cited by their path under `https://developers.cloudflare.com/`, for example `d1/platform/limits/`. Appending `index.md` to a page URL gives its Markdown source. This session read every page on 2026-12-01.
- **Local D1.** The probes ran on 2026-12-01 against Miniflare `4.20260730.0`, the local D1 that `wrangler dev` uses (`d1/best-practices/local-development/`). Its runtime is workerd `1.20260730.1`. The workerd binary embeds the SQLite source id `2024-10-21 16:30:22 03a9703e…alt1`, which is SQLite 3.47.0 with local patches. Node's `node:sqlite` on the development machine is 3.54.1. Each probe used a fresh in-memory database through `Miniflare.getD1Database()` and its Worker binding methods `batch`, `exec` and `prepare().run()`. Facts marked **(local)** come from these probes.
- **Hypotheses.** Facts marked **(H)** could not be verified in this session: they need a remote D1, and so a Cloudflare account and token. Slice 6 verifies them (Decision 9).

## Context

### Repository

1. **SQLite rebuild.** `lowerMigration` chooses `RebuildTable` for any alteration other than added columns and index changes (`libs/sqlite/src/migration.ts:292-320`). `encodeRebuild` creates the replacement under a temporary name, copies rows with `INSERT OR ROLLBACK … SELECT`, carries `sqlite_sequence` over, then drops the old table and renames the new one (`libs/sqlite/src/rebuild.ts:127-167`).
2. **Script envelope.** `encodeMigration` wraps a rebuild in `PRAGMA foreign_keys=OFF;`, `BEGIN;` … `COMMIT;`, `PRAGMA foreign_keys=ON;`. A guard table `temp.__uncutsql_migration_guard` receives preflight counts from `sqlite_schema` and a final `pragma_foreign_key_check` count through `INSERT OR ROLLBACK` (`libs/sqlite/src/migration.ts:539-644`). Without a rebuild or view drop, the script is `BEGIN;` (`BEGIN IMMEDIATE;` with a guard) … `COMMIT;` (`:540-545`). This format is a documented contract of `@uncutsql/sqlite` (`libs/sqlite/DEVELOPMENT.md:199-218`).
3. **Drop guards.** `CheckDrop` allocates a scratch table in `temp` (`libs/sqlite/src/migration.ts:451-456`) and encodes `CREATE TABLE temp.… CHECK (violation = 0)`, `INSERT OR ROLLBACK INTO … SELECT 1 … LIMIT 1` and `DROP TABLE` (`:481-496`). Scratch and guard names come from `allocate`, which avoids every model name (`:219-240`).
4. **Foreign-key diagnostics.** SQLite lowering already refuses cyclic or self-referencing drops with `ForeignKeyCycle`, and references to dropped or renamed tables with `RetainedForeignKey` (`libs/sqlite/src/migration.ts:200-262`). `MigrationDiagnostic.code` is a closed union of four codes (`:59-68`).
5. **SQLite's public lowering exports** are `lowerMigration`, `encodeMigration`, `MigrationPlanError` and the types `MigrationDiagnostic`, `MigrationOperation`, `MigrationPlan`, `MigrationWarning` and `RebuildTableOperation` (`libs/sqlite/src/index.ts:150-158`). The `dialect` record is `name: "sqlite"`, with `resolveSemanticSchema` and `supportsDropGuards: true` (`libs/sqlite/src/dialect.ts:11-27`).
6. **SQLite driver.** It runs each migration inside one `node:sqlite` transaction that also holds JavaScript work:
   - `PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;` (`libs/sqlite-driver/src/index.ts:273`);
   - reading history and inspecting the schema (`:277-300`);
   - executing the script body under an authorizer that accepts one envelope and the foreign-key pragmas only (`:321-323`, `libs/sqlite-driver/src/script.ts:20-64`);
   - a `foreign_key_check` (`:324-333`), re-inspection, verification and the history insert, then `COMMIT` (`:334-349`).

   History is `main."__uncutsql_migrations"` with `dialect = 'sqlite'` (`:25-27,142,206`). Statements are found by skipping trivia with `skipSqliteTrivia` and asking SQLite for `sourceSQL` (`script.ts:66-85`).

7. **Provider seam.** ADR 0007 Decision 5 sets these rules:
   - a provider target is a `dialect` and `driver` pair, with no core type;
   - the driver parses its own target string and reads secrets from the environment;
   - a record whose scripts the `"sqlite"` driver would refuse uses its own name;
   - a lowering variant is an explicit SQLite parameter that does not name the provider.

   The executor contract is `apply`, `checkpoint` and the optional `adopt`, `compact`, `extract` and `rollback` (`libs/core/src/executor.ts:24-57`). The CLI requires `apply` and `checkpoint` from a driver, and `parse`, `format`, `toDatabaseSchema`, `lowerMigration` and `encodeMigration` from a dialect (`libs/cli/src/plugins.ts:56-67`).

8. **Precedents.**
   - MariaDB composes over MySQL through flavor-free profile factories such as `mysqlLowering(profile)`, each hook proven by a neutral test, and a permanent grep keeps the base packages from naming the derivative (ADR 0012 Decisions 4–5; `scripts/check-codegen-boundaries.ts:124-140`).
   - DuckDB rebuilds a referenced table together with every table that references it, the **rebuild closure** (ADR 0014 Decision 1, `docs/adr-0014-duckdb-migrations-and-driver.md:179`). It shares no code with SQLite.
9. **Boundaries.** The edges are listed at `scripts/check-codegen-boundaries.ts:8-25`, and the driver-import ban at `:106-116`. `libs/sqlite` and `libs/sqlite-driver` contain no `d1`, `cloudflare`, `miniflare` or `wrangler` token today. `libs/cli/src/official-plugins.json` lists four pairs. `pnpm-workspace.yaml` allows build scripts only for the embedded-PostgreSQL packages.

### D1

**Transactions and pragmas**

- **D1-1.** "D1 manages transactions for you. It rejects SQL transaction control statements such as `BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`, and `ROLLBACK TO` when you execute them through a Worker binding or the D1 REST API." To commit statements together, `batch()` "runs the statements in order and commits them in one SQLite transaction" (`d1/sql-api/sql-statements/`). **(local)** `BEGIN`, `BEGIN IMMEDIATE`, `COMMIT`, `SAVEPOINT s`, `ROLLBACK` and `END` are refused through `batch`, `exec` and `prepare().run()`. The message asks for `state.storage.transaction()`.
- **D1-2.** "D1's foreign key enforcement is equivalent to SQLite's `PRAGMA foreign_keys = on` directive. Because D1 runs every query inside an implicit transaction, user queries cannot change this during a query or migration." Use `PRAGMA defer_foreign_keys = on` instead, which defers checks "until the end of the current transaction". It "does not disable `ON DELETE CASCADE`. Dropping a parent table can still delete child rows" (`d1/sql-api/foreign-keys/`). The statements page still lists `PRAGMA foreign_keys = (on|off)` as compatible, and warns that "D1 PRAGMA statements only apply to the current transaction" (`d1/sql-api/sql-statements/`). Migrations should call `PRAGMA defer_foreign_keys = true` (`d1/reference/migrations/`).
- **D1-3. (local)** `PRAGMA foreign_keys=OFF` is accepted and has no effect: `PRAGMA foreign_keys` still reads `1` in the same batch, after `exec`, and in the next request. `PRAGMA defer_foreign_keys=ON` reads `1` in its batch and `0` in the next request.

**Batches and statements**

- **D1-4.** `batch()`: "If a statement fails or D1 cannot commit the transaction, none of the changes in the batch take effect" (`d1/worker-api/d1-database/`). **(local)** A batch that creates a table, inserts into it and then fails leaves no table.
- **D1-5.** `exec()` takes "one or multiple queries separated by `\n`", is meant for "maintenance and one-shot tasks (for example, migration jobs)", and stops at the first error (same page). **(local)** A failing `exec` rolled back its earlier statements. Its error names line 1 and the first statement, whichever statement failed.
- **D1-6.** The REST endpoint `POST /accounts/{account_id}/d1/database/{database_id}/query` takes either `{ sql, params }`, where `sql` "supports multiple statements, joined by semicolons, which will be executed as a batch", or `{ batch: [{ sql, params }] }`. It accepts an API token with `D1 Write` (`api/resources/d1/subresources/database/methods/query/`). The REST page does not state that a batch is atomic. The statements page applies D1-1 to the REST API **(H: a REST batch is one transaction, like `batch()`)**.
- **D1-7. Limits** (`d1/platform/limits/`):
  - SQL statement length 100,000 bytes, which also applies to each statement in a batch;
  - 100 columns per table, 100 bound parameters per query, and 5 terms in a compound `SELECT`;
  - a row, string or `BLOB` of at most 2,000,000 bytes, and a `LIKE` pattern of 50 bytes;
  - a query lasts at most 30 seconds, and "Requests to Cloudflare API must resolve in 30 seconds. Therefore, this duration limit also applies to the entire batch call";
  - a query result of at most 50 MB, from 2026-11-04;
  - 10 GB per database on Workers Paid.

  "A `db.batch()` call counts as a single query" against the per-invocation limit. No limit on the number of statements in a batch is documented.

  **(local)** A 150,000-byte statement fails with `statement too long: SQLITE_TOOBIG`, and a batch of 2,000 statements succeeds. **(H)** Remote enforcement of the 30-second limit on a REST batch, and any statement-count limit.

- **D1-8. Comments (local).**
  - A prepared statement with leading `-- ` lines, such as the CLI's header lines, runs.
  - A statement made only of comments fails with "SQL code did not contain a statement".
  - So does `CREATE TABLE h3 (a); -- done`: the text after `;` counts as an empty statement.
  - `exec` fails on a leading comment line.

  ADR 0007 Decision 4 required this check.

**Schema objects and functions**

- **D1-9. Temporary schema (local).** `CREATE TABLE temp.…` fails with `not authorized: SQLITE_AUTH`. Reading `temp.sqlite_schema` succeeds and returns no rows.
- **D1-10. Conflict resolution (local).** `INSERT OR ROLLBACK` that fires inside a batch ends with "internal error; reference = …". The runtime logs "no such savepoint: `_cf_sync_savepoint_0`". The batch is rolled back. A plain `INSERT` that violates a `CHECK` fails with `CHECK constraint failed: v = 0` and rolls the batch back cleanly.
- **D1-11. Names (local).**
  - A fresh database contains the table `_cf_METADATA`, and the documentation shows `_cf_KV` (`d1/sql-api/sql-statements/`).
  - `CREATE TABLE _cf_probe` fails with `SQLITE_AUTH`, and `CREATE TABLE sqlite_probe` fails with "object name reserved for internal use".
  - `__uncutsql_migrations` can be created.
- **D1-12. Functions and pragmas (local).** `sqlite_version()` and `PRAGMA compile_options` fail with "not authorized". `pragma_foreign_key_check(NULL, 'main')`, `PRAGMA foreign_key_check`, reads of `sqlite_schema`, and writes to `sqlite_sequence` succeed. The documentation lists the supported functions only by a link to workerd's source (`d1/sql-api/sql-statements/`) **(H: the full function allowlist)**.
- **D1-13. Local fidelity.** Local development runs "the same version of D1 as Cloudflare runs globally" (`d1/best-practices/local-development/`) **(H: the remote SQLite version and authorizer equal the local ones)**.

**Tools**

- **D1-14. Wrangler.**
  - `wrangler d1 execute <DATABASE>` takes `--command` or `--file`, with `--local`, `--remote`, `--persist-to` and `--json` (`workers/wrangler/commands/d1/`). Its `--file` import is limited to 5 GiB and goes through R2 (`d1/best-practices/import-export-data/`). The import API uploads to a presigned R2 URL, then ingests and polls, and "Imports block the D1 for their duration" (`api/resources/d1/subresources/database/methods/import/`).
  - `wrangler d1 migrations apply` records applied files in its own `d1_migrations` table and rolls back a failing migration (`d1/reference/migrations/`, `workers/wrangler/commands/d1/`).
  - The current Wrangler release is `4.169.1`.

**The SQLite rebuild on D1 (local)**

- **D1-15.** The scripts of fact 2 cannot run unchanged:
  - their `BEGIN`/`COMMIT` lines are refused (D1-1);
  - their guard table in `temp` is refused (D1-9);
  - their `INSERT OR ROLLBACK` guards end in an internal error (D1-10).

  An `ADD COLUMN` script runs once its envelope is removed.

- **D1-16.** The repository's lowering generated the rebuild bodies. The probes moved the guard table to `main` and removed the envelope, then rebuilt a parent table `p` whose child `c` has two rows referencing it. The rebuild uses `DROP TABLE p` while foreign keys are on (D1-3):

  | Child's `ON DELETE`    | Without `defer_foreign_keys`           | With `defer_foreign_keys=ON`                                                            |
  | ---------------------- | -------------------------------------- | --------------------------------------------------------------------------------------- |
  | `CASCADE`              | Commits; **both child rows deleted**   | Same                                                                                    |
  | `SET NULL`             | Commits; **both links set to NULL**    | Same                                                                                    |
  | `NO ACTION` (implicit) | Fails: `FOREIGN KEY constraint failed` | Fails at commit: "Durable Object was reset and rolled back … constraints were violated" |
  | `RESTRICT`             | Fails                                  | Fails at commit                                                                         |

  Other results:
  - The same parent with no child rows rebuilds cleanly.
  - A child-only rebuild commits and keeps its rows.
  - A self-referencing table behaves like the parent: with `CASCADE`, one row of three survives.

- **D1-17. The closure works.** In one batch, without `defer_foreign_keys`:
  - create the replacement parent `__p`, and copy into it;
  - create the replacement child `__c` with `REFERENCES "__p"`, and copy into it;
  - drop `c`, then `p`;
  - rename `__p` to `p`, then `__c` to `c`.

  This keeps every child row and link for `CASCADE`, `SET NULL` and `NO ACTION`. Renaming `__p` rewrites the child's reference to `REFERENCES "p"`, so `sqlite_schema` stores `CREATE TABLE "c" (… REFERENCES "p" (id) …)`. A self-referencing table rebuilt into a replacement that references its own temporary name keeps all rows and links for the same three actions.

## Decision 1 — Composition: `@uncutsql/d1` and `@uncutsql/d1-driver` over SQLite

The D1 target is the pair `@uncutsql/d1` + `@uncutsql/d1-driver`. Neither SQLite package gains a D1 dependency or mention.

**`@uncutsql/d1`, the provider's dialect record.** It is composed from SQLite's public exports, as ADR 0007 Decision 5 item 3 prescribes.

| Member                                                  | Source                                                                                                                                                                 |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parse`, `format`, `combineSchemas`, `toDatabaseSchema` | SQLite's, unchanged. D1 runs SQLite's parser (D1-13), and the probes found no grammar difference.                                                                      |
| `resolveSemanticSchema`, `languageService`              | SQLite's, re-exported. Type affinity and keys are the engine's, and D1 is the engine. So codegen works.                                                                |
| `lowerMigration`, `encodeMigration`                     | SQLite's lowering built with a D1 profile (Decision 2), followed by D1's diagnostics (Decision 3).                                                                     |
| `name`                                                  | **`"d1"`**. Its scripts have no envelope, so the `"sqlite"` driver would refuse them (ADR 0007 Decision 5 item 4). A mismatched pair is refused when the lock is read. |
| `supportsDropGuards`                                    | `true`. The guard runs as a plain `CHECK` insert in a `main` scratch table (D1-10, Decision 2).                                                                        |

- **Dependencies:** `@uncutsql/codec`, `@uncutsql/core`, `@uncutsql/sqlite` and `effect`. There is no Cloudflare package, so invariants 1 and 8 hold: the dialect imports no driver, and SQLite does not know D1.
- **Exports:** `dialect`, `languageService`, `lowerMigration`, `encodeMigration`, `D1PlanError` and `D1MigrationDiagnostic`.

**`@uncutsql/d1-driver`, the executor.** It is described in Decision 4.

- **Dependencies:** `@uncutsql/core`, `@uncutsql/d1`, `@uncutsql/sqlite`, for `@uncutsql/sqlite/tokens` and the schema decoder used by inspection as in `libs/sqlite-driver/src/index.ts:72-83`, and `effect`.
- It does not depend on `@uncutsql/sqlite-driver`, whose executor is built on `node:sqlite` transactions (fact 6) that D1 cannot offer (D1-1).

**Why not reuse SQLite's record unchanged.** D1 refuses three things SQLite's scripts contain: the envelope, `temp` scratch tables and `INSERT OR ROLLBACK` (D1-15). It also cannot disable foreign keys around a rebuild (D1-3, D1-16).

## Decision 2 — Lowering variant: `sqliteLowering(profile)` with four flavor-free fields

D1 needs a different rebuild strategy, not just diagnostics. With diagnostics only, every rebuild of a referenced table would be refused, and D1 enforces foreign keys always. D1-17 shows a strategy that preserves data on D1. It is engine-neutral: it also holds on SQLite with foreign keys on. So it can be expressed as a parameter of SQLite's lowering.

**`@uncutsql/sqlite` gains `sqliteLowering(profile?)`, which returns `{ lowerMigration, encodeMigration }`.** The default profile reproduces today's output byte for byte. The existing `lowerMigration` and `encodeMigration` exports become its default instance, with unchanged names and types. This is the MariaDB pattern (fact 8). Each field is named after what it controls, never after D1. Each is proven in `libs/sqlite/tests` with `node:sqlite`, without D1:

| Field               | Default (SQLite today)                                                             | D1 profile  | What it changes                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------- | ---------------------------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `envelope`          | `"transaction"`: `BEGIN`/`COMMIT`, plus the `foreign_keys` pragmas around rebuilds | `"none"`    | With `"none"`, the script is only its warning lines and the body. The driver owns atomicity. `"none"` requires `referencedRebuild: "closure"`, because nothing else disables foreign keys.                                                                                                                                                                                                                                                                                 |
| `scratchSchema`     | `"temp"`                                                                           | `"main"`    | The schema in which `allocate` places `__uncutsql_migration_guard` and `__uncutsql_drop_guard`. Allocation already avoids model names (fact 3). Every scratch table is dropped in the same script.                                                                                                                                                                                                                                                                         |
| `abortStatement`    | `"INSERT OR ROLLBACK"`                                                             | `"INSERT"`  | The verb of the guard and row-copy inserts. A plain `INSERT` aborts the statement, and the executor rolls back. On D1 this is the clean failure (D1-10).                                                                                                                                                                                                                                                                                                                   |
| `referencedRebuild` | `"disableForeignKeys"`                                                             | `"closure"` | With `"closure"`, rebuilding a table also rebuilds every table that references it, transitively, as in D1-17. Each replacement references the replacements' temporary names, self-references included. Tables are dropped children first and renamed parents first. Triggers, views and indexes of every table in the closure are re-created through the existing paths (`libs/sqlite/src/migration.ts:336-458`). The `-- WARNING:` lines name every table that is copied. |

**Diagnostics of the closure strategy.** These are added to SQLite's `MigrationDiagnostic` union, a minor and additive change recorded in `libs/sqlite/DEVELOPMENT.md`:

- `ForeignKeyCycle`, already used for drops (fact 4), when the closure contains a cycle between distinct tables. Ordering the copies would need deferred checks, and D1-16 shows that a deferred violation left by a drop fails at commit. Lifting this refusal needs a probe and an amendment.
- `UnsupportedRowCopy`, unchanged, when the closure contains a table whose rows cannot be copied.

**Not in the profile.** A replacement of the whole plan, a D1 string, or a version or provider test inside `libs/sqlite`. The boundary script enforces the last two (Decision 7).

## Decision 3 — D1 diagnostics in `@uncutsql/d1`

`@uncutsql/d1`'s `lowerMigration` runs the profiled SQLite lowering, then inspects its plan. Its `encodeMigration` inspects the encoded statements. Each refusal is a `D1PlanError` with `D1MigrationDiagnostic` entries: `table`, `message`, and a remedy in the message. They are raised at `generate` time, before anything reaches D1 (invariant 10).

| Code               | When                                                                                                                           | Source of the rule | Remedy in the message                             |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ------------------ | ------------------------------------------------- |
| `ReservedName`     | A table, index, view or trigger of the after model named `_cf_…`, case-insensitively (`sqlite_…` is already refused by SQLite) | D1-11              | Rename the object                                 |
| `ColumnLimit`      | A table of the after model with more than 100 columns                                                                          | D1-7               | Split the table                                   |
| `StatementTooLong` | An encoded statement longer than 100,000 bytes in UTF-8                                                                        | D1-7               | Shorten the definition (view, trigger or `CHECK`) |

The plan's `ForeignKeyCycle` and `UnsupportedRowCopy` (Decision 2) pass through unchanged.

**Left to the driver, because only execution can see them:**

- the 30-second request limit (D1-7);
- the 2 MB row limit when a rebuild copies rows;
- functions D1's authorizer refuses (D1-12).

The driver reports each with the migration ID, D1's message and a remedy: split the migration, or replace the function. A static function allowlist is a follow-up, once D1-12's hypothesis is verified.

## Decision 4 — Execution: the D1 REST API and Miniflare, in `@uncutsql/d1-driver`

**Transports.** The driver talks to D1 through one internal interface, `batch(statements: readonly string[]) → results`, with two implementations:

- **Remote: the D1 REST API** `/query` with a `{ batch: [...] }` body (D1-6), through the global `fetch`. It adds no dependency.
- **Local: Miniflare's D1 binding**, from `Miniflare.getD1Database()`. This is the local D1 of `wrangler dev` (D1-13). `miniflare` is an optional peer dependency, imported dynamically only for local targets. Without it, a local target fails with "Install miniflare to use d1-local targets".

**Wrangler is not used.**

- `wrangler d1 execute --file --remote` goes through the import API (D1-14), whose atomicity for a multi-statement file is undocumented, and which blocks the database.
- Wrangler's output would have to be parsed from `--json`.
- Its `migrations apply` keeps a second history table.
- Wrangler would be a large dependency of a driver whose two transports need none at run time.

Users keep using Wrangler for everything else: creating databases, `wrangler dev`, and export.

**Target forms.** The driver parses them itself, as ADR 0007 Decision 5 item 2 allows. No CLI option is added.

- `d1://<account_id>/<database_id>`: a remote database. The API token comes from `CLOUDFLARE_API_TOKEN`, the variable Wrangler reads, and needs `D1 Write`. It never appears in the target. `redactTarget` returns the target unchanged, because it holds no secret.
- `d1-local://<database_id>[?persist=<directory>]`: a local database. The directory defaults to `.wrangler/state/v3/d1` in the working directory, so `wrangler dev` with the same `database_id` sees the same data **(H, slice 4: Wrangler's local layout)**.

**Executor operations.**

- `apply`, `checkpoint` and `rollback`. Down scripts are D1 scripts, executed by the same protocol.
- `extract`: one read of `sqlite_schema`.
- `adopt`: slice 7, if its verification fits the protocol below. Otherwise it is left out, and the CLI reports the operation as unsupported.
- `compact` is left out. It would have to replay migrations on the D1 engine, which the driver cannot assume is local.

**Statement splitting.** The driver splits a script with `skipSqliteTrivia` and `node:sqlite`'s `sourceSQL` on an in-memory database, as in `libs/sqlite-driver/src/script.ts:66-85`. It sends each statement without its surrounding trivia. Comment-only segments, including the CLI's header lines (ADR 0007 Decision 4), are never sent (D1-8). The driver refuses any transaction-control statement, `ATTACH`, a `temp` object, and any pragma other than `defer_foreign_keys` and `foreign_key_check`, with the statement and the reason. It never relies on D1's own refusal (ADR 0007 Decision 5 item 4).

## Decision 5 — History, verification and resumption without spanning transactions

The SQLite driver interleaves reads, JavaScript checks and writes in one transaction (fact 6). On D1 each request is its own transaction (D1-1), so the work splits into a read request and one atomic write batch per migration.

1. **Read request.** One batch reads:
   - the history table `main."__uncutsql_migrations"`, with the same columns as the SQLite driver and `dialect = 'd1'`;
   - the `main` objects of `sqlite_schema`, excluding `sqlite_…`, `_cf_…` and the history table.

   The driver then:
   - checks `continuesRun`;
   - decodes the live model, with SQLite's grammar and `toDatabaseSchema`;
   - verifies the `"applied"` stage against the tip's snapshot.

   An empty history with a nonempty schema is refused, as in SQLite.

2. **Expected model, before anything is written.** The driver replays the live schema's SQL and the migration's statements on an in-memory `node:sqlite` database, with foreign keys on. It then decodes the result. This gives the snapshot to record. At the last migration, the driver verifies it against `desired` before sending. The replay also validates every statement against SQLite. Node's SQLite is newer than D1's (Context), so a statement that D1 refuses still fails in step 3, atomically.
3. **Write batch.** It runs, in order:
   - a **tip guard** that fails unless the history tip still has the ID and checksum read in step 1. It is a `CHECK (violations = 0)` insert into a `main` scratch table, the D1-10 form. A concurrent applier therefore makes the batch fail.
   - the migration's statements;
   - a `pragma_foreign_key_check` guard;
   - the history insert with the replayed snapshot;
   - the scratch table's drop.

   A failure anywhere rolls back the whole batch (D1-4, D1-6), so the database stays at the previous migration.

4. **Read-back.** After the commit, the driver decodes the live model again and compares it with the replayed snapshot. A difference fails the run with "migration N committed, but the live schema differs from the replayed model". It names the objects. The next `apply` sees the drift through step 1.

**Consequences for resumption.** A migration is either fully applied, with its history row, or not at all. `ExecutionResult.appliedIds` and the error's `appliedIds` mean what they mean for SQLite. No progress table and no partial state exist, unlike MySQL. The one new failure mode is step 4's, a divergence between Node's SQLite and D1's. It is reported, never hidden.

**Rejected:**

- **Recording the snapshot in a second request after the commit.** A crash between the two requests leaves a row without a snapshot, and drift in that window would become the recorded state.
- **Comparing `sqlite_schema` text inside the batch.** Text that `ALTER TABLE` rewrites can differ between SQLite versions, and large schemas exceed the 100 KB statement limit (D1-7).

## Decision 6 — Native and local test harness

- **Pin.** `@uncutsql/d1-driver` has the devDependency `miniflare` `4.20260730.0`, exact and locked. It brings workerd `1.20260730.1` and SQLite 3.47.0 (Context). The workerd binary comes from its platform package, `@cloudflare/workerd-darwin-arm64` on the development machine. Under npm it ran without workerd's postinstall script. Slice 4 confirms this under pnpm before considering an `allowBuilds` entry.
- **Running.** The tests run in-process, with no container and no download beyond the lockfile. Each check gets a fresh in-memory D1. `UNCUTSQL_D1=off` skips them with its reason. Any other failure to start fails the run with a remedy, as with the other native harnesses.
- **Probes.** `libs/d1-driver/tests/native/probes.test.ts` turns facts D1-1 to D1-17 into assertions. When the pin moves, they show which fact changed.
- **Remote.** Remote checks are opt-in, run by the operator: `UNCUTSQL_D1_REMOTE=d1://<account>/<database>` with `CLOUDFLARE_API_TOKEN`, against a disposable database. They run the probe subset that marks hypotheses, plus `migrationConformance`. `pnpm check` never needs a Cloudflare account.
- **Remote run: pending an operator (2026-12-01).** Slice 6 (DIA-12-7) added the REST transport and the suite `libs/d1-driver/tests/remote/remote.test.ts`, but its session had no Cloudflare account, so every **(H)** fact above is still a hypothesis. Run, against a disposable database, then amend this ADR with the results:

  ```sh
  UNCUTSQL_D1_REMOTE=d1://<account_id>/<database_id> CLOUDFLARE_API_TOKEN=<token with D1 Write> \
    pnpm --filter @uncutsql/d1-driver check:remote
  ```

  If the atomicity check fails, a REST batch is not one transaction and Decision 5 must be revisited before remote targets are used.

## Decision 7 — Conformance, boundaries and the CLI

**Conformance (ADR 0008).**

- `libs/d1/tests/conformance.test.ts`:
  - `captureIsolation`;
  - `modelConformance("D1", …)` over SQLite's valid fixtures, through `@uncutsql/sqlite/conformance` if exported, otherwise a fixture list;
  - an isolation check: building the D1 profile leaves SQLite's default `encodeMigration` output byte-identical for SQLite's migration corpus.

  `grammarConformance` stays SQLite's: D1 reuses SQLite's grammar object, so it has no assembly of its own.

- `migrationConformance("D1", …)` runs from `@uncutsql/d1-driver`'s native tests, with `NativeTargets` that yield fresh local databases (`libs/conformance/src/migration.ts:23-38`).
- **Rebuild acceptance** on local D1, the roadmap's criterion:
  - a child rebuild;
  - a parent with `CASCADE`, `SET NULL` and `NO ACTION` children that have rows;
  - a self-reference, and a grandchild.

  Rows and links must be preserved. A two-table cycle must be refused with `ForeignKeyCycle`.

**Boundaries** (`scripts/check-codegen-boundaries.ts`):

- `d1: ["codec", "conformance", "core", "sqlite"]` and `"d1-driver": ["conformance", "core", "d1", "sqlite"]`;
- `d1` joins the owners whose `src/` may not import a driver, and the pattern gains `miniflare` and `wrangler`;
- a new gate fails when a file under the `src/` or `tests/` of `libs/sqlite` or `libs/sqlite-driver` matches `/\bd1\b|cloudflare|miniflare|wrangler/i` (fact 9).

**CLI.** `official-plugins.json` gains `{ "dialect": "@uncutsql/d1", "drivers": ["@uncutsql/d1-driver"] }`, with its init tests. `libs/cli` gains no dependency and no code path.

## Decision 8 — Scope

**In scope:** the SQLite profile, the D1 record and diagnostics, both transports, the history protocol, local conformance and rebuild acceptance, the CLI entry and the demo sequence on local D1.

**Out of scope, with the reason recorded:**

- **D1 read replication and sessions.** Migrations go to the primary.
- **Time Travel restore** as a rollback mechanism.
- **`compact`** (Decision 4).
- **Lifting `ForeignKeyCycle` in the closure** (Decision 2).
- **A function allowlist** (Decision 3).
- **Native `ALTER TABLE … DROP COLUMN` or `RENAME COLUMN`** in place of rebuilds. That would change SQLite's lowering for every SQLite target, so it needs its own ADR.

## Decision 9 — Implementation slices

Each slice fits one session, ends with `pnpm check` green, and updates the DIA-12 status. Slices that change `libs/sqlite` measure its type-check instantiations before and after (ADR 0002 Decision 10).

1. **Profile factory and script fields.**
   - `sqliteLowering(profile)` with `envelope`, `scratchSchema` and `abortStatement`. `lowerMigration` and `encodeMigration` become its default instance.
   - Neutral `node:sqlite` tests for each field, and a byte-identity test of the default over the existing migration tests.
   - `libs/sqlite/DEVELOPMENT.md`: the profile, and the script format per field value.
   - `envelope: "none"` is rejected unless `referencedRebuild: "closure"` is set, which the next slice adds. Until then, a test asserts the refusal.
2. **Rebuild closure.**
   - `referencedRebuild: "closure"`: temporary-name references, drop and rename order, triggers, views and indexes, warnings, and `ForeignKeyCycle`.
   - Neutral tests on `node:sqlite` with foreign keys **on**: child, parent with `CASCADE`, `SET NULL` and `NO ACTION`, self-reference, grandchild and cycle. Rows and links must be preserved.
3. **`@uncutsql/d1`.**
   - The package with README and DEVELOPMENT, and the record of Decision 1.
   - The diagnostics of Decision 3.
   - Boundaries and the SQLite-side gate (Decision 7), and the conformance and isolation tests.
4. **Driver skeleton and local harness.**
   - `@uncutsql/d1-driver` with the transport interface, the Miniflare transport, and target parsing for `d1-local://`, checking Wrangler's local layout (Decision 4).
   - The statement splitter and its refusals.
   - Miniflare pinned (Decision 6), `UNCUTSQL_D1=off`, and the probe tests D1-1 to D1-17.
5. **Apply, rollback and checkpoint.**
   - The protocol of Decision 5: read request, replay, tip guard, write batch and read-back.
   - `extract`, and the execution-time error mapping (Decision 3).
   - `migrationConformance` and the rebuild acceptance on local D1.
   - The concurrent-applier test: two drivers race, and one fails on the tip guard.
6. **Remote transport.**
   - The REST transport for `d1://`, with `CLOUDFLARE_API_TOKEN` and error mapping for authentication, limits and timeouts. Tests use a recorded fake `fetch`.
   - The opt-in remote run of Decision 6, which settles every **(H)** fact. The results amend this ADR. If a REST batch is not atomic, this slice returns `rescope`.
7. **CLI, demo and closure.**
   - The official-plugins entry, the demo sequence on local D1 (`generate`, `apply`, a rebuild, `rollback`, `codegen`), and `adopt` if Decision 4 allows it.
   - Closure greps, and the DIA-12 Outcome.

## Rejected alternatives

- **Reusing `@uncutsql/sqlite`'s record and `"sqlite"` name**, with a driver that strips the envelope. The scripts would still use `temp` and `INSERT OR ROLLBACK`, and rebuilds would silently delete or null child rows (D1-16).
- **Diagnostics only: refuse every rebuild of a referenced table on D1.** The variant is small and engine-neutral (D1-17), and the roadmap allows it. Refusing would leave common alterations, such as a `NOT NULL` or type change on any parent table, impossible on D1.
- **`PRAGMA defer_foreign_keys=ON` around SQLite's existing rebuild**, as the D1 documentation suggests. Cascades still fire, and deferred violations from the drop fail at commit (D1-16).
- **Wrangler as the transport.** See Decision 4.
- **A shared SQLite-family package**, or sharing DuckDB's closure code. There is one SQLite-family lowering, and DuckDB's closure works on a different engine and plan (invariant 1, ADR 0008).
- **Driver options in configuration.** Both targets fit in one string plus one environment variable (ADR 0007 Decision 5 item 2).

## Consequences

- `@uncutsql/sqlite` gains `sqliteLowering(profile)` and possibly diagnostics, both additive. Its default script format, and so its contract with `@uncutsql/sqlite-driver`, is unchanged.
- D1 users get SQLite's schema language, codegen and editor support unchanged. Their migrations rebuild referenced tables through the closure and run as one atomic batch each.
- Two D1-specific risks remain, each reported rather than hidden: a divergence between Node's SQLite and D1's (Decision 5, step 4), and the 30-second request limit on large rebuilds (Decision 3).
- Slice 6 settles the hypotheses. A hypothesis that turns out false amends only the decision that relies on it.
