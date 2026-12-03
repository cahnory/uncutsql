# ADR 0032 — PostgreSQL adopt: replay environment, prefix replay, comparison, object-level differences, history initialization and slices

**Accepted (PGA-12-1, 2026-12-03).** This ADR decides how PGA-12 implements `uncutsql adopt` for PostgreSQL. It covers where the prefix is replayed, how it is replayed, how the result is compared with the target, how differences are explained, how history is initialized, the messages, the documentation and the implementation slices. Statements marked P*n* come from the native probes on PostgreSQL 18.7 recorded in [Native probes](#native-probes). Statements marked H*n* are hypotheses that the slice named with them confirms.

## Context

- **Contract.** `MigrationExecutor.adopt?(target, prefix, verifySchema, desired?)` "verif[ies] a replayed prefix against an existing target, then initialize[s] its history" (`libs/core/src/executor.ts:77-83`). `compact?(migrations)` replays a prefix "on an empty database" and has no target (`:98-99`). `migrationRun` validates IDs, the root baseline, SQL and checksums (`:124-163`).
- **CLI.** `adoptGenerated` (`libs/cli/src/apply.ts:189-219`) requires an ID between the baseline (or 1) and the lock's last migration, loads the files from 0, passes those with `id <= N`, and passes `lock.database` as `desired` only when N is the last migration. `compactGenerated` (`libs/cli/src/compact.ts:69-121`) calls `executor.compact(prefix)` (`:113`). The `adopt` command prints "Initialized database history through migration N." (`libs/cli/src/commands/database.ts:78-92`). The extract success message depends on `driver.adopt !== undefined` (`:127-133`, [ADR 0031](0031-postgresql-extract.md) Decision 10), so PGA-12 needs no CLI text for it.
- **SQLite reference** (`libs/sqlite-driver/src/index.ts:425-506`). It replays the prefix in `:memory:`, checks each position, baseline checkpoint and checksum (`:437-452`), and inspects a snapshot after each migration (`:460`). It verifies the tip against `desired` when given (`:468-470`), takes `BEGIN IMMEDIATE` on the target, refuses existing history or a reserved name (`:480-492`), verifies the live model against the tip (`:493`), writes one history row per replayed snapshot and commits (`:494-500`). Its apply refusal points to adopt (`:311`).
- **Why PostgreSQL had no adopt.** [ADR 0004](0004-postgresql-migrations-and-driver.md), "Execution loop and executor operations" (`0004…:341`): replay needs an empty scratch database (`CREATEDB`), and intermediate snapshots cannot be read back from the catalog. Materializing a model in renamed namespaces of the target was rejected (`0004…:320`).
- **PostgreSQL apply today** (`libs/postgresql-driver/src/index.ts`):
  - the whole run holds a session-level advisory lock (`withLockedClient`, `:311-314`; `connection.ts:256-312`, [ADR 0030](0030-postgresql-non-transactional-steps.md) Decision 4);
  - each migration runs in a `READ COMMITTED` transaction with `transactionSettings` (`inTransaction`, `:371-396`; `connection.ts:220-224`);
  - the scope is the namespaces of the recorded snapshot (`scopeOf`, `:119-120`), extended by the namespaces a migration creates (`executeUp`, `:207-213`, [ADR 0024](0024-postgresql-managed-scope-and-external-objects.md) Decision 4). The driver never receives `managedSchemas`;
  - without history, a nonempty `public` is refused with "… apply to an empty database (adopt is not available for PostgreSQL yet)" (`:626-629`);
  - the live model is compared through `verifySchema`, then the catalog fingerprint exactly (`verifyFingerprint`, `:129-151`). The fingerprint message lists entry names ("Database catalog differs from the last applied migration: columns, indexes") and adds both `server_version_num` values when they differ;
  - every up transaction runs `checkExtensions` and `checkExternals` (`:640-643`; `extensions.ts:131`, `externals.ts:256`).
- **History** (`libs/postgresql-driver/src/history.ts`): `public."__uncutsql_migrations"` (`:25-34`) holds per migration `database_json` (the canonical model) and `catalog_json` (the fingerprint), and `server_version_num` taken from `current_setting` at insert (`recordMigration`, `:286-307`). `readHistory` creates the table on demand and validates it (`:230-283`). The progress table of ADR 0030 Decision 5 (`:314-324`) is created by the first migration that has steps.
- **Fingerprint** (`libs/postgresql-driver/src/catalog.ts:24-236`): thirteen entries (columns, comments, constraints, enums, extensions, functions, identity sequences, indexes, relations, schemas, sequences, triggers, views), read under `search_path = pg_catalog` inside a transaction (`:258-283`). It never reads object identifiers and leaves out extension-owned objects.
- **Introspection refusals** (`libs/postgresql-driver/src/inspect.ts`): `inspectDatabase` throws the first refusal ("Unsupported live schema object <kind> <name>", `unsupported` at `:698`), including invalid indexes (`refuseInvalidIndexes`, `:1737`) and row-level security, policies and rules (`:382`). `buildModel` (`:1755`) can collect every refusal instead (`Collection`, `:1414`), which `inspectForExtract` uses (`:1934-1959`).
- **Script protocol** (`libs/postgresql-driver/src/script.ts`): a `BEGIN`…`COMMIT` envelope, then steps after `COMMIT`, each `CREATE [UNIQUE] INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY` or `COMMENT ON INDEX` (`allowedStep`, `:251-277`). Reserved identifiers are refused (`:336-354`).
- **Externals.** Declarations are in the model (`DatabaseSchema.externals`, `libs/core/src/model.ts:189`) and so in the lock. Migrations do not create them.
- **Native harness.** `startEmbedded` (`libs/postgresql/tests/native/server.ts:99-146`) runs PostgreSQL 18.7 with UTF-8 and the `C` locale, as superuser `postgres`, and tests create databases with `TEMPLATE template0`.

## Decision 1 — Replay environment

- **One rolled-back transaction.** The prefix is replayed in one transaction on a _replay database_, and the transaction is always rolled back. A dropped connection rolls it back too (P6). Nothing is ever committed there, so a crash leaves at most an empty database.
- **Source of the replay database**, in order:
  1. **Supplied:** the `replayDatabase` option (CLI `--replay-database <url>`): an existing database on a PostgreSQL 18 server (`verifyServerVersion`). It must be empty: no user namespace other than `public`, and nothing that `isNonempty` (`index.ts:90-94`) counts in `public`. Otherwise: "The replay database must be empty: it holds <first objects>". It is only read and rolled back, so it can be shared and reused. Two runs that use it at the same time are serialized by the server's catalog locks.
  2. **Temporary, adopt only:** a database on the target's server.
     - **Name:** `__uncutsql_replay_` followed by the first 16 hex digits of the SHA-256 of the target's `current_database()`. Database names are unique per server, so the name is unique per target. The migration lock serializes runs per target, since advisory locks are per database (P11).
     - **Creation:** from the target's session, outside any transaction (P2), with `DROP DATABASE IF EXISTS … WITH (FORCE)` first. That drops the leftover of a crashed run against the same target. The lock is held, so no live run uses it.
     - **Options:** `TEMPLATE template0`, because `template1` objects are copied into new databases (P8). The encoding, locale provider and locales are the target's, read from `pg_database`.
     - **Removal:** `DROP DATABASE … WITH (FORCE)` when the run ends, whether it succeeds, fails or is interrupted (P2). If the drop fails, the run's message names the database.
- **Privileges** (P3):
  - **Temporary database:** `CREATEDB` or superuser. The owner of a database can create schemas and objects in `public` and trusted extensions. An untrusted extension needs a superuser.
  - **Supplied database:** `CONNECT`, and `CREATE` on the database and on `public`. Since PostgreSQL 15, a role that does not own the database lacks `CREATE` on `public` (P3).
  - **Missing `CREATEDB`:** "Cannot create the replay database on the target's server (permission denied to create database). Grant CREATEDB to this role, or pass --replay-database with an empty database on a PostgreSQL 18 server."
  - **H4 (PGA-12-6):** managed services give the role that owns an application database `CREATEDB`. Where they do not, `--replay-database` is the documented remedy.
- **Extensions.** Migrations create managed extensions, so the replay server must have them available. On the target's server, they are, since the target has them installed. An unavailable or untrusted extension fails the replay at its statement, with the server's message (Decision 2).
- **Server versions.**
  - The fingerprint is deparsed text, and every comparison is exact. Its rows were identical across `libc`, `icu` and `builtin` databases and between a committed and an uncommitted replay (P6, P7).
  - **H1 (PGA-12-4):** two PostgreSQL 18 servers of different minor versions give the same fingerprint for the same DDL. Only 18.7 was probed. If they differ, the comparison reports the differing objects (Decision 4), and the message adds both `server_version_num` values, as `verifyFingerprint` does.
  - A replay server can install another default extension version. The version is part of the fingerprint (P10).
- **`compact` (PGA-13).** `compact` has no target, so it has no temporary database. PostgreSQL `compact` requires `replayDatabase` and otherwise fails with "PostgreSQL compaction replays migrations in a database: pass --replay-database with an empty database on a PostgreSQL 18 server". The replay function (Decision 2) runs a caller-supplied effect inside the transaction before the rollback, so that PGA-13 can read the schema and rows it needs. PGA-13 decides what it reads.
- **Contract.** `libs/core/src/executor.ts` gains:

  ```ts
  export interface ReplayOptions {
    /** External declarations of the generation lock, created as stand-ins before replay (ADR 0024). */
    readonly externals?: DatabaseExternals;
    /** A database to replay in instead of the driver's default; nothing is kept in it. */
    readonly replayDatabase?: string;
  }
  // MigrationExecutor
  readonly adopt?: <V extends Error, RV>(
    target: string,
    prefix: readonly MigrationSource[],
    verifySchema: (actual: DatabaseSchema, expected: DatabaseSchema) => Effect.Effect<void, V, RV>,
    desired?: DatabaseSchema,
    options?: ReplayOptions,
  ) => Effect.Effect<void, E | V, R | RV>;
  readonly compact?: (
    migrations: readonly MigrationSource[],
    options?: ReplayOptions,
  ) => Effect.Effect<string, E, R>;
  ```

  These are optional trailing parameters: existing callers and implementers compile unchanged, so this is not a breaking change. SQLite, libSQL and D1 ignore them.

- **CLI.**
  - `uncutsql adopt <database> <N> [migrations] [--replay-database <url>]` and `uncutsql compact <N> [--yes] [--replay-database <url>]`. A driver that replays in memory ignores the flag.
  - Both commands pass `{ externals: lock.database.externals, replayDatabase }`. The externals are passed whatever N is, so a replay of an earlier prefix also gets its stand-ins.
  - There is no configuration key: the URL depends on the environment and can carry credentials, while `uncutsql.config.json` is committed. The driver redacts the replay URL in messages as it redacts the target (`connection.ts:73-82`).

## Decision 2 — Replay

- **Validation before connecting:** `migrationRun("up", prefix, undefined, digest)` (`executor.ts:124-163`), which checks IDs from 1 or a root baseline, the baseline checkpoint, nonempty SQL without NUL and checksums. The prefix must not be empty. The messages are apply's: "Invalid migration IDs, SQL or checksums" and "Expected a migration prefix". Every script then goes through `parseScript` (`script.ts:440`), so the envelope, allowed statements and reserved names are checked before anything runs.
- **Transaction.** `BEGIN ISOLATION LEVEL READ COMMITTED`, then `setUpTransaction` (search path `public`, `check_function_bodies = off`, lock timeout), as in apply.
- **Stand-ins first.** Before migration 1, in the same transaction, the driver creates one stand-in for each declaration of `options.externals`:
  - **schemas:** each external schema, except `pg_catalog` and `information_schema`;
  - **tables:** the declared columns with their types and `NOT NULL`, the `PRIMARY KEY` and the `UNIQUE` keys;
  - **functions:** the declared signature and volatility, with a `LANGUAGE sql` body `SELECT NULL::<result>` (`… WHERE false` for `SETOF`);
  - **enums:** the declared labels in order;
  - **external extensions:** `CREATE EXTENSION name SCHEMA s`, without a version, as declared.

  P9: the model and fingerprint of the managed scope over stand-ins equal those over the real objects, with their extra columns, rows and PL/pgSQL bodies. This holds for a foreign key, a default, an index expression and a view. **H3 (PGA-12-4):** it holds for every other external reference the subset accepts (`CHECK`, triggers, argument defaults, enum columns, extension types and operator classes).

  A migration that references an object with no declaration fails at its statement, and the message adds "If it is an external object, declare it in the schema files". Declarations come from the current lock. An external that only an older migration used, and that is no longer declared, therefore needs its declaration back.

- **Per migration**, as apply does it:
  1. run the body statements (`executeScript`, `index.ts:165-184`, including the check for leftover temporary objects);
  2. run the steps in the same transaction, without `CONCURRENTLY`. `script.ts` gives each step its in-transaction text: the step without its `CONCURRENTLY` token, at the position `allowedStep` checks. A `COMMENT ON INDEX` step is unchanged. `CONCURRENTLY` cannot run in a transaction block, and a plain build gives the same model and fingerprint (P5). No progress row is written;
  3. compute the scope as `executeUp` does: `public` first, then the namespaces each migration creates. Stand-in schemas exist before migration 1, so they never enter it. This is the scope apply would record, so `adopt` needs no `managedSchemas`: `generate` already checked the files' schemas against it, and apply never receives it either;
  4. take a snapshot: `inspect` (`index.ts:187-192`), the canonical model and the fingerprint, read inside the transaction. Uncommitted reads equal committed ones (P6).
- **Enum values.** A value added to an enum created in the same transaction can be used in that transaction, and replay creates every enum it uses in its own transaction. A value added to a committed type cannot (55P04, P4), but replay never has one.
- **Data statements** in hand-edited migrations run against empty tables and are rolled back.
- **Failure message:** "Replay of migration 3 failed at statement 5 of 8 (CREATE …): <server error>. Nothing was written to the target database." The statement excerpt uses `excerpt` (`script.ts:330`).
- **Module.** `src/replay.ts`: `withReplayDatabase(target, options, use)` owns Decision 1. `replay(session, prefix, externals)` returns the snapshots, each with its `MigrationSource`. A `use` callback runs before the rollback, which serves `compact`.

## Decision 3 — Comparison with the target

Order of an adopt run:

1. Validate the prefix and parse its scripts (Decision 2).
2. Connect to the target, check its server version, and take the migration lock for the whole run (`withLockedClient`).
3. **Precheck** in a read-only transaction: refuse when a relation named `__uncutsql_migrations` or `__uncutsql_progress` exists in `public`, of any kind (Decision 6). This fails before the replay starts.
4. **Replay** (Decision 2). When `desired` is given, verify the tip against it as apply's `verifyDesired` does (`index.ts:445-458`): canonicalize `desired`, drop live versions of extensions it does not pin, then call `verifySchema`.
5. **Write transaction** on the target: `READ COMMITTED` with `setUpTransaction`, as apply:
   1. check the precheck again;
   2. **refusals:** introspect the tip's scope with every refusal collected (`buildModel` with a `Collection`), without the extract-only attribute reads. These are the refusals `inspectDatabase` would throw: unsupported objects, invalid indexes ([ADR 0030](0030-postgresql-non-transactional-steps.md) Decision 6, none exempted), row-level security flags, policies and rules (unmanaged until PGA-15). All are listed in one message, one line per object in `formatExtractOmissions` form (`executor.ts:62-73`), for example `unmanaged policy public.accounts.owner_only`;
   3. **externals:** `checkExternals(session, { externals })`, the same check apply runs in every up transaction ([ADR 0024](0024-postgresql-managed-scope-and-external-objects.md) Decision 5, [ADR 0026](0026-postgresql-extensions.md) Decision 7 for external extensions), with its message. Managed extensions need no availability check: they are installed and compared exactly, version included;
   4. **comparison:** `inspect(session, scopeOf(tip))`. First the fingerprint is compared exactly with the tip's, and any difference fails with the object lines of Decision 4. Then `verifySchema(live.model, tip.model)` runs, the consumer's model check;
   5. initialize the history (Decision 5) and commit.

- **Snapshot and concurrency.** As in apply, the lock excludes other UncutSQL runs on the target and nothing else. `pg_get_*def` reads the latest catalog (ADR 0031 H3, confirmed in PGA-11-6), so a repeatable-read snapshot would not make the reads consistent against concurrent DDL either. Adopting while other tools change the schema is unsupported, as applying is.
- **Ignored, as apply ignores them:**
  - extension-owned objects (`notExtensionOwned`, `notExtensionRelation`);
  - namespaces outside the tip's scope, including the schemas of externals (invariant 3);
  - roles, grants and ownership;
  - physical attributes that `inspectDatabase` does not read (`fillfactor`, statistics targets, storage, replica identity, tablespace, clustering). They do not change what apply verifies later, and adopt changes nothing in the target.
- **Extension versions.** The version is part of the recorded state ([ADR 0026](0026-postgresql-extensions.md) Decision 6), and an outside update is drift for apply. A replay that installed another version than the target's is therefore a difference: `changed extension citext: version 1.4 instead of 1.8`. The remedy is `ALTER EXTENSION … UPDATE` on the target, or a replay database with that version.

## Decision 4 — Object-level differences

- **Where.** `src/differences.ts` in the driver: `describeDifferences(expected, actual): readonly string[]` over two `CatalogFingerprint` values.
  - The fingerprint is the driver's PostgreSQL data, so this does not belong in core.
  - Core's model diff stays described by the consumer's `verifySchema` (`libs/cli/src/apply.ts:111-147`), unchanged.
  - The fingerprint is compared before the model, so a difference is normally explained in object terms. **H2 (PGA-12-3):** every difference of the canonical model shows in the fingerprint. If one does not, the model check still fails the run with the CLI's message, so nothing is ignored.
- **Objects.** Each fingerprint entry has key columns, which give the object, and other columns, which are its attributes:

  | Entry               | Object                                                                                                                                          | Attributes                                                                    |
  | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
  | `schemas`           | `schema s`                                                                                                                                      | —                                                                             |
  | `extensions`        | `extension name`                                                                                                                                | schema, version                                                               |
  | `enums`             | `type s.t`                                                                                                                                      | labels                                                                        |
  | `relations`         | `table`, `partitioned table`, `view`, `materialized view`, `sequence`, `index`, `foreign table` from `relkind`: `s.n`                           | persistence                                                                   |
  | `columns`           | `column s.r.c`                                                                                                                                  | position, type, dimensions, not null, identity, generated, collation, default |
  | `constraints`       | `primary key`, `unique constraint`, `foreign key`, `check constraint`, `exclusion constraint`, `not-null constraint` from `contype`: `s.t.name` | definition                                                                    |
  | `indexes`           | `index s.name`                                                                                                                                  | table, definition                                                             |
  | `identitySequences` | `identity sequence of column s.t.c`                                                                                                             | type, start, increment, min, max, cache, cycle                                |
  | `sequences`         | `sequence s.n`                                                                                                                                  | type, start, increment, min, max, cache, cycle, owner                         |
  | `functions`         | `function s.f(identity arguments)`                                                                                                              | arguments, result, language, kind, volatility, strict, security definer, …    |
  | `triggers`          | `trigger s.t.name`                                                                                                                              | definition, enabled                                                           |
  | `views`             | `view s.n` (or `materialized view`, from `relations`)                                                                                           | definition                                                                    |
  | `comments`          | `comment on <kind> <name>`                                                                                                                      | text                                                                          |

- **Lines.**
  - `missing <kind> <name>`: the object is in the expected state only;
  - `unexpected <kind> <name>`: the object is in the live database only;
  - `changed <kind> <name>: <attribute> <live> instead of <expected>`, with several attributes separated by `; `. A value that spans several lines or exceeds 60 characters is not printed; only its attribute is named (`changed view public.active: definition`).

  The sub-objects of a missing or unexpected relation (its columns, constraints, indexes, triggers, comments and identity sequences) are not listed again. Lines are ordered by the entry order above, then by name in code-point order. Every difference has a line. There is no cap (invariant 2).

- **Messages.**
  - **Adopt:** "Database differs from migration 3:" followed by the lines, indented by two spaces.
  - **Apply and down:** `verifyFingerprint` (`index.ts:129-151`) prints the same lines instead of entry names, after "Database catalog differs from the last applied migration:" or "from migration N:", and keeps its server-version sentence. This is a changed message.
  - **Unchanged:** the resumption message `differsMessage` (`progress.ts:231-243`) keeps its entry names in this milestone.

## Decision 5 — History initialization

- **Rows.** In the write transaction, `readHistory(session, false, true)` creates and validates the table. Then there is one row per migration of the prefix, from 1 (or the baseline's ID) to N, with apply's columns: `id`, `sha256` (`baselineCheckpoint ?? sha256`), `dialect`, `format_version` 1, `database_json`, `catalog_json` and `applied_at = now()`. The original application time is unknown.
- **Rows before N** hold the replayed snapshot, with the replay server's `server_version_num`. They are read only as `previous` when migration N is rolled back. The live state after the down script is then compared with what a database that applied those migrations holds.
- **Row N** holds the live model and fingerprint read in step 5.4, with the target's `server_version_num`. Both equal the replayed tip, since step 5.4 checked them. The next apply compares the live database with this row (`index.ts:631-637`), so the comparison does not depend on the replay server.
- **`recordMigration`** gains a `serverVersionNum` argument. Apply passes the target's value, which is what `current_setting` gives today.
- **No progress table.** The table is created by the first migration that has steps (ADR 0030 Decision 5). Its absence means that no migration is unfinished. An existing one refuses adopt (Decision 3).
- **Atomicity.** The history table and every row are written in the comparison's transaction. A failure at any point leaves the target as it was. The replay transaction is rolled back, and the temporary database is dropped.
- **After adopt,** `apply` continues at N+1 like on a database it created, and `down` rolls back N with the recorded down SQL.

## Decision 6 — Messages

| Situation                       | Message                                                                                                                                                                                                                                 |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| apply, nonempty without history | "Refusing to apply to a nonempty database without migration history. Use adopt <database> <migration-number> to verify it and initialize its history, or apply to an empty database." (replaces `index.ts:626-629`, as SQLite's `:311`) |
| adopt, existing history         | "Database already has UncutSQL migration history (__uncutsql_migrations); run apply instead of adopt"; the same with `__uncutsql_progress` and "an unfinished migration"                                                                |
| adopt, objects it cannot manage | "Cannot adopt: the managed schemas hold objects UncutSQL cannot manage:" then one `formatExtractOmissions` line each, then "Drop or move them out of the managed schemas, then run adopt again."                                        |
| adopt, difference               | Decision 4                                                                                                                                                                                                                              |
| adopt, externals                | apply's "External objects do not match their declarations: …"                                                                                                                                                                           |
| replay failure, replay database | Decisions 1 and 2                                                                                                                                                                                                                       |
| success                         | the CLI's "Initialized database history through migration N." (unchanged)                                                                                                                                                               |

The extract success message becomes the adopt text for PostgreSQL without a CLI change (ADR 0031 Decision 10). "Driver does not support compaction" remains until PGA-13.

## Decision 7 — Documentation per slice

- `libs/core/DEVELOPMENT.md`: `ReplayOptions` and the new parameters (PGA-12-2).
- `libs/cli/README.md`: `--replay-database` on `adopt` and `compact` (PGA-12-2). PGA-12-6 removes "SQLite only" from `adopt` and the "PostgreSQL cannot adopt yet" notes, and describes PostgreSQL adoption with its privileges. `libs/cli/DEVELOPMENT.md`: options passing (PGA-12-2).
- `libs/postgresql-driver/DEVELOPMENT.md`:
  - PGA-12-3: object lines, and the changed drift message;
  - PGA-12-4: a "Replay" section (replay database, stand-ins, steps in the transaction);
  - PGA-12-5: an "Adopt" section, `adopt` removed from "Unsupported operations", which keeps `compact`, and the changed apply refusal.
- `libs/postgresql-driver/README.md`:
  - PGA-12-3: the drift message;
  - PGA-12-5: adopt, the replay database and its privileges, what is compared and ignored, extension versions, and the limits. The nonempty-database note no longer says adopt is unavailable.

## Decision 8 — Tests and implementation slices

Native tests (`libs/postgresql-driver/tests/`, embedded PostgreSQL 18.7):

1. **Replay equals apply.** A prefix of four migrations covering:
   - a schema, functions, a trigger, a view, comments and an identity column;
   - an enum with a value added in migration 2 and used in migration 3;
   - a `CONCURRENTLY` index migration.

   Each replayed snapshot equals the history row that apply writes on a new database, model and fingerprint. The same with a root baseline.

2. **Replay environment.**
   - The temporary database is gone after success and after a failing migration.
   - A leftover of the same name is dropped by the next run.
   - A role without `CREATEDB` gets Decision 1's message.
   - A nonempty `--replay-database` is refused.
   - A supplied replay database has no new object after the run.
   - A replay URL with a password does not appear in messages.
3. **Stand-ins.** `auth.users` (foreign key, view), `auth.uid()` (default, `CHECK`), an external enum column, and `citext` and `pg_trgm` in `extensions`, cover H3. An undeclared external fails with the hint.
4. **Adopt then apply.** A database created by plain SQL, equal to migration 2 of 3, is adopted at 2. `apply` then runs migration 3 and reports nothing pending afterward. `down` of 3 is verified against row 2. Adopting at the last migration verifies `desired`.
5. **Refusals.** Existing history, an existing progress table, an invalid index, row-level security with a policy and a rule, and an unsupported object are all listed in one message. The target holds no history table afterward.
6. **Differences.** A missing index, an unexpected column, a changed default, a changed view, a missing table (without its sub-objects), a changed comment and an extension version, each with its exact line. The `fillfactor`, grants and an unmanaged schema produce no line.
7. **Externals at adopt.** A declared column missing from `auth.users` fails with `checkExternals`'s message.

| Slice    | Owner                         | Scope and files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Tests and docs                                                                                                                                                                            | Depends on         |
| -------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| PGA-12-2 | Core / CLI                    | Decision 1 contract: `ReplayOptions` and the parameters in `libs/core/src/executor.ts`. CLI: `--replay-database` on `adopt` and `compact`; `adoptGenerated` and `compactGenerated` pass `{ externals, replayDatabase }`                                                                                                                                                                                                                                                                           | CLI tests with a fake driver (options for N below and at the last migration, flag passing, SQLite unchanged). `libs/core/DEVELOPMENT.md`, `libs/cli/README.md`, `libs/cli/DEVELOPMENT.md` | —                  |
| PGA-12-3 | `@uncutsql/postgresql-driver` | Decision 4: `src/differences.ts`; `verifyFingerprint` prints object lines                                                                                                                                                                                                                                                                                                                                                                                                                         | Pure tests per entry, collapsing and ordering; H2 on fixture pairs; existing drift tests with the new message. `DEVELOPMENT.md` (changed message), `README.md`                            | —                  |
| PGA-12-4 | `@uncutsql/postgresql-driver` | Decisions 1 and 2: `src/replay.ts` (temporary and supplied replay database, emptiness, version, cleanup, stand-ins, steps without `CONCURRENTLY` from `src/script.ts`, snapshots, the `use` callback). Not exported through `adopt` yet                                                                                                                                                                                                                                                           | Native tests 1 to 3; H1 recorded as confirmed or as a limit, H3. `DEVELOPMENT.md` ("Replay")                                                                                              | PGA-12-2           |
| PGA-12-5 | `@uncutsql/postgresql-driver` | Decisions 3, 5 and 6: `adopt` in `src/index.ts` (precheck, collected refusals, `checkExternals`, comparison, history rows with `serverVersionNum` in `src/history.ts`), the apply refusal message; exported                                                                                                                                                                                                                                                                                       | Native tests 4 to 7. `README.md`, `DEVELOPMENT.md` ("Adopt", "Unsupported operations", changed messages)                                                                                  | PGA-12-3, PGA-12-4 |
| PGA-12-6 | Closure                       | Milestone acceptance through the CLI in `apps/demo/tests/postgresql.test.ts`: a database created by plain SQL outside UncutSQL (tables, an index, a view, an enum, a foreign key to an external `auth.users`) is extracted, migration 1 is generated, `adopt 1` succeeds, a schema change is generated and applied, and `apply` reports nothing pending. A differing copy is refused with object lines. The "does not support adoption" assertion goes, and the extract message assertion changes | The acceptance test. `libs/cli/README.md` (Decision 7), H4 as a documented limit; corpus acceptance and the milestone record in `docs/postgresql-adoption.md`; roadmap ticks and status   | PGA-12-5           |

**Parallelism.** PGA-12-2 and PGA-12-3 are independent. PGA-12-4 needs only the `ReplayOptions` type from PGA-12-2. PGA-12-5 and PGA-12-6 are sequential.

## Native probes

PostgreSQL 18.7 was probed through the repository's embedded harness (`startEmbedded`), as superuser unless a role is named, with the driver's `catalogFingerprint` and `inspectDatabase` for the snapshot comparisons. The probe script is not part of the repository.

| #   | Probe                                 | Result                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P1  | Version                               | `server_version` 18.7                                                                                                                                                                                                                                                                                                                                                                                                    |
| P2  | `CREATE` and `DROP DATABASE`          | `CREATE DATABASE` inside `BEGIN` fails with "cannot run inside a transaction block" (`25001`) and succeeds outside. `DROP DATABASE` of a database with a connection fails with "is being accessed by other users" (`55006`). `WITH (FORCE)` drops it and terminates that connection. An idle one drops normally                                                                                                          |
| P3  | Privileges                            | Without `CREATEDB`: "permission denied to create database" (`42501`). A `CREATEDB` role creates a database, a schema and a table in `public` of it, a trusted extension (`citext`) and drops its own database. It cannot create `postgres_fdw` (untrusted, `42501`), drop another role's database ("must be owner"), or create a table in `public` of a database it does not own ("permission denied for schema public") |
| P4  | Enum values in one transaction        | In one transaction, `CREATE TYPE e AS ENUM ('a')`, `ALTER TYPE e ADD VALUE 'b'`, then a default, a `CHECK` and an index predicate using `'b'` succeed. On a committed type, the same use fails with "unsafe use of new value" (`55P04`)                                                                                                                                                                                  |
| P5  | Concurrent and plain index builds     | `CREATE INDEX CONCURRENTLY` inside a transaction fails (`25001`). The same schema with the index built concurrently or plainly gives equal models and fingerprints                                                                                                                                                                                                                                                       |
| P6  | Uncommitted replay and rollback       | The same DDL run in an uncommitted transaction gives the model and fingerprint of a committed copy. After `ROLLBACK` the database holds no relation. A table created in a transaction whose client disconnects without committing does not exist afterward                                                                                                                                                               |
| P7  | Locale providers                      | Databases with `icu` (`en`) and `builtin` (`C.UTF-8`) locale providers give the model and fingerprint of the `libc` `C` database for the same DDL (a text default, `CHECK`, enum, identity, view, function and expression index)                                                                                                                                                                                         |
| P8  | Template                              | A table created in `template1` appears in a database created without `TEMPLATE` and not in one created from `template0`                                                                                                                                                                                                                                                                                                  |
| P9  | Stand-ins for externals               | Managed `public.profiles` (foreign key to `auth.users`, default `auth.uid()`, index on `auth.norm(email)`) and a view joining `auth.users` give the same model and fingerprint of `public` over real `auth` objects (extra columns, a row, a PL/pgSQL `STABLE` function) and over stand-ins (declared columns and key, `LANGUAGE sql` bodies returning `NULL` with the same volatility)                                  |
| P10 | Extension version in the fingerprint  | `citext` offers 1.4 to 1.8. Installed at 1.4 and updated, the `extensions` entry changes from version 1.4 to 1.8                                                                                                                                                                                                                                                                                                         |
| P11 | Advisory lock scope                   | With the migration lock key held in one database, `pg_try_advisory_lock` on the same key succeeds in another database and fails in the same one                                                                                                                                                                                                                                                                          |
| P12 | `pg` target with an explicit database | `new pg.Client({ connectionString, database })` connects to the connection string's database: the replay target must be built by replacing the database in the URL, not by overriding it                                                                                                                                                                                                                                 |

Hypotheses left for the slices:

- **H1** (PGA-12-4): PostgreSQL 18 servers of different minor versions give the same fingerprint for the same DDL.
- **H2** (PGA-12-3): every difference of the canonical model shows in the fingerprint.
- **H3** (PGA-12-4): stand-ins give the real objects' snapshot for every external reference the subset accepts.
- **H4** (PGA-12-6): managed services give the owner role of an application database `CREATEDB`.

## Rejected alternatives

- **Replaying in renamed namespaces of the target** (ADR 0004). Expressions and deparsed text would need schema remapping.
- **Committing each migration in a temporary database, as apply does.** A crash would leave a populated database. A supplied database could not be reused. One rolled-back transaction leaves nothing (P6), and the steps run without `CONCURRENTLY` with the same result (P5).
- **A random temporary database name.** The leftover of a crashed run could not be told from a live run against another target on the same server, because advisory locks are per database (P11).
- **The replay URL in `uncutsql.config.json`.** The file is committed, the URL depends on the environment, and it can carry credentials.
- **The `postgres` maintenance database as the default replay database.** It may hold objects and is not the user's to write in, even in a rolled-back transaction.
- **Stand-ins from the target's catalog** (`inspectExternalReferences`). `compact` has no target, and the declarations are what the migrations were generated against and what apply checks.
- **Comparing the model only, as SQLite does.** Defaults, `CHECK` expressions, view queries and index expressions are presence only in the model, so different expressions would pass.
- **Ignoring extension versions that the schema does not pin.** The version is part of the recorded state, and apply treats an outside update as drift.
- **Refusing physical attributes** (`fillfactor`). Apply never reads them, so the refusal would protect nothing, and resetting them would change the production database.
- **Recording only row N, or the replayed tip as row N.** Rolling back N needs row N−1. A replayed tip would make the next apply compare the target with a state read on another server.
- **Raw catalog rows or entry names in difference messages.** The roadmap item requires objects. The rows hold deparsed text and internal codes (`contype`, `relkind`).
- **The differences describer in core.** The fingerprint is PostgreSQL data that core does not interpret (invariant 1).

## Consequences

- PostgreSQL gains `adopt`. It replays migrations 1 to N in one rolled-back transaction on a temporary database of the target's server, or on a supplied empty database. It takes a snapshot after each migration and compares the target with the last one, exactly, under the migration lock. Then it writes one history row per migration in the same transaction.
- Differences are explained per object: missing, unexpected, or changed with the attribute. Apply's drift message uses the same lines.
- Unsupported objects, invalid indexes, row-level security, policies and rules in the managed scope are all listed, and adopt refuses them. Extension-owned objects, unmanaged schemas, roles, grants, owners and physical attributes are ignored, as apply ignores them.
- `compact` (PGA-13) reuses the replay and needs `--replay-database`.
- **Breaking changes**, recorded in `libs/postgresql-driver/DEVELOPMENT.md`:
  - the PostgreSQL apply refusal of a nonempty database without history has a new message, which points to adopt;
  - the PostgreSQL catalog drift message of apply and down lists objects instead of fingerprint entry names;
  - `uncutsql adopt` with PostgreSQL no longer reports "Driver does not support adoption", and the extract success message for PostgreSQL becomes the adopt text. Tests that match those messages (`apps/demo/tests/postgresql.test.ts:105`, `:551`) change;
  - in history written by adopt, rows before N carry the replay server's `server_version_num`. The table format does not change.
- **Not breaking:** core's `adopt` and `compact` gain an optional trailing `options` parameter. Existing implementers and callers compile unchanged, and SQLite, libSQL and D1 ignore it.
- **Limits:**
  - the temporary replay database needs `CREATEDB` (H4), and the replay needs the extensions the migrations create;
  - an external that only an older migration used must still be declared;
  - concurrent DDL by other tools during adopt is not detected, as during apply;
  - a replay server with another minor version or default extension version can report differences (H1, P10).
