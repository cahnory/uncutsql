# @uncutsql/postgresql-driver

## 0.14.1

### Patch Changes

- Updated dependencies [6bc2cde]
- Updated dependencies [6bc2cde]
  - @uncutsql/core@0.22.0
  - @uncutsql/postgresql@0.17.1

## 0.14.0

### Minor Changes

- 70e063e: **Breaking:** A migration may run savepoints, `SET CONSTRAINTS`, `SET LOCAL`, `SHOW`, prepared statements, cursors, `LOCK`, `NOTIFY`, `EXPLAIN`, `ANALYZE`, `CLUSTER` and `REINDEX` of a table or an index, and, after `COMMIT`, `VACUUM`, `ANALYZE`, `CLUSTER`, `REINDEX` and `DETACH PARTITION … CONCURRENTLY`. `DROP SUBSCRIPTION` of a subscription without a slot now runs: `ALTER SUBSCRIPTION s DISABLE`, `ALTER SUBSCRIPTION s SET (slot_name = NONE)`, then `DROP SUBSCRIPTION s`. See "What a migration may run" and "Statements after `COMMIT`" in the README. A schema file may declare a table's `CLUSTER ON`, and `apply` does not compare it with the database.

  Breaking: the driver decides what a migration may run from the parsed statement, and refuses before running anything a statement the dialect cannot read and these: `BEGIN`, `COMMIT` and `ROLLBACK` inside the body (use `ROLLBACK TO SAVEPOINT`); transaction modes and the settings `[default_]transaction_isolation`, `[default_]transaction_read_only` and `[default_]transaction_deferrable` (remove them); two-phase commit (remove it); session-level `SET`, `RESET` and `set_config(…, false)` (write `SET LOCAL`); `client_encoding` and `SET NAMES` (the driver uses UTF-8); role switches (a migration runs as one role); `DECLARE … WITH HOLD` (remove `WITH HOLD`); `LISTEN`, `UNLISTEN`, `LOAD`, `DISCARD` and `CHECKPOINT` (remove them); `COPY` (write `INSERT … VALUES` or `INSERT … SELECT`, and use `pg_dump --inserts`); `DO` and `CALL` (write the statements directly). `VACUUM`, `CLUSTER` without a table, `REINDEX SCHEMA | DATABASE | SYSTEM`, `REINDEX … CONCURRENTLY` and `DETACH PARTITION … CONCURRENTLY` must be written after `COMMIT` (`REINDEX SYSTEM CONCURRENTLY` is refused everywhere). `DETACH PARTITION … FINALIZE` is refused: `apply` completes an interrupted detach itself.

  Breaking: every connection sends the startup options `search_path=public`, `standard_conforming_strings=on`, `client_encoding=UTF8`, `row_security=on`, an empty `default_tablespace` and `default_table_access_method=heap`, which override database and role defaults and your own `options`. If you relied on such a default, name the schema or tablespace in the migration. `apply`, `down`, `adopt` and `compact` refuse to run when `session_replication_role` is not `origin`: remove that default from the role, the database, the server configuration or your URL.

  Breaking: each migration starts after `DEALLOCATE ALL`, and the driver runs `CLOSE ALL` and `RESET ALL` after its body, so prepared statements, cursors and settings no longer carry over between migrations.

  Breaking: the new statements after `COMMIT` run one at a time, outside a transaction. After a failure, `apply` or `down` resumes at the failed statement: it drops the invalid indexes an interrupted `REINDEX … CONCURRENTLY` leaves and finalizes an interrupted detach; `VACUUM`, `ANALYZE`, `CLUSTER` and `REINDEX` run again. A partly applied migration is recorded in `public.__uncutsql_progress` (the migration, its checksum and direction, the statements done, the schema at `COMMIT` and the last error); leave that table in place. Older drivers refuse these scripts. A partition left pending detach by hand is refused: run the `ALTER TABLE … DETACH PARTITION … FINALIZE` that the message gives.

### Patch Changes

- Updated dependencies [70e063e]
  - @uncutsql/postgresql@0.17.0

## 0.13.0

### Minor Changes

