# @uncutsql/postgresql-driver

The PostgreSQL driver for [UncutSQL](../../README.md). It applies and rolls back migrations on a
**PostgreSQL 18** server, and extracts and adopts existing databases, using
[pg](https://node-postgres.com).

## Setup

```json
{
  "dialect": "@uncutsql/postgresql",
  "driver": "@uncutsql/postgresql-driver"
}
```

## Usage

The database target is a `postgresql://` (or `postgres://`) URI. Leave the password out of it
and provide it through `PGPASSWORD` or `~/.pgpass`, so it stays out of your shell history:

```sh
PGPASSWORD=… npx uncutsql apply "postgresql://app@db.example.com/app?sslmode=verify-full"
npx uncutsql down "postgresql://app@db.example.com/app"
```

The URI accepts the usual connection options, such as `sslmode`, `?host=/var/run/postgresql`
for a Unix socket, or libpq `options`. Error messages never show the password.

## What to expect

- **Managed schemas only.** The driver reads `public` and the schemas your migrations create.
  Other schemas, and objects that belong to extensions, are ignored: they are never compared or
  reported as drift. In a managed schema, an object UncutSQL does not support (such as a
  column of an unsupported type) is refused by name.
  The same holds for the database-wide objects: publications, subscriptions, foreign data wrappers,
  servers, user mappings, languages, access methods, casts and transforms. Only the ones your
  migrations create are managed. They are compared exactly, fingerprinted and reported as drift. The
  others, such as the publication `supabase_realtime` that a platform creates, are ignored: not
  read, not refused, not reported. A migration that creates one that already exists fails at that
  statement, as PostgreSQL fails, and nothing is committed. `extract` has no migrations to tell
  them apart and writes every one that is not built in or owned by an extension: delete from the
  extracted files the ones another tool owns.
- **External publications, wrappers and servers.** A platform's publication, wrapper or server can
  be named without being managed: declare it with `DECLARE EXTERNAL PUBLICATION`,
  `DECLARE EXTERNAL FOREIGN DATA WRAPPER` or `DECLARE EXTERNAL SERVER`. `apply` only requires it
  to exist (`publication p is missing`, `server s is missing`, `foreign data wrapper w is missing`),
  and never creates, drops or compares anything else of it: parameters, owner, comment and the
  members it holds are left alone. The tables of your managed schemas that your schema files add to
  an external publication (`ALTER PUBLICATION p ADD TABLE t`) are managed: `apply` adds them, `down`
  removes them, and one added or removed by hand is reported as drift
  (`missing member public.messages of publication supabase_realtime`). Members in schemas you do
  not manage are never reported.
- **Enum types.** Enum types of managed schemas are migrated and checked for drift: a label added,
  renamed or reordered by hand, and a type created, renamed or dropped outside UncutSQL, are
  reported. Columns and function signatures may use them, and external enums of other schemas.
  A live database with an enum owned by an extension in a managed schema is refused, with the type
  named.
- **Types, domains and collations.** Composite, range and shell types, domains and collations of
  managed schemas are migrated and checked for drift like enum types. Base types are still refused.
- **Comments.** Comments on the objects of managed schemas are read and checked for drift: one
  added, changed or removed outside UncutSQL is reported, including one set before your driver
  read comments. Declare it with `COMMENT ON` in your schema files or remove it. The default
  comments of `public` and of extensions count as no comment. A live database is refused, with the
  object named, for a comment on a `NOT NULL` constraint, a constraint trigger's constraint, the
  index of a primary key or unique constraint, or an identity column's sequence. Comments on
  extension-owned objects, unmanaged schemas and external objects are ignored.
- **Extensions.** Columns, function arguments and results and indexes may use the types, index
  methods and operator classes of the
  [supported extensions](../postgresql/README.md#extensions), wherever they are installed; those
  of other extensions are refused by name. `pgvector` support is not yet tested against a server.
  Migrations create, update and drop the extensions declared with `CREATE EXTENSION`. A version
  changed outside UncutSQL is reported as drift; without a pinned `VERSION`, any installed
  version matches your schema files. An extension installed by hand in a managed schema such as
  `public` makes `apply` fail: drop it, or move it to a schema UncutSQL does not manage and
  declare it with `DECLARE EXTERNAL EXTENSION`.
- **Extensions are checked first.** Before running a script, `apply` fails with "Extensions are
  not available on the server: …", listing every problem, when an extension of your schema files
  is not on the server (or not at the pinned `VERSION`), is installed in another schema, has no
  update path to the pinned version, or must be created by a role that may not: an untrusted
  extension needs a superuser, a trusted one needs `CREATE` on the database. Extensions that only
  intermediate migrations create are not checked. The check also runs when nothing is pending, but
  not on `down`.
- **External objects are checked.** `apply` fails, listing every mismatch, when a declared
  external type, table, function, extension, publication, foreign data wrapper, server, role, database or tablespace is missing
  or incompatible: enums need exactly the
  declared labels, in order (a label added by the type's owner fails until you declare it); columns
  need the declared types (modifiers included), `NOT NULL` and keys; functions need the declared
  argument types, result and any declared volatility; extensions need the declared schema and any
  pinned version; publications, wrappers, servers, roles, databases and tablespaces need only exist (`role r is missing`). Extra columns and keys are
  accepted. The check also runs when nothing is pending.
  Privileges on external objects are not checked.
- **Checked before anything runs.** On a mismatch, no migration runs and the history table is not
  created. The report names the pending migrations that need each part, then the first and last of
  those relying on each object, so you know before or after which one its owner may change it:

  ```
  External objects are not compatible with the migrations to apply; nothing was applied:
    table auth.profiles column email is text, declared character varying(255): needed by migrations 4, 6
    function auth.uid() is missing: needed by migration 5
    table auth.audit is missing: declared in the lock; no migration to apply relies on it
  Migrations relying on each external (change one before the first or after the last):
    table auth.profiles: 4–6
    function auth.uid(): 5
  ```

  Which migration needs what comes from the `externals` of each migration source. A source without
  them counts as needing every declared external; the `uncutsql` CLI sets them.
  Externals are checked again in each migration's transaction, in case they change during the run.

- **`down` checks what its SQL needs**, when the source gives `down.externals`: before running and
  in its transaction, with the same report ("…the rollback of migration 7; nothing was rolled
  back"). Without them, `down` checks no external.
- **Start from an empty `public` schema.** Objects in other schemas do not count, but extensions
  installed in `public` do. `apply` refuses a `public` schema that already has tables, views, enum
  types or extensions but no UncutSQL history: [adopt](#adopt-an-existing-database) such a
  database.
- **One transaction per migration.** Data statements (`INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`)
  run in it with the schema changes. If a statement fails, the error names the statement and
  includes PostgreSQL's details, and that migration is rolled back. The
  [statements after `COMMIT`](#statements-after-commit) are the exception. Earlier migrations of
  the same run stay applied.
- **Functions and procedures.** Functions, procedures and window functions of managed schemas are
  migrated and checked for drift, with their options (`LEAKPROOF`, `SUPPORT`, every `SET`), the
  languages `internal` and `c`, `VARIADIC` arguments and `RETURN` or `BEGIN ATOMIC` bodies; a
  different owner is drift too. A live database with an aggregate, a function with `TRANSFORM` or
  a function outside the supported subset is refused, and the error names it.
- **Roles.** A migration may create, alter, rename and drop roles (`ROLE`, `USER`, `GROUP`),
  grant and revoke membership, and comment or label a role. Roles belong to the server, not to the
  database: `inspect` does not read them. Comments and labels on large objects are not allowed.
  Error messages show passwords, `CONNECTION` strings and `primary_conninfo` as `'***'`.
- **State set outside UncutSQL.** Owners, privileges, default privileges and tablespaces that your
  schema files do not declare show as drift. On a database without UncutSQL history, run `extract`,
  then `adopt`. A database with history cannot be adopted, and `apply` is refused before it runs
  the new migration, so:
  1. Declare the state you want to keep in the schema files, and run `generate`.
  2. Bring the database back to the recorded state by hand: `REVOKE` the added grants and grant
     back what was revoked, run `ALTER … OWNER TO` the role that runs the migrations, undo the
     `ALTER DEFAULT PRIVILEGES` entries, and move relations back to `pg_default`.
  3. Run `apply`: the new migration writes the state again. The grants are missing between steps 2
     and 3, so run them one after the other. State you do not want to keep only needs step 2.
     Moving a table or an index to another tablespace copies it and locks it each time, so plan
     both moves for a maintenance window.
- **Owners.** The owner of each managed object is compared, so one changed outside UncutSQL is
  drift. The role that runs the migrations has no name in a comparison: the same files verify in
  every environment. So a role that your files name and that is in fact that role reads as the role
  that runs the migrations, and if you change which role runs them, the objects of the former one
  read as owned by a named role. A migration may run `REASSIGN OWNED` and `DROP OWNED`, but not
  switch roles (see [What a migration may run](#what-a-migration-may-run)).
- **Privileges.** A migration may run `GRANT`, `REVOKE` and `ALTER DEFAULT PRIVILEGES`; large
  objects are refused by the dialect. Access lists of tables, columns, views, sequences, schemas, routines, types,
  languages, foreign data wrappers and servers are compared, so a `GRANT` or `REVOKE` run outside
  UncutSQL is drift. A role that your files do not name is compared as the role that runs the
  migrations. Grants on the `public` schema to that role are not compared, so it can be given
  `CREATE` there before its first migration; this also applies to such a grant written in your
  files. Lists of built-in objects are compared only when your schema files or a migration set
  them.
- **Default privileges.** `ALTER DEFAULT PRIVILEGES` entries are compared, so one set outside
  UncutSQL is drift: every entry `IN SCHEMA` of a managed schema, and the entries without schema of
  the role that runs the migrations. Entries without schema of another role are compared only when
  your schema files or a migration set them. A platform that sets default privileges on `public`
  needs `extract`, then `adopt`, so that your files hold them, on a database without UncutSQL
  history; with history, follow the steps of **State set outside UncutSQL**. Objects that
  `CREATE EXTENSION` creates while default privileges are in effect get grants UncutSQL does not
  record: verification names them, and a `REVOKE` in the same migration settles it.
- **Databases and tablespaces.** A migration may run `ALTER DATABASE` (except `SET TABLESPACE`)
  and `ALTER TABLESPACE`, grant and revoke privileges on both, and comment or label them. It may
  not create or drop them (see [What a migration may run](#what-a-migration-may-run)).
- **Publications and subscriptions.** A migration may create, alter and drop publications. For
  subscriptions it may create one with `connect = false` or `create_slot = false`, run the
  `ALTER SUBSCRIPTION` forms that leave the publisher alone (`CONNECTION`, `ENABLE`, `DISABLE`,
  `SET (…)` except as below, `OWNER TO`, `RENAME TO`, `SKIP`, and publication lists with
  `refresh = false`), and drop one that has no slot: run `ALTER SUBSCRIPTION s DISABLE` and
  `ALTER SUBSCRIPTION s SET (slot_name = NONE)` first. Reading a subscription
  that your migrations create needs a superuser: the connection string is not readable otherwise.
  A role that is not a superuser can apply to a database whose subscriptions are all ignored.
- **Aggregates, event triggers, rules and policies.** A migration may create, alter and drop them
  (and `CREATE OR REPLACE TRIGGER`, and temporary sequences, which must be dropped in the same
  migration). A migration that leaves a rule, a policy, an aggregate or an event-trigger function in
  the database is refused at inspection, after its statements, and rolled back.
- **Extended statistics.** `CREATE`, `ALTER` and `DROP STATISTICS` of managed schemas are migrated
  and checked for drift: columns, expressions, kinds, statistics target, comment and owner. Rules,
  policies, row-level security, aggregates and event-trigger functions are refused when the database
  has them, as listed under Aggregates, event triggers, rules and policies.
- **Triggers.** Triggers on tables and views of managed schemas are migrated and checked for drift,
  `WHEN` conditions and arguments included. Their function may live in an unmanaged schema, which
  is not touched. A live database is refused, with the trigger named, when a trigger is disabled
  (`DISABLE TRIGGER`), set to `ENABLE REPLICA` or `ENABLE ALWAYS` (a clone on a partition
  included), or calls a function owned by an extension (such as `moddatetime`). The `FROM` table
  of a constraint trigger and the extensions a trigger depends on (`ALTER TRIGGER … DEPENDS ON
  EXTENSION`) are read and checked for drift.
- **Partitions.** Partitioned tables, their partitions and partitioned indexes are migrated and
  checked for drift, with the keys, foreign keys and row triggers that partitions get from their
  parent. `ALTER TABLE … DETACH PARTITION … CONCURRENTLY` runs after `COMMIT` (see
  [Statements after `COMMIT`](#statements-after-commit)); `… FINALIZE` is refused. Unlogged and
  temporary partitions are refused.
- **One run at a time.** Concurrent runs on the same database wait for each other through an
  advisory lock. `apply` and `down` wait until it is released, without a time limit, then
  continue: a second `apply` finds the first one's migrations applied. A waiting run says once, on
  stderr: "Waiting for the migration lock of database app: another uncutsql run, or a statement of
  an interrupted run, holds it." Press Ctrl-C to stop it: nothing is applied while it waits. Your
  `lock_timeout` does not bound this wait, only the waits for table locks; to bound a run, use your
  CI job's timeout. `adopt` still waits for your `lock_timeout` or five seconds, then fails: retry
  when the other run has finished.
- **Invalid indexes are refused.** An index of a managed schema left invalid by a failed or
  interrupted `CREATE`, `DROP` or `REINDEX … CONCURRENTLY`, or still being built, makes `apply`
  and `down` fail with its name. Drop it with `DROP INDEX CONCURRENTLY`, or rebuild it with
  `REINDEX INDEX CONCURRENTLY`. The leftovers of the unfinished statement of a migration are the
  exception (below).
- **Statements after `COMMIT`.** A few statements run after a migration's transaction; see
  [Statements after `COMMIT`](#statements-after-commit).
- **Drift detection.** Before running anything, the driver checks that the live schema still
  matches the last applied migration, and reports any difference instead of overwriting it. A
  difference your schema files do not capture, such as a changed default or view query, is listed
  object by object:

  ```
  Database catalog differs from the last applied migration:
    changed trigger public.orders.audit: definition
    changed column public.orders.status: default 'new'::text instead of 'open'::text
    changed view public.active: definition
  ```

  `instead of` follows the live value and precedes the expected one; long or multiline values are
  not printed. Owners, privileges and default privileges are compared too (see Owners, Privileges
  and Default privileges).

- **Session settings.** The driver connects with these startup options, after your own (the
  URL's `options`, else `PGOPTIONS`): `search_path=public`, `standard_conforming_strings=on`,
  `client_encoding=UTF8`, `row_security=on`, an empty `default_tablespace` and
  `default_table_access_method=heap`. They override a database or role default, and your own
  value, for those six settings. `RESET` and `DEFAULT` give the same values. Each migration starts
  without prepared statements, and its cursors and settings end with it.
  Unless you set your own, `lock_timeout` is five seconds, so a migration waiting on a busy table
  fails quickly instead of blocking your application. This does not apply to the wait for another
  run. Function bodies are not checked when a migration creates them
  (`check_function_bodies = off`, as with pg_dump): a body error appears at the function's first
  call.
- **`session_replication_role` must be `origin`.** `apply`, `down`, `adopt` and `compact` refuse
  to run otherwise, before any statement, because triggers and foreign keys would not fire. Remove
  the default: `ALTER ROLE … RESET session_replication_role`,
  `ALTER DATABASE … RESET session_replication_role`, the server configuration, or your URL's
  `options`.
- **PostgreSQL 18 only.** Other server versions are refused.

Applied migrations are recorded in `public.__uncutsql_migrations`, and a partly applied one in
`public.__uncutsql_progress` (created by the first migration with statements after `COMMIT`).
Leave both in place.

## Statements after `COMMIT`

These may follow `COMMIT`, in any order: `CREATE INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY`
and `COMMENT ON INDEX`; `VACUUM`, `ANALYZE`, `CLUSTER` and `REINDEX`, in every form
(`REINDEX … CONCURRENTLY` too, except `SYSTEM`); and `ALTER TABLE [IF EXISTS] [ONLY] name DETACH
PARTITION partition CONCURRENTLY`. Anything else is refused before any statement runs.

- **Each commits alone**, outside any transaction, in the order written.
- **`lock_timeout`.** The five-second default does not apply: these statements wait for
  transactions that use the table, and some for older snapshots anywhere in the database, with no
  time limit unless you set one (`options=-c lock_timeout=…` in the target). `CLUSTER`,
  `VACUUM FULL` and `REINDEX` without `CONCURRENTLY` block writers while they run.
- **A failed statement leaves the migration partly applied.** The error names the statement and
  what is committed, for example "Migration 3 stopped at statement 7 of 8 (…): canceling
  statement due to lock timeout. Its transaction (statements 1–5) and statement 6 are committed.
  The invalid index public.orders_created_idx was dropped. Run apply again to resume at statement
  7." The driver cleans up what it can at once: it drops the invalid index of a failed build and
  finalizes a pending detach; otherwise the next run does.
- **Resumption.** Fix the cause (a long transaction, duplicate rows for a unique index) and run
  `apply` (or `down`) again: it resumes at the failed statement. A statement that already took
  effect (the index exists, the partition is detached) is recorded without running. `VACUUM`,
  `ANALYZE`, `CLUSTER` and `REINDEX` show no sign that they completed, so they run again. A
  partly applied migration cannot be abandoned or rolled back: `down` refuses it until `apply`
  completes it, and `apply` refuses a partly applied `down` until `down` completes it. Restoring
  a backup is the other way out.
- **Changes by hand** between the failure and the resumption are refused, apart from what the
  statements themselves change. Do not create the index of an interrupted statement by hand: a
  valid index of the same name on the same table is taken as its result, and a different
  definition is reported only when `apply` verifies your schema files after its last migration.
- **An interrupted `REINDEX … CONCURRENTLY`** leaves invalid indexes named `…_ccnew` or
  `…_ccold`. The driver drops those on the tables the statement reaches, then runs it again. An
  index of a TOAST table is dropped only by a superuser or a role with `USAGE` on schema
  `pg_toast`; otherwise the message names it, the migration still completes, and you can have a
  superuser drop it. Leftovers in schemas UncutSQL does not manage (a `REINDEX DATABASE` reaches
  them) are yours to drop.
- **Pending detach.** An interrupted `DETACH PARTITION … CONCURRENTLY` leaves the partition
  "pending detach": PostgreSQL no longer reads it through its parent. `apply` completes the one
  its own migration left. One left by hand makes `apply` and `down` fail, naming the partition,
  and `extract` leaves it out: run the `ALTER TABLE … DETACH PARTITION … FINALIZE` of the
  message.
- **Replays.** `adopt` and `compact` run these statements' effects in a transaction, and do not
  report a missing name in one that changes nothing in the schema.

## What a migration may run

A migration is one transaction, run by the driver between your `BEGIN` and `COMMIT`. Besides
schema and data statements, it may run:

- `SAVEPOINT`, `RELEASE`, `ROLLBACK TO` and `SET CONSTRAINTS`;
- `SET LOCAL`, `set_config(…, true)` and `SHOW`: the setting ends with the migration;
- `PREPARE`, `EXECUTE` and `DEALLOCATE`, and cursors without `WITH HOLD` (`DECLARE`, `FETCH`,
  `MOVE`, `CLOSE`, `WHERE CURRENT OF`): they end with the migration;
- `LOCK`, `NOTIFY` (sent only when the migration commits) and `EXPLAIN` of an allowed statement
  (with `ANALYZE`, the statement runs);
- `ANALYZE`, `CLUSTER table [USING index]`, and `REINDEX INDEX` or `TABLE` without
  `CONCURRENTLY`. PostgreSQL refuses `CLUSTER` and `REINDEX` of a partitioned table or index in a
  migration;
- `DROP SUBSCRIPTION` of a subscription without a slot.

Before any statement runs, the driver refuses these, naming the statement (`statement 3 is not
allowed in a migration: …`), as it does a statement the PostgreSQL dialect cannot read:

| Refused                                                                                                                                                                | Why, and what to write instead                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `BEGIN`, `START TRANSACTION`, `COMMIT`, `END`, `ROLLBACK`, `ABORT`                                                                                                     | The driver owns the transaction. Remove them, or use `ROLLBACK TO SAVEPOINT`.                                                       |
| `SET TRANSACTION`, `SET SESSION CHARACTERISTICS`, `[default_]transaction_isolation`, `[default_]transaction_read_only` and `[default_]transaction_deferrable` settings | The migration runs `READ COMMITTED`, read-write. Remove them.                                                                       |
| `PREPARE TRANSACTION`, `COMMIT PREPARED`, `ROLLBACK PREPARED`                                                                                                          | Two-phase commit hands the outcome to another session. Remove them.                                                                 |
| `SET`, `SET SESSION`, `RESET`, `RESET ALL`, `set_config(…, false)`                                                                                                     | A session setting would outlive the migration. Write `SET LOCAL`, or `SET LOCAL name TO DEFAULT`.                                   |
| `SET LOCAL NAMES`, `client_encoding`                                                                                                                                   | The driver sends and reads UTF-8.                                                                                                   |
| `SET ROLE`, `RESET ROLE`, `SET SESSION AUTHORIZATION`, `RESET SESSION AUTHORIZATION`, with or without `LOCAL`                                                          | A migration runs as one role.                                                                                                       |
| `DECLARE … WITH HOLD`                                                                                                                                                  | The cursor would outlive the migration. Remove `WITH HOLD`.                                                                         |
| `LISTEN`, `UNLISTEN`, `LOAD`, `DISCARD`                                                                                                                                | They change the driver's session. Remove them.                                                                                      |
| `COPY`                                                                                                                                                                 | The data or file is not part of the migration. Write `INSERT … VALUES` or `INSERT … SELECT`; for `pg_dump` output, use `--inserts`. |
| `CREATE SUBSCRIPTION` that creates a slot; `REFRESH PUBLICATION`; publication lists that refresh; `SET (failover)`, `SET (two_phase = false)`                          | They use a slot on the publisher, which the driver cannot inspect or resume. Write `connect = false` or `refresh = false`.          |
| `CREATE DATABASE`, `DROP DATABASE`, `ALTER DATABASE … SET TABLESPACE`, `CREATE TABLESPACE`, `DROP TABLESPACE`, `ALTER SYSTEM`                                          | They change the server around your database, which the driver does not inspect. Run them outside UncutSQL.                          |
| `CHECKPOINT`                                                                                                                                                           | It acts on the whole server. Remove it.                                                                                             |
| `VACUUM`, `CLUSTER` without a table, `REINDEX SCHEMA`, `DATABASE` or `SYSTEM`                                                                                          | PostgreSQL cannot run them in a transaction block. Write them after `COMMIT`.                                                       |
| `REINDEX … CONCURRENTLY`                                                                                                                                               | PostgreSQL cannot run it in a transaction block. Write it after `COMMIT` (not `REINDEX SYSTEM`, which PostgreSQL refuses).          |
| `DETACH PARTITION … CONCURRENTLY`                                                                                                                                      | PostgreSQL cannot run it in a transaction block. Write it after `COMMIT`.                                                           |
| `DETACH PARTITION … FINALIZE`                                                                                                                                          | `apply` completes an interrupted `DETACH PARTITION … CONCURRENTLY` itself.                                                          |
| `DO`, `CALL`                                                                                                                                                           | What they run cannot be read. Write the statements directly.                                                                        |
| `IMPORT FOREIGN SCHEMA`, `DECLARE EXTERNAL`, large-object statements                                                                                                   | Write `CREATE FOREIGN TABLE`; keep `DECLARE EXTERNAL` in schema files; large objects are not managed.                               |

`CREATE INDEX CONCURRENTLY` and `DROP INDEX CONCURRENTLY` are refused between `BEGIN` and
`COMMIT`, and run after `COMMIT` (see [Statements after `COMMIT`](#statements-after-commit)).

Limits:

- A deferred constraint trigger that runs at `COMMIT` sees the driver's settings, not the
  migration's `SET LOCAL`.
- In `adopt` and `compact`, which replay migrations in one transaction, `SET CONSTRAINTS` lasts
  into the following migrations.
- The clustering index of a table is not read back, so a change made by hand is not reported as drift.

## Extract an existing database

```sh
PGPASSWORD=… npx uncutsql extract "postgresql://app@db.example.com/app" schema/
```

`extract` writes schema files from a live database, reading it in one read-only transaction. The
[CLI README](../cli/README.md#start-from-an-existing-database) describes the command and the file
layout. To keep using the source database, generate the first migration from the files, then
[adopt](#adopt-an-existing-database) the database at migration 1.

- **Scope.** The `managedSchemas` of your configuration, or `public` alone. A listed schema that
  the database lacks is an error. The other schemas are named after the success message ("Not
  extracted (not in managedSchemas): auth, storage").
- **Extracted.** Schemas, extensions, enum types, composite, range and shell types, domains,
  collations, `sql` and `plpgsql` functions, sequences, tables (also those that inherit, `INHERITS`,
  and partitioned tables with their partitions, and typed tables, `CREATE TABLE … OF type`) with their
  columns, constraints and indexes, views, materialized views, triggers and comments, as far as the
  [dialect](../postgresql/README.md) supports them.
- **External objects.** Objects of other schemas that yours depend on are written as
  `DECLARE EXTERNAL` statements: referenced tables with the columns and keys used, functions, enum
  types and extensions. `apply` then requires them in the target database. External views,
  sequences, domains and composite types, and external functions with argument defaults, `OUT`,
  `INOUT` or `VARIADIC` arguments or unsupported types, cannot be declared yet.
- **Owners.** An object whose owner is not the connected role is written with `OWNER TO`, and each
  such role (predefined ones apart) with `DECLARE EXTERNAL ROLE`. So run `extract` as the role that
  will run the migrations.
- **Privileges.** Lists that differ from the default are written with `GRANT` and `REVOKE`,
  including those of built-in objects and of members of extensions in the managed schemas. A grant
  whose grantor is not the object's owner cannot be written: it is listed as
  `unsupported privileges granted by <role>`, and `compact` refuses it.
- **Default privileges.** Entries without schema, of every role, and of managed schemas are written
  with `ALTER DEFAULT PRIVILEGES`, and each role they name is declared.
- **Tablespaces.** Tables, indexes and materialized views keep their tablespace, and each one other
  than `pg_default` is declared with `DECLARE EXTERNAL TABLESPACE`.
- **Ignored.** The objects that extensions own, and rows.
- **Reported.** An object that cannot be written is listed as `unsupported` (for example a
  unlogged table, or an expression the dialect does not accept yet), and so is every
  object that depends on it (`dependent`). A table is written whole or not at all. Storage
  parameters, replica identity and clustering are listed, and their object is written
  without them. Table columns' `STORAGE`, `COMPRESSION` and statistics targets are extracted;
  statistics targets of index columns are listed the same way. A materialized view keeps its
  indexes, storage parameters, access method, tablespace, clustering and column properties, which
  `apply` and drift checks compare. Row-level
  security, policies and rules are `unmanaged`: the table is written, but `apply` refuses a database
  that has them. Nothing is written unless you pass `--allow-omissions`.
- **Limits.**
  - Function bodies are copied as they are. What only a body uses is neither declared nor
    reported.
  - Names of `NOT NULL` constraints are not kept. A name that is not the default one, for example
    after a column rename, is listed as `unsupported not-null constraint name`, and the table is
    written with the default name.
  - A check or default comparing a `char(n)` column with a literal is not supported yet.
  - Concurrent indexes are written without `CONCURRENTLY`.
  - Do not change the schema while extracting. PostgreSQL reads definitions from its latest
    catalog, so a concurrent change can make extraction fail ("Extracted schema does not read back
    as the database: …") or appear in some definitions: run `extract` again.

## Adopt an existing database

```sh
PGPASSWORD=… npx uncutsql adopt "postgresql://app@db.example.com/app" 2
```

`adopt <database> <N>` records migrations 1 to N (or from the baseline) as applied to a database
that has no UncutSQL history, without running them on it. It replays them in a separate database,
compares your database with the result and, only when they match, writes the history. `apply` then
continues at N+1, and `down` can roll back N. Any failure leaves your database unchanged.

**Replay database.** By default the driver creates a temporary database on the same server
(`__uncutsql_replay_…`), with your database's encoding and locale, and drops it afterwards. This
needs `CREATEDB` or superuser. Otherwise pass `--replay-database <url>` with an **empty** database
on a PostgreSQL 18 server, where your role has `CONNECT` and `CREATE` on the database and on its
`public` schema. Everything replayed there is rolled back. In both cases the replay server must
provide the extensions your migrations use, and untrusted ones need a superuser. The replay creates
empty stand-ins for the external objects your schema files declare (an external wrapper is an
empty wrapper, a server one on a stand-in wrapper, a publication one with no table).

**Roles, tablespaces and databases in the replay.** An external role that the replay server lacks is
created in the replay and rolled back with it, so your role there needs `CREATEROLE` or superuser; a
role that exists is used as it is. Without superuser, PostgreSQL also requires your migrations to
grant a new owner `CREATE` on the schema before `OWNER TO`. An external tablespace or database
must exist on the replay server, which refuses the run by name otherwise. A supplied database that
holds default privileges, or privileges or an owner of `public` other than the default ones, is not
empty. If your migrations create a role that the target's server already has, the replay on that
server fails at `CREATE ROLE`: pass `--replay-database` with a database on another server.

**Compared.** The managed schemas (`public` and those the migrations create) must match migration N
exactly, including definitions such as defaults, view queries and index expressions, comments and
extension versions. When N is the last migration, they must also match your schema files. The
database-wide objects (publications, subscriptions, foreign data wrappers, servers, user mappings,
languages, access methods, casts and transforms) that migrations 1 to N create must match too, and
reading a subscription among them needs a superuser. Those that no migration creates are ignored.
Declared external objects are checked as `apply` checks them, and the members of managed tables in an
external publication must match migration N. Differences are listed object by object:

```
Database differs from migration 2:
  missing index public.orders_ref_idx
  changed column public.orders.status: default 'new'::text instead of 'open'::text
```

Owners, privileges and default privileges are compared too: the connected role stands for the one
that runs the migrations. A `GRANT` missing from your files is a difference.

**Ignored.** Other schemas, objects that extensions own, rows and physical settings such as
`fillfactor`, statistics targets or clustering.

**Refused.** A database that already has UncutSQL history or an unfinished migration. Unsupported
objects, invalid indexes, row-level security, policies and rules in the managed schemas are all
listed in one message: drop them or move them out, then run `adopt` again.

**Extension versions** must match even when your schema files do not pin them. For "changed
extension citext: version 1.4 instead of 1.8", run `ALTER EXTENSION citext UPDATE` on your
database, or use a replay database that installs your version.

**Limits.**

- An external object that only an older migration uses must still be declared.
- Data statements you added to migrations run against empty tables during the replay.
- A replay database on another PostgreSQL 18 minor version may report differences that are not
  schema changes.
- Do not change the schema with other tools while adopting: such changes are not detected reliably.

## Compact old migrations

```sh
npx uncutsql compact 2 --yes --replay-database "postgresql://app@db.example.com/scratch"
```

`compact <N>` replaces migrations 1 to N (or from an earlier baseline) with one baseline migration.
Databases at or past N continue unchanged; new databases start from the baseline. Rollback stops
there: N itself cannot be rolled back.

**Replay database.** `--replay-database <url>` is required: an **empty** database on a PostgreSQL 18
server, where your role has `CONNECT` and `CREATE` on the database and on its `public` schema.
Everything replayed there is rolled back. It must provide the extensions your migrations use, and
untrusted ones need a superuser. External objects your schema files declare are replaced by empty
stand-ins, and roles, tablespaces and databases are handled as in
[`adopt`](#adopt-an-existing-database).

**The baseline** creates the schema as migration N left it, with the rows your migrations left in
its tables. It keeps each sequence's next value, pins extension versions only where your migrations
did, and builds every index without `CONCURRENTLY`, inside its transaction.
It does not keep a table's clustering index (`CLUSTER … USING`, `ALTER TABLE … CLUSTER ON`) and
does not report it: if new databases need one, set it again with `ALTER TABLE … CLUSTER ON` in a
later migration.

**Rows** are written as `INSERT` statements, loaded before foreign keys and triggers exist, so your
triggers do not fire on them. While compacting, `DateStyle = 'ISO, MDY'`,
`IntervalStyle = 'postgres'` and `extra_float_digits = 1` replace the replay database's and role's
settings.

**What fails it.** Nothing is written when:

- a migration fails to replay;
- a migration creates, alters or drops a role, database or tablespace (a membership `GRANT`, a
  privilege on a database or `COMMENT ON ROLE` included) or runs `ALTER SYSTEM`: a baseline holds
  the schema only. The message names each change and its migration, and no database is opened;
- the resulting schema holds objects a baseline cannot write (they are listed);
- the migrations left a sequence exhausted, or a `CYCLE` sequence at its bound (about to wrap
  around);
- the baseline, replayed in turn, differs from the migrations in schema, table rows, sequence
  positions or materialized view population. For example, a materialized view that calls a function
  inserting a row adds that row again to the rows the baseline already holds.

## Use as a library

The package exports `executor`, the object the CLI loads, along with `applyMigrations`,
`rollbackMigration`, `extract` and `PostgresExecutionError`. See [DEVELOPMENT.md](DEVELOPMENT.md).
