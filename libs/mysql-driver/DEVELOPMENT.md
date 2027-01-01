# @uncutsql/mysql-driver — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Optional MySQL 8.4 LTS migration driver ([ADR 0010](../../docs/adr/0010-mysql-migrations-and-driver.md)).
This package owns `mysql2` access. It depends on `@uncutsql/mysql`; the dialect never imports this
driver.

## Scope

The entry point exports `executor` (`apply`, `checkpoint`, `rollback`, `dialect: "mysql"`),
`applyMigrations`, `rollbackMigration`, `MysqlExecutionError`, `parseTarget`, `redactTarget`,
`redactMessage`, the session and version checks, `checkNameCase`, `splitScript`, `checkScript`,
`inspectDatabase`, `parseColumnType`, `historyTables`, `catalogFingerprint`,
`fingerprintDifferences`, `mysqlExecutor` and `mysqlProfile`. The executor also has `extract`
([Extract](#extract)), `adopt` ([Adopt](#adopt)) and `compact` ([Compact](#compact)).

## Driver profile

`mysqlExecutor(profile)` (`src/index.ts`) returns an executor under a `MysqlDriverProfile`
(`src/profile.ts`, ADR 0012 Decision 4). `executor`, `applyMigrations` and `rollbackMigration` are
`mysqlExecutor(mysqlProfile)`'s, with unchanged signatures and behavior. The profile is whole, not
merged: a derived profile spreads `mysqlProfile` and replaces fields. Executors share no state.

| Field                | Type                                                                | MySQL's value                                                         |
| -------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `dialect`            | `{ name, canonicalDatabaseSchema(model, defaults) }`                | `mysql` and `@uncutsql/mysql`'s `canonicalDatabaseSchema`             |
| `targetScheme`       | `string`, without `://`                                             | `mysql`                                                               |
| `passwordVariable`   | `string`, an environment variable name                              | `UNCUTSQL_MYSQL_PASSWORD`                                             |
| `checkServerVersion` | `(version) => Effect<void, MysqlExecutionError>`                    | `checkServerVersion`: `8.4.` only                                     |
| `session`            | `MysqlSessionSettings`                                              | ADR 0009's mode, `utf8mb4_0900_ai_ci` (both collations), `31536000`   |
| `systemDatabases`    | `readonly string[]`, lower case                                     | `information_schema`, `mysql`, `performance_schema`, `sys`            |
| `introspection`      | `MysqlIntrospection`: `{ queries, parseColumnType, columnDefault }` | MySQL 8.4's statements, `parseColumnType`, the reader described below |
| `fingerprint`        | `FingerprintQueries`                                                | MySQL 8.4's four statements                                           |
| `extract`            | `ExtractCatalogQueries`, optional                                   | MySQL 8.4's statements (MariaDB: absent, so no `extract`)             |
| `replay`             | `MysqlReplayQueries`, optional                                      | MySQL 8.4's statements (MariaDB: absent, so no `adopt`)               |
| `trivia`             | `MysqlTrivia` (from `@uncutsql/mysql/tokens`)                       | `mysqlTrivia`: `/*!` and `/*+` rejected                               |
| `guard`              | `MysqlGuardRules`: `{ drop, violationErrno }`                       | `dropCheck` and 3819 (`ER_CHECK_CONSTRAINT_VIOLATED`)                 |
| `dataStatements`     | `boolean`                                                           | `true` (MariaDB: `false`)                                             |
| `lock`               | `MysqlLockRules`: `{ timeout, withoutTimeLimit(select) }`           | `-1` and the `SET_VAR(max_execution_time = 0)` hint                   |

- **`dialect`.** `name` is the executor's `dialect` and the value that history rows must hold and
  that the executor writes. `canonicalDatabaseSchema` gives the desired model's canonical form
  under the live defaults (the lowering's).
- **`session`.** `sqlMode`; `namesCollation`, the utf8mb4 collation of `SET NAMES`, read back as
  `collation_connection`; `clientCharset`, mysql2's `charset` option; and
  `defaultLockWaitTimeout`, the server default that the session lowers to 5 s.
- **`introspection`.** `queries(databases)` returns the seven statements of `inspectDatabase`
  (`InspectionQuery`). `databases` is SQL text, a list of string literals. Each statement selects
  the aliases that MySQL's statements select, so a derived profile edits
  `mysqlProfile.introspection.queries(databases)`. Examples: `IF(IGNORED = 'YES', 'NO', 'YES') AS
  visible, 0 AS isExpression` for `STATISTICS`, or `AND t.TABLE_TYPE <> 'TEMPORARY'` for `TABLES`.
  `parseColumnType` maps `COLUMN_TYPE` to the model type; a derived one can strip display widths.
  `columnDefault({ columnDefault, extra, typeName })` returns the `Default` constraint's properties,
  or `undefined` for no default. MySQL's reader: SQL NULL is no default, `CURRENT_TIMESTAMP[(n)]`
  on `datetime`/`timestamp` is `now`, `DEFAULT_GENERATED` is an expression, and anything else is a
  literal. The history and progress tables are validated through the same parser and reader.
- **`fingerprint`.** `(databases) => Partial<Record<FingerprintQuery, string>>`, with the same
  argument; a kind without a statement has no entries.
- **`replay`.** `databaseDefaults()` selects the `charset` and `coll` of the connection's
  database, which the temporary replay database takes. `contents()` selects the `kind` and `name`
  of what the connection's database holds, and `database(name)` one row when the server has that
  database.
- **`trivia`.** The grammar's comment rules. `scriptProtocol(trivia)` (`src/script.ts`) splits
  with its skipper, and a rejected opening fails with the rule's message and the offset.

Internal signatures: `parseTarget` takes the target rules (`{ targetScheme, systemDatabases,
passwordVariable? }`) as an optional third argument; the executor's environment password, which
messages also mask, comes from `profile.passwordVariable` (added in DIA-11-14). `connectionOptions`, `openConnection`, `setUpSession` and
`sessionStatements` take optional `MysqlSessionSettings`, and `verifyServerVersion` an optional
check. `inspectDatabase` takes an optional `MysqlIntrospection`, `catalogFingerprint` optional
`FingerprintQueries`, and `readHistory`, `readProgress` and `createTables` optional `HistoryRules`.
`finishMigration` takes an optional dialect name. Each defaults to MySQL's.
`redactMessageOf(scheme, …)` masks URLs of the profile's scheme. `tests/profile.test.ts` derives
each field neutrally.

- **`guard`** (DIA-11-16). `violationErrno` is the error number by which a failed guard is
  recognized; `drop` selects `DROP CHECK` or `DROP CONSTRAINT` to remove the earlier guards. The
  neutral native test "guard: …" runs MySQL with `dropConstraint` (guards removed) and with another
  errno (the guard failure becomes a stopped statement).

- **`lock`** (ADR 0039). `timeout` is the `GET_LOCK` timeout of the wait for the migration lock;
  a positive one is issued again while the result is `0`. `withoutTimeLimit` rewrites the wait's
  `SELECT` so that the server's statement time limit cannot end it. Breaking: a hand-written
  `MysqlDriverProfile` must provide `lock`.

- **`dataStatements`** (ADR 0065 Decision 4.6). Whether the script protocol admits `INSERT`,
  `UPDATE`, `DELETE` and `TRUNCATE`; `scriptProtocol(trivia, dataStatements)`. Breaking: a
  hand-written `MysqlDriverProfile` must provide it, and `ScriptStatement` gains `write`
  (`ScriptWrite`).

Not in the profile: the messages that name MySQL.

**Changed messages (DIA-11-13).** The script protocol takes its comment refusals from the trivia
record, which uses the server-neutral wording that DIA-11-5 adopted.

| Before                                                           | After                                                                 |
| ---------------------------------------------------------------- | --------------------------------------------------------------------- |
| version comments are not supported: MySQL executes their content | version comments are not supported: the server executes their content |
| optimizer hints are not supported: MySQL applies their content   | optimizer hints are not supported: the server applies their content   |

**Changed messages (DIA-11-14).** Target refusals no longer name the server (ADR 0012 Decision 4);
the reason still names the profile's scheme.

| Before                                   | After                              |
| ---------------------------------------- | ---------------------------------- |
| Invalid MySQL target "mysql://…": reason | Invalid target "mysql://…": reason |

## Execution

`apply` and `rollback` open one connection, set up the session and check the version, then hold
the migration lock, `GET_LOCK('uncutsql:<32 hex>', …)`, for the whole run. The digits start the
SHA-256 of the connection's database name, lower-cased unless `lower_case_table_names = 0`.

### Locking (ADR 0010 "The lock", amended by ADR 0039)

- `GET_LOCK(name, 0)` runs first. On `0` the run reports once, through
  `ExecutionOptions.onLockWait`, or `Console.error` without it: "Waiting for the migration lock of
  database <database>: another uncutsql run, or a statement of an interrupted run, holds it." It
  then waits with the profile's `lock` rules (MySQL: timeout `-1`). A `NULL` result fails with
  "Acquire the migration lock of database <database>: GET_LOCK is NULL".
- The wait is interruptible. Interrupting it destroys the connection: ending it would queue
  `COM_QUIT` behind the pending `GET_LOCK`.
- Table-lock waits are separate and keep `lock_wait_timeout` (Sessions).
- Changed message: "Another uncutsql run, or a statement of an interrupted run, holds the
  migration lock for database d; retry when it has finished" no longer exists.

Probes on MySQL 8.4.13:

| Probe                                                           | Result                                                                                                    |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `GET_LOCK(name, -1)` on a held lock                             | waits until the release, returns `1`                                                                      |
| the same under `max_execution_time = 1000`                      | error 3024 after 1 s, with a positive timeout too                                                         |
| `SELECT /*+ SET_VAR(max_execution_time = 0) */ GET_LOCK(…)`     | waits; the session value is unchanged. The `MAX_EXECUTION_TIME(0)` hint does not lift it                  |
| waiter's socket closed, or `KILL`ed, then the holder releases   | the waiter's session ends (within 1.5 s) and the lock stays free, also on a release right after the close |
| client killed while its `ALTER TABLE` waits for a metadata lock | the statement keeps waiting, and its session keeps the migration lock                                     |

Under the lock, each file:

1. rechecks the history tip, and verifies the live model (`verifySchema(…, "applied")`) and the
   exact catalog fingerprint against the last recorded state;
2. inserts its row in `__uncutsql_progress`;
3. runs each step (`src/steps.ts`): a statement, then an inspection and the progress update in
   its own transaction; or a statement group (below);
4. on the last file, verifies `canonicalDatabaseSchema(desired, defaults)`; a rollback verifies
   the previous recorded state instead;
5. inserts (up) or deletes (down) its `__uncutsql_migrations` row and deletes the progress row in
   one transaction. History rows store the canonical model, the fingerprint and `VERSION()`.

Both tables are created in the connection's database before the first file runs. Without history,
the connection's database must hold no table or view, and no declared database may exist. A
`checkpoint` reads only the history table, without the lock; a missing table is
`{ id: 0, sha256: null }`.

## Statement groups

ADR 0065 Decision 4. Consecutive `INSERT`, `UPDATE` and `DELETE` statements are one group;
`TRUNCATE` commits implicitly and is a step of its own, as DDL is. A group runs as:

1. `INFORMATION_SCHEMA.TABLES.ENGINE` of every written table must be `InnoDB` (a view and a
   missing table are refused);
2. `START TRANSACTION` and the statements (`StatementHook` fires around each);
3. one inspection, then the progress `UPDATE` to the group's last statement, whose `ROW_COUNT()`
   must be 1;
4. `COMMIT`.

A known failure runs `ROLLBACK` and `SHOW WARNINGS`, then records `last_error`. A failed `COMMIT`,
`ROLLBACK` or `SHOW WARNINGS`, or warning 1196, is an unknown outcome: the connection is
destroyed and nothing more runs on it, `RELEASE_LOCK` included.

| Failure                       | Message                                                                                                                                                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| statement                     | "Migration 3 stopped at statement 6 of 9 (excerpt): server message. Statements 5–6 were rolled back with their group; statements 1–4 are committed. Fix the cause, then run apply again to resume at statement 5." |
| before any statement ran      | "Migration 3 stopped before statement 5 of 9: app.t is not an InnoDB table. No statement of its group ran; …"                                                                                                      |
| inspection or progress update | "Migration 3 stopped after statement 7 of 9: cause. Statements 5–7 were rolled back with their group; …"                                                                                                           |
| unknown outcome               | "Migration 3 stopped while committing statements 5–7 of 9: cause. The outcome of statements 5–7 is unknown; statements 1–4 are committed. Run apply again to resume from the recorded progress."                   |

A rollback says "The rollback of migration 3" and "run down again".

## Partial failure and resumption

MySQL commits each DDL statement, so a file can stop part way, in either direction. Its progress
row keeps the direction, `statements_done`, the state after it and `last_error`. A partial up is
not in the history and `checkpoint` still returns the previous file; a partial down keeps its
history row, so `checkpoint` still returns it. A partial migration is completed only in its own
direction: an up by `apply`, a down by `down`, because a down script assumes a complete up. There is
no command to discard a partial migration; restoring the database from a backup is the remedy when
it cannot be completed.

A progress row ends at a step boundary; one inside a group is "Unrecognized migration-progress
row". A group commits with its progress, so only a DDL step can have run without its update. A
`TRUNCATE` whose update was lost leaves the live state equal and runs again.

| Message                                                                                                                                                                                                                                                        | Remedy                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| "Migration 3 stopped at statement 4 of 9 (excerpt): server message. Statements 1–3 are committed, because MySQL commits each DDL statement. Fix the cause, then run apply again to resume at statement 4. Migrations 1, 2 were committed before this failure." | Fix the cause (data, privileges), then run `apply` with the same files.   |
| "Migration 3 is partly applied (statements 1–3 of 9); run apply to complete it before rolling back"                                                                                                                                                            | Run `apply`, then `down`.                                                 |
| "Migration 3 was partly applied from a different file; restore the file with checksum …"                                                                                                                                                                       | Restore that file content, then run `apply`.                              |
| "Migration 3 stopped after statement 4 of 9, and the database differs from the recorded state beyond statement 5: entries. Restore those objects, then run apply again."                                                                                       | Undo the listed changes (made outside the run), then run `apply`.         |
| "Migration 3 is partly applied (…); supply its file to apply to complete it"                                                                                                                                                                                   | Pass the file to `apply`.                                                 |
| "Migration 3 is partly applied (…), but the applied history ends at migration 1; restore the database from a backup"                                                                                                                                           | Restore from a backup.                                                    |
| "The rollback of migration 3 stopped at statement 2 of 5 (excerpt): server message. Statement 1 is committed, … Fix the cause, then run down again to resume at statement 2."                                                                                  | Fix the cause, then run `down` again.                                     |
| "The rollback of migration 3 stopped at statement 2 of 5; run down again to complete it"                                                                                                                                                                       | Run `down` (with file 3) before `apply`.                                  |
| "The rollback of migration 3 stopped after statement 1 of 5, and the database differs …. Restore those objects, then run down again."                                                                                                                          | Undo the listed changes, then run `down`.                                 |
| "type change: \`b\` has values that the conversion refuses or would alter (ALTER TABLE …). Nothing was applied"                                                                                                                                                | Fix the values, or answer the question otherwise.                         |
| "drop_if_empty: \`audit\` contains data. Nothing was applied"                                                                                                                                                                                                  | Empty the table or column, or answer the decision otherwise.              |
| The verifier's error after the last statement (for example "Database schema differs …")                                                                                                                                                                        | Undo the reported drift, then run `apply` (or `down`): it verifies again. |

The last message of a run also lists the files it committed before the failure. A run that ends
between a statement and its progress update (crash, Ctrl-C, lost connection) needs nothing: the
next `apply` compares the live state with the recorded one (`src/progress.ts`). If they are equal,
it reruns the next statement. If they differ only in the relations that statement names (and in
foreign keys that reference them), it records the statement and continues after it. Otherwise it
refuses with the "differs" message. A partial down resumes the same way under `down`.

Residual case: drift on exactly the relation of the next statement during the stop is read as
that statement having run. The final verification (the desired model after the last up file, the
previous history snapshot and fingerprint after a down) still reports any structural difference.

Verification after the last statement: on failure the file is not recorded, the progress row stays
at `statements_total` with the error, and the next run skips the state comparison and verifies the
live state again.

Drop guards (`__uncutsql_guard_<n>` checks) lead a script. If guard k finds data, the driver drops
guards 1 to k-1 (`ALTER TABLE t DROP CHECK __uncutsql_guard_i`, or `DROP CONSTRAINT` under the
profile's `guard.drop`), deletes the progress row and
records nothing. A guard that succeeded refuses any write that would put data back until the drop.

A type-change guard (`kind: "type_change"` of `ScriptGuard`) leads the same way. Its failure fails
with the "type change" message of the table below, after the same drops and progress deletion.

## Live introspection

`inspectDatabase(session, databases)` reads the connection's database and the named databases
(those of the desired model and the history and progress snapshots) into the shape of
`canonicalDatabaseSchema(model, defaults)` from `@uncutsql/mysql`. It also returns the `defaults`
(`@@character_set_server`/`@@collation_server` and the connection database's `SCHEMATA` row).
Other databases and the tables `__uncutsql_migrations` and `__uncutsql_progress` are ignored.

It fails with "Unsupported live schema object <kind> <db.name>" for tables with another engine
than InnoDB, partitioned tables, triggers, procedures, functions, events, `FULLTEXT` and `SPATIAL`
indexes, invisible columns and indexes, `NOT ENFORCED` checks and a `COLUMN_TYPE` outside ADR
0009's closed list (`tinyint(1)` reads as `boolean`; display widths and `zerofill` are refused).

Index types (PGA-08-11-b, ADR 0021 Decision 2): `STATISTICS.INDEX_TYPE` `BTREE` gives no option.
A type listed in the optional `MysqlIntrospection.indexTypes` (MariaDB's profile: `HASH`) gives
`options: { "mysql:using": type }` on an index other than `PRIMARY`. Any other type is refused
as `<TYPE> index`, and a primary key that is not `BTREE` as `<TYPE> primary key`. MySQL's
profile lists none: InnoDB reports `BTREE` even for a written `USING HASH`.

View characteristics (PGA-08-11-c, ADR 0021 Decision 5): the `views` statement reads
`VIEWS.SECURITY_TYPE` and `CHECK_OPTION`. `INVOKER` gives `mysql:sqlSecurity`, `CASCADED` and
`LOCAL` give `mysql:checkOption`; `DEFINER` and `NONE` give nothing, and a view without options
has none. MariaDB's profile inherits the statement. Breaking: `InspectionQuery` has `views`, so a
custom `InspectionQueries` must return it. `checkScript` also accepts `CREATE SQL SECURITY
{DEFINER | INVOKER} VIEW`.

`catalogFingerprint(session, databases)` maps entries such as `check <default>.t.t_chk_1`,
`generated …`, `default …` (`COLUMN_DEFAULT` with `EXTRA`), `expression <db>.t.index#part` and
`view …` to the server's text, with the connection's database renamed `<default>`. It omits the
history tables and view `DEFINER`/`SECURITY_TYPE` (`SECURITY_TYPE` and `CHECK_OPTION` are in the
canonical model since PGA-08-11-c). `fingerprintDifferences` lists the entries that
differ.

Both expect a session set up by the driver (string literals use backslash escapes).

## Extract

`executor.extract(target, { managedSchemas })` (`src/extract.ts`,
[ADR 0065](../../docs/adr/0065-mysql-foundations.md) Decision 11) reads the connection database
and the listed databases in one `REPEATABLE READ`, `READ ONLY` consistent snapshot, without the
migration lock. History tables are never extracted.

- **Inspection.** `inspectForExtract` runs the statements and checks of `inspectDatabase`, but
  records each refusal, drops its unit and continues. Units are databases, tables, views,
  triggers, functions, procedures and events. A refused column, constraint or engine drops its
  table; a refused index goes alone unless a foreign key needs it.
- **Definitions** come from the profile's fingerprint statements; `restoreDefinitions` reads them.
  Each inspected view whose `VIEW_DEFINITION` holds a `'` is also read with `SHOW CREATE VIEW`
  (`viewStatement`), in the same snapshot, for its charset introducers.
- **Omissions** (`src/omissions.ts`). Besides the refusals: table, column and index comments and
  table options (their table is kept); a view that reads a relation the server no longer has;
  the functions of unmanaged databases that are read; the foreign keys of a loop of tables, whose tables are dropped; and every unit that depends on an omitted one
  (`dependentUnits` of `@uncutsql/core`, over foreign keys, `VIEW_TABLE_USAGE` and
  `VIEW_ROUTINE_USAGE`). `DEFINER` and `AUTO_INCREMENT` counters are ignored.
- **External tables** (`src/references.ts`). A table of an unmanaged database that a kept
  foreign key or view reads is declared with the columns they read and the referenced keys,
  without names. A read that cannot be attributed to a column takes every column of its table;
  a table read without any column is declared as `()`. The declaration must pass
  `compareExternalTable` on the same catalog rows. A view, a table of a system database and a
  table the check refuses, with an unsupported column type or without the exact referenced key
  are omissions, and their readers are dependents.
- **Self-check.** The joined parts are parsed and replayed, and their canonical form under the
  live defaults must equal the inspected model without the omitted objects, with the declared
  externals. The data dictionary
  is not versioned, so a concurrent DDL can fail it.

Limits:

- A foreign key from a listed database to a table of the connection database cannot be written:
  an unqualified target reads back as the referencing table's database. Extract then fails with
  "Cannot write the extracted schema: …" (or names the table in the self-check) and writes nothing.
- The declarations are not run through the ownership rules of the apply-time check for
  non-ASCII database names under `lower_case_table_names` 1 or 2.
- The server writes string literals in expressions with a charset introducer and qualifies and
  parenthesizes view queries: a check, default or generated column holding a string, and a view
  with a join, are omissions.
- The server stores a view in its own spelling, so `generate` from extracted files, against
  migrations that wrote the view otherwise, recreates it.
- Extract writes every charset and collation (ADR 0065 Decision 11 Precision d), so tables and
  string columns whose migrations declare none differ from the extracted files. `generate` from
  the extracted files against those migrations writes a migration that keeps every value
  (`apps/demo/tests/mysql.test.ts`).
- A refused column or constraint is reported under its own name; the line does not say that its
  table is left out.

The round trip (`tests/round-trip.ts`, exported in development only as
`./round-trip-testing`) runs on the valid schema fixtures and, from
`apps/syntax-coverage/tests/mysql-extract.test.ts`, on the coverage setups. A schema with an
omission is checked for lost objects and read back, but not rebuilt.

## Adopt

`adopt` (ADR 0065 Decision 12; `adoptOf` in `src/index.ts`) takes a migration prefix,
[replays](#replay) it and, when the target matches, writes its history. The executor has it only
when the profile has `replay`.

Before connecting: the replay's [checks](#replay). Then, on one connection to the target:

1. `GET_LOCK` with the session's `lock_wait_timeout`, held to the end: `Another uncutsql run, or
   a statement of an interrupted run, holds the migration lock of database D; retry when it has
   finished`.
2. A history row or a progress row is refused (`…; run apply instead of adopt`). Empty tables,
   which a run stopped before its transaction leaves, are accepted.
3. Declared external tables are checked on the target, as before an `apply`, with a supplied
   replay database too.
4. The prefix is replayed, with one snapshot per migration.
5. The desired model, if given, is verified against the last snapshot.
6. Objects that `inspectForExtract` refuses in the managed databases are listed.
7. The target is compared with the last snapshot by model, then by fingerprint: `Database differs
   from migration N:` and one `missing`, `unexpected` or `changed` line per entry. When the
   replay database's default charset or collation differs from the target's, either failure ends
   with `The replay database defaults to CS/COLL and the target to CS/COLL`.
8. The history and progress tables are created, then one transaction inserts a row per migration:
   rows before the last hold the replayed state and the replay server's version, the last one the
   target's live state and version.

## Compact

`compact` (ADR 0065 Decision 12; `compactOf` in `src/compact.ts`) returns the up script of the
baseline of a migration prefix; the CLI adds the chain header and the down file. The executor has it
only when the profile has `replay`.

Before connecting: the replay's [checks](#replay), the `--replay-database` requirement (`MySQL
compaction replays migrations in a database: …`) and the static model of the prefix
(`Cannot compact migrations 1 to N: migration K: …`, then `Nothing was written.`). Then, on the
[supplied database](#supplied-database):

1. A write to an external table whose database the replay server holds is refused before anything
   runs.
2. The prefix is replayed. Before the cleanup, the rows of every table of the last snapshot are
   read, external tables excluded.
3. Refusals are listed together under `Cannot compact migrations 1 to N: a baseline cannot
   write:`: external writes (`unsupported write to external table D.t (migration K)`) and
   `unsupported rows t (AUTO_INCREMENT column c holds 0, …)`.
4. `baselineMigration` of `@uncutsql/mysql` writes the script from the static model and the rows.
5. The script is replayed as migration N, and its model, fingerprint and written rows are compared
   with step 2: `Restored baseline differs from the replayed prefix:` and one line per difference.

**Rows.** One `SELECT` per table, generated columns left out, every value converted by the server
to text. SQL null is `NULL`.

| Column type                      | Read                         | Written                 |
| -------------------------------- | ---------------------------- | ----------------------- |
| integers, boolean, DECIMAL, YEAR | `CAST(c AS CHAR)`            | number                  |
| DOUBLE                           | `CAST(c AS CHAR)`            | number with an exponent |
| FLOAT                            | the `DOUBLE` it equals       | number with an exponent |
| CHAR, VARCHAR, TEXT, ENUM, SET   | `CONVERT(c USING utf8mb4)`   | string                  |
| DATE, TIME, DATETIME, JSON       | `CAST(c AS CHAR)`            | string                  |
| TIMESTAMP                        | under `time_zone = '+00:00'` | string ending `+00:00`  |
| BINARY, VARBINARY, BLOB          | `HEX(c)`                     | `UNHEX('…')`            |

A type outside the table fails. A table's rows are sorted by their written text in code-point order.

Limits: JSON is compared by its text, so an opaque scalar (a `DECIMAL` or temporal value cast to
JSON) restored as a plain one is not seen; `AUTO_INCREMENT` counters are neither kept nor compared;
one `INSERT` per table must fit the server's `max_allowed_packet`.

## Replay

`src/replay.ts` runs a migration prefix in a temporary or a supplied database. MySQL commits each
DDL, so nothing is rolled back: what a replay creates, it drops.

### Checks without a database

- apply's run validation (`Expected a migration prefix` when empty) and the script protocol;
- every statement is read by `@uncutsql/mysql`'s parser. A statement that apply runs but the
  parser does not read fails: `Cannot replay migration N: statement S (…): …`;
- the database each statement changes (the target of DDL or of a write; not foreign-key parents
  or what views read) is unqualified or created by the prefix:
  `Cannot replay migration N: statement S changes database D, which the migrations do not create`.
  Such a statement would change a real database. With a supplied database, an external database is
  also accepted here, and refused with the same message once the server turns out to have it;
- without a supplied database, a prefix that creates databases is refused: `Migrations A to B
  create databases (…): replaying them on the target's server would collide with the existing
  ones. Pass --replay-database with an empty database on another MySQL 8.4 server`.

### Temporary database

`__uncutsql_replay_` and 16 hex digits of the SHA-256 of the target database's folded name, on
the target's server. It is dropped if left over, created with the target database's default charset
and collation, and dropped when the run ends, interruption included. Error 1044 names the grant to
add; a failed final drop names the statement to run. No stand-in is created: the real external
tables are there.

### Supplied database

`ReplayOptions.replayDatabase` (`withSuppliedDatabase`, then `replaySupplied`, which can run
several times on one session):

- its server is MySQL 8.4;
- its migration lock is taken without waiting, which also refuses the target itself:
  `The replay database D is in use: another uncutsql run holds its migration lock`;
- it holds no table, view, routine or event (history tables included): `The replay database must
  be empty: it holds table D.a, view D.v, procedure D.p and 2 more`;
- the server has no database that the prefix creates: `uncutsql creates the databases it
  declares; X already exists on the replay server`. A `CREATE DATABASE IF NOT EXISTS` on a
  database that this run did not create is refused with the same message, also when another
  session creates it just before the statement (`SHOW WARNINGS` code 1007).

**Stand-ins.** An external database that the server lacks is created, with one empty InnoDB table
per declaration: columns, declared charset and collation, `NOT NULL`, primary and unique keys. A
failure: `Replay cannot create the stand-in for external table X.t: … Nothing was written to the
target database.` An external database that exists is never written, and its tables must match the
declarations (`External objects are not compatible with the desired model; …`).

**Cleanup.** After each replay, interrupted or not, with `foreign_key_checks = 0`: the databases
that this run created (the prefix's and the stand-ins) are dropped, never one that another session
created meanwhile, then every view and table of the replay database. The database itself stays. A
failure follows the first error: `Cannot clean up the replay server: … Drop what remains yourself:
database X, table D.t.`

### Run

The scripts run step by step as in `apply` (a statement, or a data group in a transaction, with
the InnoDB check, which also refuses a write through a view), without history, progress or test
events. A failure: `Replay of migration N failed at statement S of T (…): … Nothing was written to
the target database.` The last sentence is a parameter of `replayScripts` and `replaySupplied`.
Messages mask the passwords of the target and of the replay database.

Limits: in a temporary database, a view or foreign key that names the connection database
(`app.t`) reads the real table. A stand-in database takes the replay server's default charset.

## Targets

```text
mysql://user[:password]@host[:port]/database[?socket=/path&ssl=true]
```

- The path names the connection's database, which receives unqualified objects and the history
  tables. It is required and may not be `mysql`, `information_schema`, `performance_schema` or
  `sys`.
- `socket` selects a Unix socket. `ssl=true` enables TLS with certificate verification.
- Any other scheme or parameter is refused: "expected mysql://user@host/database".
- Leave the password out of the URL and supply it through `UNCUTSQL_MYSQL_PASSWORD`, so that it
  stays out of shell history. Every driver error masks it.

## Sessions

Each call opens one connection with `flags: ["-IGNORE_SPACE"]`, `multipleStatements: false` and
`charset: "utf8mb4_0900_ai_ci"`. Session setup sets ADR 0009's `sql_mode` (no `ANSI_QUOTES` or
`NO_BACKSLASH_ESCAPES`, whatever the server's global mode), `SET NAMES utf8mb4 COLLATE
utf8mb4_0900_ai_ci`, `foreign_key_checks = 1` and, when the server default of one year is in
effect, `lock_wait_timeout = 5`. It reads every value back and fails if one did not take effect.

With `lower_case_table_names = 1`, database, table and view names with an upper-case letter are
refused, because the server would store them in lower case.

## Supported engine

MySQL 8.4 LTS only. `VERSION()` must start with `8.4.` (any patch and suffix); otherwise the
driver fails with "@uncutsql/mysql targets MySQL 8.4 LTS" (`src/connection.ts`,
`checkServerVersion`).

## Script protocol

`checkScript` splits a script at semicolons outside `'…'` strings (backslash escapes and `''`),
`` `…` `` identifiers and `#`, `-- ` and `/* */` comments. `"`, `/*!`, `/*+` and unterminated
tokens are refused. Each statement must start with `CREATE DATABASE`, `ALTER DATABASE`,
`DROP DATABASE`, `CREATE TABLE` (no `TEMPORARY`, `LIKE` or `SELECT`), `DROP TABLE`,
`RENAME TABLE`, `ALTER TABLE`, `CREATE [SQL SECURITY {DEFINER | INVOKER}] VIEW` or `DROP VIEW`,
or, under the profile's `dataStatements`, be `INSERT INTO t [(columns)] VALUES (…), …`,
`UPDATE t [AS a] SET …` or `DELETE FROM t [WHERE …]` without `ORDER BY` or `LIMIT`,
or `TRUNCATE [TABLE] t`; modifiers, several tables, other sources and `ON DUPLICATE KEY UPDATE`
are refused. `ORDER` and `LIMIT` after a dot are column names, and `RETURNING` on `UPDATE` or
`DELETE` is left to the parser at finalize and to the server. It can also be exactly a drop guard:
`ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_<n> CHECK (FALSE)` or `… CHECK (col IS NULL)`. With
`dataStatements`, it can also be a type-change guard, `ALTER TABLE t ADD CONSTRAINT
__uncutsql_guard_<n> CHECK (<any expression>)`, alone in its statement; `ALTER TABLE t` may then
drop guards among its actions with `DROP CHECK __uncutsql_guard_<n>` at depth 0 (ADR 0065 Decision
6.3).

With `dataStatements`, identifiers that start with `__uncutsql_old_` (letter case folded) are
allowed anywhere in an allowed statement, guards and group writes included (ADR 0065 Decision 4.7).
No statement may name `__uncutsql_migrations`, `__uncutsql_progress` or another `__uncutsql_`
identifier outside the guards and drops above; without `dataStatements` (MariaDB) the temporary
names are refused too. A desired schema may not declare a database, table, view or index under
`__uncutsql_`. This protocol targets trusted, generated migrations; it is not a sandbox.

## Tests

`pnpm --filter @uncutsql/mysql-driver check`. `tests/native.test.ts` runs against the dialect's
native harness (`@uncutsql/mysql/native-testing`): `UNCUTSQL_MYSQL=off` skips it, and
`UNCUTSQL_MYSQL_URL` selects an external server. `tests/extract.native.test.ts` holds the native
checks of `extract`, `tests/adopt.native.test.ts` those of `adopt`,
`tests/compact.native.test.ts` those of `compact`.

`tests/externals-*.native.test.ts` name every database they create with a random per-run prefix
and drop only the databases carrying it (`tests/run-databases.ts`), so an external server may be
shared. The identity test runs only the setting of an external server's
`lower_case_table_names`; setting 0 needs a case-sensitive data directory and setting 2 a case-insensitive one (MySQL does not support 2 otherwise), so each runs where its file system allows and is skipped elsewhere: 0 on Linux, 2 on macOS.

Tests import `externalMismatches`, `compareExternalTable` and the two report functions from
`src/externals.ts`. These are not test seams: `checkPendingExternals` and `checkRepeatExternals`
run them in production, they take no test-only parameter, and the package entry does not export
them. `@uncutsql/postgresql-driver` tests its checker the same way. A test seam is code or a
parameter that only a test uses.

The partial-failure test hook (`StatementHook`, `src/hook.ts`) is not in the package entry. The
development-only export `@uncutsql/mysql-driver/testing` (absent from `publishConfig`) gives it to
derived drivers' tests.