- 2dc007d: **Breaking:** The driver reads and applies the roles, owners and privileges of `@uncutsql/postgresql`. The migration allowlist accepts role and membership statements, `GRANT`, `REVOKE`, `ALTER DEFAULT PRIVILEGES`, `ALTER DATABASE` except `SET TABLESPACE`, `ALTER TABLESPACE`, `REASSIGN OWNED`, `DROP OWNED`, and `COMMENT ON` and `SECURITY LABEL ON` roles, databases and tablespaces. `apply` checks that each declared external role, database and tablespace exists. `inspect` and `extract` read owners, privileges, default privileges and the tablespaces of tables and indexes; `extract` writes them, with `DECLARE EXTERNAL ROLE` and `DECLARE EXTERNAL TABLESPACE`, and `adopt` compares them. Replay, in `adopt` and `compact`, creates a stand-in for each external role that the replay server lacks. Error messages show passwords, `CONNECTION` strings and `primary_conninfo` as `'***'`.

  Breaking: older drivers refuse the scripts that use the new allowlist entries.

  Breaking: `CREATE DATABASE`, `DROP DATABASE`, `ALTER DATABASE … SET TABLESPACE`, `CREATE TABLESPACE` and `DROP TABLESPACE` are refused in a migration before anything runs, because PostgreSQL does not run them in a transaction block; so is `ALTER SYSTEM`, which also changes the server for every database. `SET ROLE`, `RESET ROLE`, `SET SESSION AUTHORIZATION` and `RESET SESSION AUTHORIZATION` are refused, because a migration runs as one role.

  Breaking: owners, privileges, default privileges and tablespaces are compared and fingerprinted, so a database with such state that the schema files do not declare now shows drift. On a database without UncutSQL history, run `extract` and then `adopt`. On a database with history, declare the owners, privileges, default privileges and tablespaces in the schema files and run `generate`; then bring the live database back to the recorded state by hand (`REVOKE` the added grants and grant back what was revoked, `ALTER … OWNER TO` the role that runs the migrations, undo the `ALTER DEFAULT PRIVILEGES` entries, move relations back to `pg_default`); then run `apply`, whose new migration writes them again. The grants are missing between the manual step and `apply`, so run them one after the other. State you do not want to keep only needs the manual step. Moving a table or an index to another tablespace copies it and locks it each time, so plan both moves for a maintenance window. The catalog fingerprint has new keys (`owners`, `privileges`, `defaultPrivileges`, and `tablespace` on `relations` and `indexes`), and history rows written before differ where they apply. `HeldObjects` gains `builtins` and `defaultPrivileges`.

  Breaking: `extract` writes `OWNER TO`, `GRANT`, `REVOKE`, `ALTER DEFAULT PRIVILEGES`, `TABLESPACE` and the external declarations, and omits privileges granted by a role other than the object's owner. `adopt` fails where owners or privileges differ from the replayed migrations.

  Breaking: `compact` refuses a range of migrations that changes a role, a database, a tablespace or a server setting. `adopt` and `compact` refuse an external tablespace or database that the replay server lacks, and a supplied replay database that holds privileges, default privileges or an owner of `public`.

### Patch Changes

- Updated dependencies [2dc007d]
- Updated dependencies [2dc007d]
  - @uncutsql/core@0.21.0
  - @uncutsql/postgresql@0.16.0

## 0.12.0

### Minor Changes

- cee34b4: **Breaking:** The driver reads and applies the catalog objects of `@uncutsql/postgresql`: operators, operator families and classes, casts, conversions, languages, transforms, access methods, text search objects, foreign data wrappers, servers, user mappings, foreign tables, publications, subscriptions and security labels, with their comments. `inspect` and `extract` read the new kinds, a table's non-heap access method and foreign tables. The migration allowlist accepts every form the dialect parses, including `SECURITY LABEL ON PROCEDURAL LANGUAGE` and the `COMMENT ON` kinds `generate` writes, in the migration transaction. It refuses the subscription forms PostgreSQL does not run in a transaction block, before running them: `CREATE SUBSCRIPTION` that creates a slot, `ALTER SUBSCRIPTION … REFRESH PUBLICATION`, `SET`, `ADD` and `DROP PUBLICATION` without `refresh = false`, `SET (failover)` and `SET (two_phase = false)`, and every `DROP SUBSCRIPTION`. `IMPORT FOREIGN SCHEMA` is refused by replay, and so are comments and security labels on shared objects (databases, roles, tablespaces, large objects).

  Breaking: older drivers refuse the scripts that use the new allowlist entries.

  Breaking: `CREATE SUBSCRIPTION` that creates a slot, `ALTER SUBSCRIPTION … REFRESH PUBLICATION`, `SET | ADD | DROP PUBLICATION` without `refresh = false`, `SET (failover)`, `SET (two_phase = false)` and every `DROP SUBSCRIPTION` are refused in a migration, naming the statement.

  Breaking: `inspectDatabase` and `catalogFingerprint` take a `Scope` (`{ namespaces, objects }`) instead of the managed schema names: `namespaces` is the former array, and `objects` is `"every"` (every database-wide object that is not built in or owned by an extension, as `extract` reads them) or a `HeldObjects` listing the database-wide objects to read. `Scope` and `HeldObjects` are exported.

  Breaking: the catalog fingerprint has new keys for these kinds (including `accessMethods` and `method` on `relations`). History rows written before them differ from the new fingerprint where the keys apply.

  Publications, subscriptions, foreign data wrappers, servers, user mappings, languages, access methods, casts and transforms are database-wide. Only the ones the migrations create are compared, fingerprinted and reported as drift; the others, such as a platform's `supabase_realtime` publication, are ignored in `apply`, `rollback` and `adopt`. A migration that creates one that already exists fails at that statement. Reading a subscription's connection string needs a superuser only when the migrations create a subscription. `apply` checks that each declared external publication, foreign data wrapper and server exists, and `adopt` creates empty stand-ins for them. The tables of managed schemas that are members of an external publication are compared, fingerprinted and reported as drift when one is added or removed by hand; the external publication's options, owner and other members are never compared or written.

### Patch Changes

- Updated dependencies [cee34b4]
- Updated dependencies [cee34b4]
  - @uncutsql/core@0.20.0
  - @uncutsql/postgresql@0.15.0

## 0.11.0

### Minor Changes

- 5311ad9: **Breaking:** The driver reads and applies the schema objects of `@uncutsql/postgresql`: materialized views with their indexes, options and access method, routines (procedures, window functions, SQL-standard bodies, support functions) and extended statistics, with their comments. `inspect` no longer refuses an index on a materialized view or extended statistics. The migration allowlist accepts `ALTER MATERIALIZED VIEW`, `REFRESH MATERIALIZED VIEW [CONCURRENTLY]`, `CREATE STATISTICS`, `ALTER STATISTICS`, `DROP STATISTICS`, `CREATE [OR REPLACE] PROCEDURE`, `ALTER FUNCTION | PROCEDURE | ROUTINE`, `DROP PROCEDURE | ROUTINE`, aggregates, event triggers, rules, policies, `CREATE OR REPLACE [CONSTRAINT] TRIGGER` and temporary sequences, in the migration transaction. `CALL`, `DO` and `EXECUTE` stay refused.

  Breaking: older drivers refuse the scripts that use the new allowlist entries.

  Breaking: the catalog fingerprint has new keys: the `views` entry (access method, tablespace, clustered index, role, extensions, column properties and TOAST options), the `functions` entry (object file, SQL body, support function and role) and a `statistics` entry, with a `statistics` row in `comments`. History rows written before them lack these keys and differ from the new fingerprint where the keys apply. `canonicalDatabaseSchema` keeps `statistics`.

### Patch Changes

- Updated dependencies [5311ad9]
- Updated dependencies [5311ad9]
  - @uncutsql/core@0.19.0
  - @uncutsql/postgresql@0.14.0

## 0.10.1

### Patch Changes

- 44e90a9: `extract` writes one part per table, and its self-check reads the parts back in their load order.
- Updated dependencies [44e90a9]
- Updated dependencies [44e90a9]
  - @uncutsql/core@0.18.0
  - @uncutsql/postgresql@0.13.0

## 0.10.0

### Minor Changes

- 0ca29e5: **Breaking:** `inspect` reads collations, domains, composite, range and shell types and typed tables from a live database as replay models them, and migration scripts accept `CREATE` and `ALTER` of types, domains and collations before `COMMIT`; `PREPARE` stays refused.

  - Breaking: `ExtractDefinitions` gains `domainChecks`, `domainDefaults` and `collations`, and the canonical model gains `collations` and `domains`.
  - Breaking: `inspectDatabase` no longer refuses these types, domains and collations; base types stay refused.

### Patch Changes

- Updated dependencies [0ca29e5]
- Updated dependencies [0ca29e5]
  - @uncutsql/core@0.17.0
  - @uncutsql/postgresql@0.12.0

## 0.9.1

### Patch Changes

- Updated dependencies [7cf7fc3]
- Updated dependencies [7cf7fc3]
  - @uncutsql/core@0.16.0
  - @uncutsql/postgresql@0.11.0

## 0.9.0

### Minor Changes

- e8405a8: Reading a live database no longer refuses `NOT VALID` and `NOT ENFORCED` check and foreign key constraints: they are read as `notValid` and `notEnforced`, so `drift` and `extract` accept them.

  A `NOT NULL` constraint that is `NOT VALID` or `NO INHERIT` is read as `notValid` and `noInherit` too, so `apply` and `adopt` verify after a migration that writes them, `drift` reports no false difference, and `extract` no longer writes a valid, inheritable `NOT NULL` for them.

- 748eec6: **Breaking:** Partitioned tables, partitions, partitioned indexes and their clones are read from a live database instead of refused, and migration scripts accept every table and index form the PostgreSQL dialect parses before `COMMIT`: `ALTER TABLE` and `ALTER INDEX` forms, temporary and unlogged `CREATE TABLE`.

  - Breaking: `inspectDatabase` no longer refuses `partition`, `partitioned table`, `partitioned index` and `trigger on partition`; key and foreign key constraints of an inspected model can carry `inherited`.
  - Breaking: `ExtractDefinitions` gains `partitionKeys`; `extract` places a partition in its parent's part and omits the children of an omitted table; `canonicalDatabaseSchema` reduces the terms of `postgresql:partitionBy` as it does index terms.
  - Breaking: a migration with `DETACH PARTITION … CONCURRENTLY` or `… FINALIZE` is refused by the script check, as is a concurrent index form in the body.
  - `extract` no longer lists the storage and statistics targets of table columns as unsupported; it writes them. Index and materialized-view column settings are still listed.

### Patch Changes

- Updated dependencies [216b3bb]
- Updated dependencies [748eec6]
- Updated dependencies [ae6483c]
  - @uncutsql/postgresql@0.10.0
  - @uncutsql/core@0.15.0

## 0.8.0

### Minor Changes

- 6f2f582: Migration scripts accept, before `COMMIT`, every query and data statement form the PostgreSQL dialect parses: queries, `SELECT … INTO`, data-modifying `WITH`, `RETURNING`, `MERGE` and every `TRUNCATE` form.

### Patch Changes

- Updated dependencies [d2315ca]
- Updated dependencies [2eba7e4]
- Updated dependencies [2eba7e4]
  - @uncutsql/core@0.14.0
  - @uncutsql/postgresql@0.9.0

## 0.7.3

### Patch Changes

- Updated dependencies [c526f6d]
- Updated dependencies [45a120c]
- Updated dependencies [1a94b2a]
- Updated dependencies [05922b4]
  - @uncutsql/postgresql@0.8.1
  - @uncutsql/core@0.13.0

## 0.7.2

### Patch Changes

- 080dd04: `InspectOptions`, the options type of `inspectDatabase`, is exported, so a consumer's declaration emit can name it.
- Updated dependencies [ed0de47]
- Updated dependencies [080dd04]
- Updated dependencies [f62cf7a]
  - @uncutsql/core@0.12.0
  - @uncutsql/postgresql@0.8.0

## 0.7.1

### Patch Changes

- Updated dependencies [738509c]
- Updated dependencies [738509c]
  - @uncutsql/core@0.11.0
  - @uncutsql/postgresql@0.7.1

## 0.7.0

### Minor Changes

- 57a876c: - `apply` and `down` run `INSERT`, `UPDATE`, `DELETE` and `TRUNCATE` inside the migration's transaction.
  - `compact` writes the rows the migrations leave into the baseline, and restarts each sequence at its next value. It fails on an exhausted sequence, or a `CYCLE` sequence at its bound, instead of on any sequence advanced with `nextval`.
- 79b60fa: A PostgreSQL migration that answers `migrate` is laid out as expand, fill and contract, and so is its down:

  - A removed table or column, a retyped column and a removed enum label answered `migrate` are split into expand, fill and contract. A removed label rebuilds its enum type; PostgreSQL still refuses a removed label answered otherwise.
  - The old object is renamed to `__uncutsql_old_<name>` when the new schema reuses its name. `generate` refuses a temporary name that already exists, or one longer than 63 bytes.
  - A retyped column keeps its declared position. When it is not the last column, up and down re-create the table's tail, which rewrites the table under an exclusive lock held until the migration commits. A table that reaches 1400 column numbers gets a `ColumnNumberLimit` warning.
  - The driver accepts the temporary `__uncutsql_old_` names.

- 1a9432b: - Migrations accept `ALTER SEQUENCE … RENAME TO` on an identity column's sequence, which the migration must drop (with the column or the identity) before it ends.
  - Migrations accept `SELECT setval('sequence', last_value, is_called) FROM sequence`, which copies a sequence position. It is the only accepted top-level `SELECT`, and `apply` and `down` run it inside the transaction.

### Patch Changes

- Updated dependencies [127884b]
- Updated dependencies [9d01889]
- Updated dependencies [57a876c]
- Updated dependencies [3580fee]
- Updated dependencies [bdf04a0]
- Updated dependencies [7d67169]
- Updated dependencies [7e609d0]
- Updated dependencies [e055891]
- Updated dependencies [98692a5]
- Updated dependencies [9d01889]
- Updated dependencies [384f34a]
- Updated dependencies [57a876c]
- Updated dependencies [79b60fa]
- Updated dependencies [1a9432b]
- Updated dependencies [11f14fe]
- Updated dependencies [73b3e4a]
  - @uncutsql/core@0.10.0
  - @uncutsql/postgresql@0.7.0

## 0.6.1

### Patch Changes

- Updated dependencies [d98b448]
- Updated dependencies [d98b448]
- Updated dependencies [b1de51e]
- Updated dependencies [b1de51e]
  - @uncutsql/core@0.9.0
  - @uncutsql/postgresql@0.6.0

## 0.6.0

### Minor Changes

- e6cb9c6: **Breaking:** Migrations are now two files: `NNNNNN.up.sql` holds the up SQL and `NNNNNN.down.sql` holds the down SQL, without the `-- | ` prefixes. A compacted baseline is a pair too: `baseline-NNNNNN.up.sql` and `baseline-NNNNNN.down.sql`. A migration with only one of its files, or a file with no migration, is an error. The down file of a migration that cannot be rolled back holds `-- uncutsql-down unavailable: <reason>`.

  Each migration has one checksum over both of its files, so editing a down file is detected like editing an up file. The lock file is `formatVersion` 3, and the migration chain header and the database history store the pair checksum. Single-file migrations are no longer read.

  `@uncutsql/core`: `MigrationSource.down` is required: `{ sql }` for executable down SQL, or `{ reason, text }`, where `text` is the complete unavailable down file. `migrationRun` no longer takes a digest function. It exports the pair checksum, `hashMigrationPair(up, down)`.

  Drivers: `compact` returns the baseline up SQL only, and the CLI writes the baseline down file.

  `@uncutsql/cli`: `check` skips standalone `.down.sql` files. `hashMigration` is removed; use `hashMigrationPair(up, down)`, re-exported from `@uncutsql/core`.

### Patch Changes

- Updated dependencies [e6cb9c6]
  - @uncutsql/core@0.8.0
  - @uncutsql/postgresql@0.5.2

## 0.5.1

### Patch Changes

- Updated dependencies [589548c]
  - @uncutsql/core@0.7.0
  - @uncutsql/postgresql@0.5.1

## 0.5.0

### Minor Changes

- a2a0d82: Run on Node.js 22.19 or later instead of 24.11. The SQLite, Cloudflare D1 and libSQL drivers still need Node.js 24.11 or later: the SQLite and D1 drivers check migration scripts with `node:sqlite` features that Node.js 22 does not have, and the libSQL driver builds on the SQLite one.

### Patch Changes

- Updated dependencies [a2a0d82]
  - @uncutsql/core@0.6.0
  - @uncutsql/postgresql@0.5.0

## 0.4.0

### Minor Changes

- c3d5e46: **Breaking:** `apply` and rollback check external objects before running anything, and report which migrations need each incompatible part. A rollback now fails when an external of its `down.externals` is incompatible.
- db1f61a: `apply` and `down` now wait for the migration lock until the run holding it releases it, instead of failing after 5 s with "retry when it has finished". The first time they wait, they say on stderr which database they are waiting for, or call `ExecutionOptions.onLockWait` when it is given. The target's `lock_timeout` no longer bounds this wait, but still bounds table-lock waits. `adopt` is unchanged.

### Patch Changes

- Updated dependencies [d933ebf]
- Updated dependencies [6d49b58]
- Updated dependencies [c6ee8c6]
- Updated dependencies [24f2a7e]
- Updated dependencies [043ff3e]
- Updated dependencies [c6ee8c6]
- Updated dependencies [74a41cc]
  - @uncutsql/core@0.5.0
  - @uncutsql/postgresql@0.4.0

## 0.3.0

### Minor Changes

- 0d630aa: Add `adopt` for PostgreSQL: it replays migrations 1 to N in a temporary database (needs `CREATEDB`) or in `--replay-database`, compares the target with the result and writes its history.

  **Breaking message changes:** `apply`'s refusal of a nonempty database without migration history now points to `adopt`, and `uncutsql extract` prints its adopt instructions for PostgreSQL.

- 59160d5: **Breaking:** Comments on the objects of managed schemas are introspected and checked for drift. A comment added, changed or removed outside UncutSQL is reported, including one set before this release: declare it with `COMMENT ON` or remove it. A live database is refused for a comment on a `NOT NULL` constraint, a constraint trigger's constraint, the index of a primary key or unique constraint, or an identity column's sequence. Migration scripts may contain `COMMENT ON`.
- a2cdf2a: Add `compact` for PostgreSQL: it replays migrations 1 to N in `--replay-database`, writes one baseline migration of the result and returns it only if replaying the baseline gives the same schema and data.

  **Breaking change:** `uncutsql compact` with PostgreSQL no longer fails with "Driver does not support compaction"; it requires `--replay-database` and writes a baseline.

- 4e76c7a: **Breaking:** Invalid indexes in managed schemas, left by a failed or interrupted concurrent build or drop, are refused by name.

  Runs are serialized by a session-level advisory lock held for the whole run: a second run fails after `lock_timeout` (five seconds without one).

  Migrations with statements after `COMMIT` (indexes declared `CONCURRENTLY`) are applied and rolled back: each statement after the transaction runs on its own, a failure leaves the migration partly applied with its progress in the new `public.__uncutsql_progress` table, and the next `apply` (or `down`) cleans up the invalid index and resumes. Older drivers refuse a database that has this table.

- e7dd32d: **Breaking:** Enums are introspected: columns, function arguments and function results that use an enum are read instead of refused. The catalog fingerprint has a new `enums` entry (the labels of each managed enum), so a label added by hand shows as drift. History rows written before this release report no enum drift. A first migration on a `public` schema that holds only an enum is refused as a nonempty database. External enums are checked at apply: the schema, name and exact labels must match the declaration.

  Upgrade `@uncutsql/postgresql-driver` before the `@uncutsql/postgresql` migrations that create or change enums, since older drivers refuse them.

- 2b1a582: **Breaking:** Extensions are introspected: extensions, and the types, methods and operator classes they provide, are read from a live database. The catalog fingerprint has a new `extensions` entry, so a changed extension shows as drift. History rows written before this release decode as no extensions. Before a migration runs, `apply` checks that each managed extension is available on the server and that each external extension matches its declaration; a mismatch is now refused, which is breaking. The script keywords `CREATE EXTENSION`, `ALTER EXTENSION` and `DROP EXTENSION` are supported.

  Upgrade `@uncutsql/postgresql-driver` before migrations that use extensions, since older drivers refuse them.

- 7a3492e: Add `extract` for PostgreSQL: `uncutsql extract` writes the managed schemas of an existing database as schema files, with the external objects they use, and lists the objects it cannot write, and the `NOT NULL` constraint names it does not keep. Fix `apply` refusing a correctly declared external column or function type that an extension provides outside `public`.
- a5bf251: **Breaking message change:** when the PostgreSQL catalog differs from the last applied migration, `apply` and `down` now list each missing, unexpected or changed object, with the changed attributes, instead of the names of the differing catalog entries.
- 2b1a582: **Breaking:** Triggers are introspected, and drift is detected through the new `triggers` fingerprint entry. History rows written before this release decode as no triggers. A live database is refused, with the trigger named, when a trigger is disabled, is set to `ENABLE REPLICA` or `ENABLE ALWAYS`, is a constraint trigger with `FROM`, or calls a function owned by an extension.

  Upgrade `@uncutsql/postgresql-driver` before migrations that create or drop triggers, since older drivers refuse them.

### Patch Changes

- 2e03809: Add the introspection that PostgreSQL `extract` will use to list what it cannot represent. `apply` and drift checks are unchanged.
- bae04b0: Add the collection of external declarations that PostgreSQL `extract` will write for objects outside the managed schemas. `apply` and drift checks are unchanged.
- Updated dependencies [5a4c78e]
- Updated dependencies [59160d5]
- Updated dependencies [e7dd32d]
- Updated dependencies [2b1a582]
- Updated dependencies [9191bd6]
- Updated dependencies [520eed0]
- Updated dependencies [2b1a582]
- Updated dependencies [a6c0b55]
- Updated dependencies [59160d5]
- Updated dependencies [974a3ff]
- Updated dependencies [e7dd32d]
- Updated dependencies [2b1a582]
- Updated dependencies [019feb2]
- Updated dependencies [2b1a582]
  - @uncutsql/core@0.4.0
  - @uncutsql/postgresql@0.3.0

## 0.2.0

### Minor Changes

- 1feeaaf: **Breaking:** Support sequences, functions and external objects, and limit drift detection to the schemas UncutSQL manages.

  - Introspection and drift detection read only the managed schemas (`managedSchemas`, by default `public` and the schemas your files create) and ignore objects owned by extensions. Objects in other schemas are no longer reported as drift.
  - Every `apply` checks that the external tables and functions your schema declares exist with compatible columns and signatures, even with nothing pending.
  - Sequences, `serial` owners, `nextval` defaults and functions are introspected and compared for drift.

  Breaking:

  - `apply` fails when a declared external object is missing or incompatible.
  - Catalog objects UncutSQL does not model yet are now refused by name instead of being ignored.
  - `inspectDatabase` and `catalogFingerprint` take the managed schema names.
  - The catalog fingerprint gains `sequences` and `functions` entries. Migrations applied with an earlier version lack them, so the first migration after upgrading reports `Database catalog differs from the last applied migration`.

### Patch Changes

- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
- Updated dependencies [1feeaaf]
- Updated dependencies [6328dbe]
  - @uncutsql/core@0.3.0
  - @uncutsql/postgresql@0.2.0

## 0.1.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/postgresql@0.1.1
  - @uncutsql/core@0.2.1

## 0.1.0

### Minor Changes

- 6b7b447: First release of PostgreSQL 18 support: `@uncutsql/postgresql` reads and formats PostgreSQL schemas, writes migrations, resolves schemas for code generation and provides editor support; `@uncutsql/postgresql-driver` applies and rolls back migrations on a PostgreSQL 18 server.

### Patch Changes

- Updated dependencies [6b7b447]
- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
  - @uncutsql/postgresql@0.1.0
