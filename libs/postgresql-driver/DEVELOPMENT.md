# @uncutsql/postgresql-driver — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Optional PostgreSQL 18 migration executor ([ADR 0004](../../docs/adr/0004-postgresql-migrations-and-driver.md)).
This package owns `pg` access. It depends on `@uncutsql/postgresql`; the dialect never imports
this driver.

The entry point exports `executor` (`adopt`, `apply`, `checkpoint`, `compact`, `extract`,
`rollback`, `dialect: "postgresql"`), `applyMigrations`, `rollbackMigration`, `extract` and
`PostgresExecutionError`.

## Usage

Select the dialect and the driver in `uncutsql.config.json` (`uncutsql init` offers both), and
pass a PostgreSQL URI as the target, without its password (see Targets: use `PGPASSWORD` or
`~/.pgpass`):

```json
{
  "dialect": "@uncutsql/postgresql",
  "driver": "@uncutsql/postgresql-driver"
}
```

```sh
uncutsql generate schema.uncut.sql
uncutsql apply postgresql://app@db.example.com/app
uncutsql down postgresql://app@db.example.com/app
```

The workflow, lock and messages are those of every other dialect. The first migration starts
from an empty `public` schema; without history, a `public` schema holding objects is refused.

## Adopt (ADR 0032 Decisions 3, 5 and 6)

`executor.adopt(target, prefix, verifySchema, desired?, options?)` (`src/index.ts`):

1. `checkPrefix` on the prefix, before connecting.
2. One client on the target, under the migration lock for the whole run, taken with a deadline (see
   Locking).
3. **Precheck**, in a read-only transaction (`checkUntracked`): a relation of any kind named
   `__uncutsql_migrations` or `__uncutsql_progress` in `public` fails with "Database already has
   UncutSQL migration history (__uncutsql_migrations); run apply instead of adopt", or "…an
   unfinished migration (__uncutsql_progress)…".
4. **Replay** (below). With `desired`, the tip is verified against it as apply verifies its last
   migration.
5. One write transaction with apply's settings:
   - the precheck again;
   - `inspectRefusals` over the tip's scope: every refusal of `inspectDatabase`, no invalid index
     exempted, without the extract-only attribute reads. They fail with "Cannot adopt: the managed
     schemas hold objects UncutSQL cannot manage:", one `formatExtractOmissions` line each and
     "Drop or move them out of the managed schemas, then run adopt again.";
   - `checkExternals` on `options.externals`;
   - the live fingerprint must equal the tip's, or "Database differs from migration N:" with the
     object lines, and both `server_version_num` values when the servers differ. Then
     `verifySchema(live, tip)`;
   - `readHistory` creates the table, then one row per migration of the prefix. Rows before N hold
     the replayed snapshot and the replay server's `server_version_num`; row N holds the live model,
     fingerprint and the target's version. No progress table is created.

Errors mask the target's password.

**Tests:** `tests/adopt.native.test.ts` (ADR 0032 Decision 8 tests 4 to 7).

### Breaking changes

- Apply's refusal of a nonempty database without history now reads "Refusing to apply to a nonempty
  database without migration history. Use adopt <database> <migration-number> to verify it and
  initialize its history, or apply to an empty database."
- `uncutsql adopt` no longer fails with "Driver does not support adoption", and the CLI's extract
  success message for this driver is now its adopt text.
- In a history that `adopt` wrote, rows before the adopted migration carry the replay server's
  `server_version_num`. The table format is unchanged.

## Extract (ADR 0031)

`extract(target, options)` runs in one `BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY`
transaction under the settings of migration transactions, without the migration lock, and rolls it
back. `extractSchema` (`src/extract.ts`):

1. **Scope.** `options.managedSchemas`, or `public`. The first listed schema the database lacks
   fails with "Schema app is in managedSchemas but the database has no such schema; create it or
   remove it from managedSchemas". `notes` names the other user namespaces, without extension-owned
   ones.
2. **Units.** `inspectForExtract` (below).
3. **Definitions.** Under `SET LOCAL search_path = pg_catalog`, the deparsed defaults, generated
   expressions, `CHECK` constraints, argument defaults, indexes, triggers and views, each with its
   unit address. `search_path` is then `public` again. The refusals of the dialect's
   `restoreDefinitions` join those of the inspection: a default, generated expression or `CHECK`
   refuses its table; an index, view, function or trigger only itself.
4. **Dependents.** `omitDependents` over all refusals, then `inspectExternalReferences` for the
   remaining units.
5. **Parts.** The definitions are restored into the model without any omitted unit, the externals
   are merged in, and the dialect's `schemaParts` writes it.
6. **Self-check.** The concatenated parts are parsed, mapped and canonicalized. They must equal
   the inspected model without the omitted units (definitions as presence) and the externals, or
   extract fails with "Extracted schema does not read back as the database: <entries>".

Attributes the model lacks (storage parameters and the like) are omissions whose object is kept.

**H3** holds: `pg_get_*def` reads the latest catalog, not the transaction snapshot. A concurrent
DDL change can fail the self-check, or refuse an object whose text is gone. Because the self-check
compares definitions as presence, a changed expression is written as the new one.

## Collecting introspection (ADR 0031 Decisions 3 and 4)

- `inspectForExtract(session, scope)` (`src/inspect.ts`) runs the queries and checks of
  `inspectDatabase` in the same order. It records each `Refusal` instead of failing, drops its unit
  and returns `{ model, refusals, units }`.
- `omitDependents(session, inspection)` (`src/omissions.ts`) runs in the same transaction. It
  returns the model without dependents, and every `ExtractOmission`.
- Units: table, view, materialized view, sequence, function, enum, extension, index, trigger and
  comment. A refused column, constraint or default drops its table. An invalid index or an
  unrepresentable comment drops only itself. Units are addressed as `<catalog>:<oid>` (the `unit`
  column of the queries); the index of a constraint belongs to its table.
- Categories:
  - `unsupported`: the refusals, with the message suffix as `detail`; and the attributes only
    `inspectForExtract` reads, whose object is kept: `storage parameter <name>` (tables,
    materialized views, indexes, `toast.` ones included), `column statistics target`
    (materialized-view and index columns; table columns are read into the model), `column
    storage` (materialized-view columns; table columns are read into the model),
    `replica identity`, `clustered index` and
    `not-null constraint name` (name `schema.table.column`, `detail` the constraint name). The
    latter is reported when the name differs from `defaultNotNullName`: PostgreSQL's
    `<table>_<column>_not_null`, shortening the longer of table and column (the column when equal)
    to fit 63 bytes, clipped at a UTF-8 character. A numbered name (`t_id_not_null1`) differs.
  - `unmanaged`: `row-level security` (detail `enabled`, `forced` or `enabled, forced`),
    `policy` and `rule`. The table is kept.
  - `dependent`: units that depend on a dropped unit through `pg_depend` `n` or `a` rows,
    transitively. `detail` names one nearest omitted object. Function bodies record no dependency.
- Order: category as above, then name in code-point order.
- Owners and access lists are read ([Owners and privileges](#owners-and-privileges-adr-0074-decision-113-pgp-08)).

## External references (ADR 0031 Decision 8)

`inspectExternalReferences(session, scope, omitted)` (`src/references.ts`) runs in the transaction
of the inspection. `omitted` holds the unit addresses already dropped (`units` of
`omitDependents`); those units reference nothing. It returns:

- `externals`: the `DatabaseExternals` that the remaining units need, each list ordered by key.
- `omitted`: an `unsupported` omission per external object that cannot be declared, and the
  `dependent` units, transitively.
- `units`: the addresses of those dependents. The caller removes them from the model.

External means outside `scope`; for relations this includes `pg_catalog` and
`information_schema`, whose pinned relations are read from the view's node tree.

- Table: foreign key targets and the relations views read, with the columns they use. Keys are
  those of each foreign key's index. Other relation kinds: `external view`, `external sequence`.
- Function: ordinary, with `IN` arguments without defaults and listed, enum or catalog extension
  types; the result may also be `trigger` or `void`. Otherwise `external function` with a detail.
- Type: enums are declared; any other is `external type`.
- Extension: declared without version when a unit, or a declaration, uses a member and it is
  installed outside `scope`, except `plpgsql` (the model's default entry). Outside the catalog: `external extension`.
- External table column of any other unlisted type: `external column type <type>`.
- Not declared: what only function bodies use. A column default reading an unmanaged sequence is
  refused earlier, by the inspection.

## Execution

Each call opens one `pg.Client` (no pool). `apply` and `down` first take the migration lock (see
Locking). Each migration then runs in its own transaction:
`BEGIN ISOLATION LEVEL READ COMMITTED` and the session settings below. The driver
creates or validates `public."__uncutsql_migrations"`, rechecks the checkpoint and inspects the
database. Without history, `public` must be empty. Before executing, it checks
the last applied state: the canonical model through the CLI's `verifySchema`, then the catalog
fingerprint exactly. Body statements run one at a time, and an error names the statement number
and an excerpt and includes the server's `DETAIL`. `excerpt` masks the constant after
`PASSWORD` before it truncates. The driver then checks the temporary schema
and inspects again. After the last file it verifies the desired model, then records the history
row with the canonical model and fingerprint. Earlier migrations stay committed when a later one
fails, and the error lists them. A migration with steps after `COMMIT` is executed as in Steps and
progress. `checkpoint` is read-only, takes no lock and never creates the
history table.

## Replay (ADR 0032 Decisions 1 and 2)

`src/replay.ts` replays a migration prefix for `adopt` and `compact` (see Compact).

**Replay database.** `withReplayDatabase(target, options, use)` runs `use` on:

- `options.replayDatabase`, when set: a PostgreSQL 18 database with no user namespace other than
  `public` and no relation, extension or enum in `public` (`isNonempty`, the test of apply's first
  migration). Otherwise it fails with "The replay database must be empty: it holds <first
  objects>". Functions and sequences alone are not counted. Privileges, default privileges and an
  owner of `public` recorded by the inspected model count too (`apply`'s `isNonempty` does not).
- else a temporary database on the server of `target` (its URL and open session, outside any
  transaction): `__uncutsql_replay_` and the first 16 hex digits of the SHA-256 of the target's
  database name, created from `template0` with the target's encoding and locales. A leftover of
  that name is dropped first, so the caller must hold the migration lock. It is dropped with
  `WITH (FORCE)` after success, failure or interruption; a failed drop names it. It needs
  `CREATEDB`.
- without either, it fails with the `compact` message that asks for `--replay-database`.

Messages mask the password of the URL in use.

**Replay.** `replay(session, prefix, externals, use?, run?)` calls `checkPrefix` before any query.
This applies run validation and parses every script. A root baseline may be the first entry.
`replayScripts` runs the parsed scripts in a `READ COMMITTED` transaction with the migration
transaction settings and rolls it back.

- **Cluster externals** (ADR 0074 Decision 3.1, planner decision J10). First, the external
  tablespaces and databases the server lacks are refused by name in one message. Then, before every
  other stand-in, each external role that `pg_roles` lacks gets `CREATE ROLE`, followed for a
  session that is no superuser by `GRANT r TO CURRENT_USER WITH INHERIT TRUE, SET TRUE`. An existing
  role is left alone. Limit: for a non-superuser, `OWNER TO r` needs `r` to hold `CREATE` on the
  schema, which only the migrations can give a stand-in.
- **Stand-ins.** Before migration 1, in the same transaction, `replay` creates one object per
  declaration of `externals`, in this order: schemas (not `public`, `pg_catalog` or
  `information_schema`); extensions (`CREATE EXTENSION name SCHEMA s` without a version, each after
  the declared ones it requires, an external `plpgsql` skipped); enums; tables (declared columns, types,
  `NOT NULL`, `PRIMARY KEY` and `UNIQUE`); functions (declared signature and volatility, body
  `SELECT NULL::<result>`, with `WHERE false` for `SETOF`; a `trigger` result gets a PL/pgSQL body,
  since SQL functions cannot return it). Their schemas exist before migration 1, so they never
  enter the scope. A refused one fails with "Replay cannot create the stand-in for external <kind>
  <name>: <server error>".
- **Stand-in limits.** The replay server must provide the declared extensions, and an extension
  they require must be declared too. A stand-in cannot use an object that a migration creates. A
  function declared without a volatility is `VOLATILE`.
- **Steps** run in the same transaction after their migration's body, replaced by what
  `transactionalStep` (`src/script.ts`, planner decision Y8) gives: an index step without
  `CONCURRENTLY`; `VACUUM` and `ANALYZE` nothing; `CLUSTER … USING` an `ALTER TABLE … CLUSTER ON` per
  relation it reaches, `REINDEX (TABLESPACE …)` an `ALTER INDEX … SET TABLESPACE` per index, the
  other forms nothing. The reach is read from an inspection just before the step, so an index an
  earlier step built is included. A missing name in a step replaced by nothing is not reported. No
  progress row is written.
- **Scope** is apply's (`executeUp`): `public`, then the namespaces each migration creates.
- **Snapshots.** After each migration, `replay` reads the canonical model and the catalog
  fingerprint, the content of apply's history row, and returns them with the `MigrationSource`.
  `use` receives them before the rollback.
- A failure reads "Replay of migration 3 failed at statement 5 of 8 (<excerpt>): <server error>.
  Nothing was written to the target database." For SQLSTATE 42P01, 42883, 42704 and 3F000, "If it
  is an external object, declare it in the schema files." follows the server error. For 42710 on a
  `CREATE ROLE | USER | GROUP` or a role rename, the hint to replay on another server follows.
  `run.nothingWritten` replaces the last sentence; `compact`, which has no target, passes "Nothing
  was written."

`src/execution.ts` holds what apply and replay share.

**Limit (H1).** That two PostgreSQL 18 minor versions give the same fingerprint for the same DDL
is not verified: only 18.7 is tested. A supplied replay database of another minor version may
therefore report differences that are not schema changes.

## Compact (ADR 0033)

`executor.compact(migrations, options?)` (`src/index.ts`) needs `options.replayDatabase`; there is
no temporary database. `checkPrefix` and `checkClusterStatements` run before connecting.
`src/compact.ts` reads, writes and compares baselines on the replay session.

**Cluster statements** (ADR 0074 Decision 11.5). `checkClusterStatements` replays the prefix with
the dialect (`toDatabaseSchema` with `options.externals`) and refuses it when
`environment.changes` is not empty, one line per distinct change with the first migration that makes
it, found by replaying growing prefixes. A dialect replay failure is the error, so a prefix the
dialect cannot replay is not compacted.

Both replays start with `SET LOCAL DateStyle = 'ISO, MDY'`, `IntervalStyle = 'postgres'` and
`extra_float_digits = 1` (`ReplayRun.settings`), before stand-ins and migrations, so rows are
written, read and digested alike. `adopt` and migration transactions on targets set none of them.

1. **First replay** of the checked prefix, with stand-ins for `options.externals`. After the last
   migration's snapshot, in the tip's scope, `readData`, then `renderBaseline`. `readData` comes
   first because rendering changes `search_path`, on which row text depends.
2. **Restore check.** Parse the rendered baseline and pass the script and tip ID to
   `replayScripts` on the same database in a second rolled-back transaction.
3. `restoreDifferences` compares both tips. Any line fails with "Restored baseline differs from the
   replayed prefix:" and the lines indented by two spaces; otherwise the text is returned.

**Comparison.** Fingerprint differences are `describeDifferences` lines. Without any, core's model
diff is listed as `<change> <identity>`, and a difference neither names still gives `changed
catalog entry <entry>` or `changed canonical model`. Data lines follow, "actual instead of
expected": `changed rows of table public.log: 2 rows instead of 1`, `…: contents`, `changed
position of sequence public.counter: 100 instead of 1` (next values), `changed population of
materialized view public.mv: not populated instead of populated`. An object on one side only is a
schema line, not a data line.

**Reading.** `renderBaseline(session, scope, scripts)` takes the prefix as `checkPrefix` returns
it, and runs in the caller's transaction, such as `replay`'s `use`. It calls `extractSchema` over
`scope`, with its read-back check, and drops the notes.

**Refusals.** It fails before writing any text with "Cannot compact migrations 1 to N: the
replayed schema holds objects a baseline cannot write:" and one `formatExtractOmissions` line per
omission and per sequence that was called and whose `last_value + increment` passes its bound:
"unsupported sequence position <schema>.<name> (sequence exhausted)" without `CYCLE`, "…
(cycling sequence at its bound)" with it. There is no opt-in.

**Writing.** The extracted parts are parsed, mapped with `toDatabaseSchema` (`partsModel`) and
written as the first migration of that model (`firstMigration`). No external object or
`CONCURRENTLY` is written.

- **Rows.** Every table `readData` digests (`FROM ONLY`), in name order; a partitioned table holds no row, so
  none is read twice. One multi-row `INSERT` per table with rows, in the order of the row text
  (`COLLATE "C"`), over the columns that are neither dropped nor generated. A table without such a
  column gets one `INSERT … DEFAULT VALUES` per row.
- **Literals.** The type's output (`format('%s', …)`) as `'…'::<format_type>`, read under
  `search_path = public`; SQL null is `NULL`. Each statement must parse in the dialect, else
  "Cannot write the baseline: …".
- **Identity.** A table with a `GENERATED ALWAYS AS IDENTITY` column gets `OVERRIDING SYSTEM
  VALUE`.
- **Boundary.** `encodeMigration(plan, rows)` puts them at `MigrationPlan.rowsAt`: after the
  tables, before foreign keys, `OWNED BY`, indexes, views and triggers.

- **Extension pin rule.** Extract reads installed versions, so the version of each extension the
  prefix did not pin is removed before planning. `pinnedExtensions` (`src/script.ts`) reads the
  script bodies in order: the last `CREATE EXTENSION` of a name has `VERSION`, or an `ALTER
  EXTENSION … UPDATE TO` follows it. `DROP EXTENSION` clears the pin.
- **Position statements.** A sequence's position is its next value: `last_value` when `is_called`
  is false, else `last_value + increment`, in bigint arithmetic. A managed sequence (standalone,
  serial-owned or identity) whose next value is not its start gets `ALTER SEQUENCE s.n RESTART
  WITH v`, or `ALTER TABLE s.t ALTER COLUMN c RESTART WITH v` for an identity column. They are the
  last statements before `COMMIT`.
- **Text.** The baseline up SQL only: the script with the lowering's warning comments and a final
  newline. No chain header and no down record; the CLI writes both. A tip without objects gives an
  empty transaction.

**Data.** `readData(session, scope)` returns, ordered by name: per table that no extension owns,
the row count and the MD5 of the rows' text forms in `C` order; per sequence, the next value; per
materialized view, `relispopulated`. An identity sequence is named
`schema.table.column`, since its own name follows the table's history. History tables are left
out. Row text depends on session settings, so compare reads made under the same ones.

**Tests:** `tests/replay-roles.native.test.ts` (cluster externals and statements), `tests/compact.native.test.ts` (ADR 0033 Decision 7 tests 1 to 5, H1 and H2),
`tests/compact-rows.native.test.ts` (rows) and `tests/compact.test.ts` (the comparison).

### Breaking changes

- PGP-08-6: `compact` refuses a prefix with environment statements, and one the dialect cannot
  replay ("Cannot compact migrations 1 to N: …") before it connects. `adopt` and `compact` create
  missing external roles, refuse missing external tablespaces and databases, and refuse a supplied
  replay database with privileges, default privileges or an owner of `public`.
- PGA-13-3: `uncutsql compact` with PostgreSQL no longer fails with "Driver does not support
  compaction". It requires `--replay-database` and writes a baseline.
- UDF-04: `executor.compact` returns the baseline up SQL without a down record.
- DMG-07-5: `compact` accepts advanced sequences and refuses only exhausted and cycling-at-bound
  ones; the restore check compares next values.
- DMG-07-6: the baseline holds the rows. A history whose materialized view calls a function that
  inserts a row now fails the restore check (`… 2 rows instead of 1`) instead of reproducing it.

## Object differences (ADR 0032 Decision 4)

`describeDifferences(expected, actual)` (`src/differences.ts`) gives one line per object that
differs between two catalog fingerprints. Apply and `down` print them, indented by two spaces,
when the live fingerprint differs from the history tip.

- Lines: `missing <kind> <name>` (expected only), `unexpected <kind> <name>` (live only) and
  `changed <kind> <name>: <attribute> <live> instead of <expected>`, attributes joined by `; `.
  `null` and the empty string print as `none`. When either value spans lines or exceeds 60 code
  points, only the attribute is named.
- The shape table in the module gives each entry's key columns, attributes and printed kind.
  `relkind` and `contype` are part of an object's identity, so a view replaced by a materialized
  view is one `missing` and one `unexpected` line. A new fingerprint entry or column needs its
  shape: a column in neither the key nor the attributes is not described.
- A missing or unexpected relation stands for its columns, constraints, indexes, triggers,
  comments, identity sequences and its own `indexes`, `sequences` or `views` row.
- Order: the entry order of the shape table, then names in code-point order. No cap.
- A history row that lacks an entry reads it as empty. If that leaves no line (an absent
  `functions` or `sequences` entry and no such object), apply prints
  `unrecorded catalog entry <entry>`.
- The resumption message (`differsMessage`, `src/progress.ts`) still lists entry names.

### Breaking changes

- The fingerprint drift message of `apply` and `down` lists objects on indented lines instead of
  entry names after `Database catalog differs from the last applied migration:` (or
  `from migration N:`). The server version sentence starts its own line.

## Locking (ADR 0030 Decision 4, amended by ADR 0039)

The migration lock is the session-level advisory lock `8461810105991786860` (the bytes of
`uncutsql`), handled by `withMigrationLock` (`src/connection.ts`):

- after connecting and before any transaction, `SELECT pg_try_advisory_lock(…)` runs as a single
  statement every 100 ms, so that a waiting run holds no snapshot, which would block or deadlock a
  concurrent index build;
- `apply` and `down` poll without a deadline and do not read `lock_timeout`. After the first
  refused attempt they report once, with `current_database()`, through
  `ExecutionOptions.onLockWait`, or `Console.error` without it: "Waiting for the migration lock of
  database <database>: another uncutsql run, or a statement of an interrupted run, holds it.";
- `adopt` passes `"deadline"`: the session's `lock_timeout`, or 5 s when it is `0`; then it fails
  with "Another uncutsql run, or a statement of an interrupted run, holds the migration lock; retry
  when it has finished";
- attempts are uninterruptible, and the sleeps and the report between them interruptible, so an
  interrupted run never keeps the lock;
- table-lock waits are separate: `lock_timeout` as in Sessions and, for steps, the target's value;
- it is held across all transactions of the run and released with `pg_advisory_unlock`; if that
  fails, the end of the session releases it.

### Breaking changes

- `pg_advisory_xact_lock` is no longer taken. Older drivers still take it on the same key, which
  conflicts with the session lock, so mixed versions stay serialized.
- A second run waits for the whole first run, not for one transaction.
- `apply` and `down` no longer fail on a held migration lock: a target's `lock_timeout` does not
  bound that wait, and the "retry when it has finished" message is `adopt`'s only (ADR 0039).

## Invalid indexes (ADR 0030 Decision 6)

`inspectDatabase` reads `indisvalid`, `indisready` and `indislive` of the managed indexes and refuses
the first index with any of them false, before other refusals: "index public.orders_created_idx is
invalid (a failed or interrupted concurrent build or drop): drop it with DROP INDEX CONCURRENTLY, or
rebuild it with REINDEX INDEX CONCURRENTLY". Its third argument,
`{ exemptInvalidIndexes: [{ schema, name }] }`, skips the refusal for the targets of an unfinished
step, and for the leftovers of its `REINDEX … CONCURRENTLY` (see "Steps and progress"). A partitioned index is never invalid: its completeness is derived (see "Partitions"). The model and the fingerprint do not
change, and the external check keeps its own `indisvalid` test (`src/externals.ts`).

### Breaking changes

- Invalid indexes in managed schemas, including one still being built concurrently by another
  session, are refused; they read as valid ones.

## Steps and progress (ADR 0030 Decision 5)

A migration whose script has steps after `COMMIT` runs in three parts, under the migration lock:

1. **Transaction.** As above, except that instead of the history row it inserts a progress row
   with `steps_done = 0` and the inspected state (canonical model and fingerprint), then commits.
   A failure before `COMMIT` leaves nothing, the progress row included.
2. **Steps.** Before the first one, `setUpSteps` sets the session settings. Each step after
   `steps_done` runs as one simple query outside any transaction, followed by an autocommitted
   `UPDATE … SET steps_done = k`. Nothing is inspected between steps.
3. **Completion transaction.** It inspects, requires the live state to differ from the recorded one
   only in the indexes (and their comments) that the steps name, verifies the desired model after
   the last file (for `down`, the previous migration's state and fingerprint), inserts the history
   row (or deletes it for `down`), deletes the progress row and commits. A failure leaves the
   progress row with `last_error`.

**Progress table.** `public."__uncutsql_progress"` (`src/history.ts`): `id`, `sha256`, `direction`
(`up` or `down`), `steps_total` (statements after `COMMIT`), `steps_done`, `database_json`,
`catalog_json`, `last_error` (the only nullable column) and `updated_at`. It is created in the
transaction of the first migration with steps and kept, empty, afterwards. It is validated from
`pg_attribute` like the history table, holds at most one row ("The migration-progress table holds
more than one row", "Unrecognized migration-progress row"), and is excluded from introspection, the
fingerprint (`notHistory` and `driverTables` in `src/inspect.ts`) and scripts (the `__uncutsql_`
prefix). The history table, its rows and `format_version` are unchanged. Migrations without steps
never create it.

**Leftovers of `REINDEX … CONCURRENTLY`** (planner decision Y4) are invalid indexes named `…_ccnew`
or `…_ccold`, with an optional number, that are not in the recorded fingerprint and are on a
relation the step reaches or on its TOAST table (`leftoverRelations`, `leftoversOf` in
`src/progress.ts`; one query, `readInvalidIndexesOn`). The reach is that of the dialect on the
recorded state, plus the table of an index an earlier `CREATE` step builds, plus the driver's own
tables for `DATABASE` and `SCHEMA public`. A leftover in a schema the role has no `USAGE` on
(`pg_toast`, unless superuser) is left.

**Partial failure.** A failed step keeps `steps_done` and records `last_error`. After a failed `DETACH` that is left pending, the driver tries
`FINALIZE` at once: "The pending detach of partition public.p1 was finalized." or "… remains; the
next apply finalizes it." A failed `CREATE`
whose index is now invalid, or the leftovers of a failed `REINDEX … CONCURRENTLY`, get
`DROP INDEX CONCURRENTLY` at once, best effort. The error sets
`statementNumber` and `statementCount` (numbered over the whole script, `BEGIN` being 1) and reads:
"Migration 2 stopped at statement 4 of 4 (`…`): canceling statement due to lock timeout. Its
transaction (statements 1–2) and statement 3 are committed. The invalid index public.b_x remains;
the next apply drops it. Run apply again to resume at statement 4." followed by "Migration 1 was
committed before this failure." when earlier files of the run committed. After a dropped invalid
index it says "The invalid index public.b_x was dropped."; for `down`, "The rollback of migration
N" and "Run down again". `checkpoint` keeps returning the last completed migration. Several indexes
read "The invalid indexes public.a_ccnew, public.b_ccnew were dropped." or "… remain; the next apply
drops them."; one that is left reads "The invalid index pg_toast.… remains: only a role with USAGE on
schema pg_toast can drop it."

**Resumption.** In the first transaction of every run, after the history check, `readProgress` reads
the row. It must be in the run's direction and for the next file, with the same checksum. Otherwise
the run fails with "Migration 2 is partly applied (statements 1–2 of 3); run apply to complete it
before rolling back", "The rollback of migration 2 stopped at statement 3 of 3; run down again to
complete it", "…, but the applied history ends at migration N; restore the database from a backup",
"…; supply its file to apply to complete it" or "… from a different file; restore the file with
checksum …". Without the file (`down` only receives the last applied one), the span reads "its
transaction and 0 of 1 statements after COMMIT". The pure rule `resumption` (`src/progress.ts`)
then compares the recorded and live states without what steps 1 to `c + 1` (`c = steps_done`) may
change (below); a difference fails with ADR 0010's message, entries named `table s.n`,
`view s.n`, a model member or `catalog <entry>`. Inspection exempts only the target of step
`c + 1` from the invalid-index refusal (`exemptIndexes`), and its droppable leftovers, which the
comparison ignores. Step `c + 1` then:

- `CREATE`: an invalid index of its name is dropped with `DROP INDEX CONCURRENTLY` after the
  transaction, then the step runs; a valid index of its name on its table is taken as its effect
  (a lost progress update), recorded, and the run continues at `c + 2`;
- `DROP`: an absent index is its effect; otherwise the step runs again;
- `COMMENT ON INDEX`: the same live comment (the AST's text, in any string form) is its effect;
- `DETACH … CONCURRENTLY` (planner decision Y5): `pg_inherits` for the parent and the
  partition is read in the first transaction. No row: it is done, and recorded. A row with
  `inhdetachpending`: the driver runs `ALTER TABLE parent DETACH PARTITION partition FINALIZE`
  outside a transaction and records the step ("…, and the pending detach of partition s.c could
  not be finalized: …" when that fails). Otherwise, and when the recorded state does not have the
  partition attached to that parent, it runs;
- `VACUUM`, `ANALYZE`, `CLUSTER`, `REINDEX`: nothing shows that it completed, so it runs again,
  after its leftovers are dropped with `DROP INDEX CONCURRENTLY`; a failed drop fails the run.

**What a step may change** (ADR 0075 planner decision Y3). The index steps: their index and its
comment, whole. `VACUUM`, `ANALYZE`: nothing. `CLUSTER`: the clustering index of the relations it
reaches (the model's `postgresql:clusterOn` and the fingerprint's `views.clustered`; inspection
reads it for materialized views only). `REINDEX (TABLESPACE …)`: the tablespace of the indexes it
reaches; `REINDEX` without it: nothing. The reach is `maintenanceReach` of the dialect on the
recorded model. `DETACH` (planner decision Y6; `ignoredBy` in `src/progress.ts`): on the
partition, its link, inheritance marks and index attachments; on it and the partitions below,
the new `CHECK` (its name chosen among the new checks of the partition, the one derived for it; a
nested partition's own check is left to its detach step) and the clones of the parent's row
triggers with their comments; on referencing tables, the constraints per referenced partition. A
pending detach may differ by the `CHECK` only, an attached partition by nothing.

**Pending detach** (planner decision Y7). Inspection reads `pg_inherits.inhdetachpending` of
the managed partitions and refuses one by name, through the path of invalid indexes, so
`extract` and `adopt` report it; `exemptPendingDetaches` exempts that of the interrupted step.
"partition public.p1 of public.p is pending detach (an interrupted DETACH PARTITION ...
CONCURRENTLY): run ALTER TABLE "public"."p" DETACH PARTITION "public"."p1" FINALIZE".

**Replay** (planner decision Y8). A detach step runs as a plain `DETACH PARTITION`, then
`ALTER TABLE … ADD CHECK` of `pg_get_partition_constraintdef` with its `ARRAY[…]` folded; none
for a partition of a hash-partitioned table, or one that has that `CHECK`.

There is no abandonment: a partly applied up is completed by `apply`, a partly applied down by
`down`.

### Breaking changes

- An older driver refuses a database that has the progress table: its introspection reads
  `__uncutsql_progress` as a user table in `public`.
- `VACUUM`, `ANALYZE`, `CLUSTER` and `REINDEX` are accepted after `COMMIT`, `CONCURRENTLY`
  included except `REINDEX SYSTEM` ("cannot reindex system catalogs concurrently"). The body's
  refusal of `REINDEX … CONCURRENTLY` ends with "write it after COMMIT". Steps are classified from the AST: `DROP INDEX CONCURRENTLY … RESTRICT` is accepted;
  `COMMENT ON INDEX … IS ''` is refused, as the dialect does not read it. A refusal after
  `COMMIT` may name its reason: "statement N is not allowed after COMMIT: <reason>: <excerpt>".
- `ALTER TABLE … DETACH PARTITION … CONCURRENTLY` is accepted after `COMMIT`; the body's refusal
  ends with "write it after COMMIT", and `FINALIZE` is refused with "apply completes an
  interrupted DETACH PARTITION ... CONCURRENTLY itself". A partition pending detach is refused by
  inspection. An older driver refuses such a script.
- The body's refusals of `CREATE` and `DROP INDEX CONCURRENTLY`, `VACUUM`, `CLUSTER` without a table
  and `REINDEX SCHEMA | DATABASE | SYSTEM` end with "write it after COMMIT".
- Changed message: `This executor reserves names starting with __uncutsql_, including
  __uncutsql_migrations and __uncutsql_progress`. "Cannot execute migration N: statements after
  COMMIT are not supported yet" is gone.

## Managed scope (ADR 0024 Decision 4)

`inspectDatabase(session, scope)` and `catalogFingerprint(session, scope)` read only the
namespaces named in `scope` (`managedNamespace` in `src/inspect.ts`; `pg_*`,
`information_schema` and the session's temporary schema stay excluded).

`runMigrations` chooses the scope:

| Read                            | Scope                                                         |
| ------------------------------- | ------------------------------------------------------------- |
| the applied state before a step | the namespaces of the tip snapshot (`public` without history) |
| after an up script              | those that still exist, plus the schemas the script created   |
| after a down script             | the namespaces of the previous snapshot                       |
| `desired` with nothing pending  | the namespaces of the tip snapshot                            |

Created schemas are found by listing every user namespace before and after the script, in its
transaction.

### Database-wide objects (ADR 0073 Decision 17.1 and 17.4)

The scope is a `Scope` (`src/scope.ts`): the `namespaces` above and `objects`, the database-wide
objects the model holds, or the explicit value `everyObject`, which only `extract` passes. `objects`
has one list per kind: publication, subscription, wrapper, server, language and access method names;
user mappings as `[role, server]` with the role as `inspect` gives it (`PUBLIC`, `CURRENT_USER` or
the name); casts and transforms as `stableJson` of the model's types (and language). `scopeOf`
(`execution.ts`) derives them from a snapshot's lists, so the rows above apply to them too. `executeUp`
lists the objects that no extension owns and that are not built in (`listDatabaseWide`, by the same
keys, never reading `subconninfo`) before and after the script, and keeps the tip's objects that
remain plus the ones that appeared. Replay starts from the empty scope and grows through `executeUp`;
stand-ins are created before the first script and never enter it.

Filtered queries: `inspect.ts` adds `heldNames` (names), `heldMappings` and a post-read key filter for
casts and transforms (`readRows`; their key is the model's type, which no query compares) to the
queries of these kinds and to `securityLabelQuery`; objects outside the scope are not read, so they are
not refused by `inspectRefusals`, and their comments and labels are ignored. `catalog.ts` filters the
fingerprint entries of these kinds, and the comment rows, by the same keys (`heldTypeTexts` turns the
held casts and transforms into `format_type` texts for SQL). Subscriptions: `readRows` checks
`has_column_privilege` on `subconninfo`, and reads it, only when the scope holds a subscription, and
the query keeps only those. A non-superuser role can therefore apply to a database with unmanaged
subscriptions. `extract` and its omissions keep reading every object. Tests: `tests/database-wide-scope.native.test.ts`
(`tests/whole-scope.ts` gives the others the whole-database scope).

External roles, databases and tablespaces (ADR 0074 Decision 11.2, PGP-02-5; `tests/external-cluster-objects.native.test.ts`): checked by name against `pg_roles`, `pg_database` and `pg_tablespace` (`role r is missing`), after publications in `inOrder`, through the same preflight attribution.

External publications, wrappers and servers (ADR 0073 Decision 17.2 and 17.3, PGC-11-7;
`tests/external-publications.native.test.ts`): `externals.ts` checks that they exist by name
(`foreign data wrapper w is missing`, `server s is missing`, `publication p is missing`), after the
extensions in `inOrder`, so they flow through `externalMismatches`, the preflight attribution and the
down check. `createStandIns` (`replay.ts`) creates `CREATE FOREIGN DATA WRAPPER w`, `CREATE PUBLICATION p`,
and for servers one `__uncutsql_stand_in` wrapper that each `CREATE SERVER s` uses. `HeldObjects.externalPublications`
holds the names that the run's externals declare (`scopeOf(state, externals)`: `desired.externals` for apply
and rollback, the replay and adopt externals) and those that the snapshot's `publicationMembers` name;
`grownObjects` keeps them as given. Only the `publicationMembers` query of `inspect.ts` and `catalog.ts` reads
them: the `pg_publication_rel` rows whose table is in a managed namespace and not extension-owned (column list
sorted, row filter as presence), never the publication's own row. The fingerprint entry is
`publicationMembers` (publication, schema, table, columns, `hasWhere`), described as
`member s.t of publication p`; `extract` reads none.

Rows of `pg_class`, `pg_proc`, `pg_type` and `pg_collation` that belong to an extension
(`pg_depend`, `deptype 'e'`) are excluded from introspection and the fingerprint. Columns,
constraints, indexes, triggers, rules and policies follow their relation, as does the relation of
an extension's composite type. Managed objects can use them (see Extensions). An extension-owned
enum is refused instead (see Enums).

In managed schemas, objects the model does not cover and no extension owns are refused as
`Unsupported live schema object <kind> <schema.name>`. No namespaced catalog is left outside the model:
`unmodeledCatalogs` is gone. Extended statistics are modelled (see "Statistics"), and so are text search
objects: the `pg_ts_parser`, `pg_ts_template`, `pg_ts_dict`, `pg_ts_config` and `pg_ts_config_map`
rows of managed schemas that no extension owns are read into the model's `textSearch` (a dictionary's
`dictinitoption` is parsed into ordered options, all text: PostgreSQL stores a number as text, so a
numeric option replays as a number and reads back as a string, a known limit), the fingerprint has a
`textSearch` entry (`laterEntries`), and the script allowlist takes `CREATE`, `ALTER` and `DROP TEXT
SEARCH PARSER | TEMPLATE | DICTIONARY | CONFIGURATION` (ADR 0073 Decisions 2.1 and 7, PGC-05-6;
`tests/text-search.native.test.ts`). The four catalogs are own units for `pg_depend` (omissions).

Publications are modelled too (ADR 0073 Decisions 2.1 and 11, PGC-08-6; `tests/publications.native.test.ts`): the
`pg_publication` rows with their `pg_publication_rel` members (column list sorted, row filter as presence, as for an
index predicate) and `pg_publication_namespace` schemas are read into `publications`, the
fingerprint has a `publications` entry (`laterEntries`) with the actions, parameters, members, filters, schemas and
owner, the script allowlist takes `CREATE`, `ALTER` and `DROP PUBLICATION` and `COMMENT ON PUBLICATION`, and
`extract` reads the row filters back from `pg_get_expr` (`definitions.publications`). `pg_publication` is an own
unit for `pg_depend`.

Subscriptions are modelled too (ADR 0073 Decisions 2.1, 12.4 and 12.5, PGC-08-7; `tests/subscriptions.native.test.ts`, `tests/script.test.ts`): `pg_subscription` rows of this database are read into `subscriptions` (the comment is in `pg_description`). `subconninfo` is readable by superusers only, so `inspect` reads it when `has_column_privilege` allows and otherwise refuses the subscription (`Unsupported live schema object subscription s (its connection string is readable by superusers only)`; an `extract` omits it). The fingerprint has a `subscriptions` entry (`laterEntries`) with the stored parameters, the slot, the publications and the owner, and no connection string (it may hold a password, and a non-superuser could not read it). `pg_subscription` is an own unit for `pg_depend`, limited to this database. The body takes `CREATE`, `ALTER` and `DROP SUBSCRIPTION` and `COMMENT ON SUBSCRIPTION`, and `bodyRefusal` (`src/body.ts`) refuses the forms that create, change or read a slot on the publisher (ADR 0075 Decision 13.2): `CREATE` unless `connect = false` or `create_slot = false`, `REFRESH PUBLICATION`, `SET | ADD | DROP PUBLICATION` unless `refresh = false`, `SET (failover)` and `SET (two_phase = false)`. Engine fact (18.7): `DROP SUBSCRIPTION` leaves its `COMMENT` row in `pg_description`; the native test harness drops the subscriptions of a database before the database (`dropSubscriptions` in `tests/native/server.ts`).

Foreign data is modelled too (ADR 0073 Decisions 2.1 and 8, PGC-06-4; `tests/foreign-data.native.test.ts`): the
`pg_foreign_data_wrapper`, `pg_foreign_server` and `pg_user_mappings` rows that no extension owns are read into
`foreignData` (the wrapper of `file_fdw` is the extension's, not the model's), the
fingerprint has a `foreignData` entry (`laterEntries`) with the sorted options, and the script allowlist takes
`CREATE`, `ALTER` and `DROP FOREIGN DATA WRAPPER | SERVER | USER MAPPING`; `IMPORT FOREIGN SCHEMA` stays out. A mapping's role is `PUBLIC`, `CURRENT_USER` when it is the connected role (replay holds one
identity, so a mapping written for a named role that is the migration role reads back as `CURRENT_USER`, a known
limit) or the name. `pg_user_mappings` hides `umoptions` from a role that is neither a superuser, the owner of the
server, nor the mapping's own role with `USAGE`: such a mapping is refused (`Unsupported live schema object user
mapping <role>.<server> whose options the connected role cannot read`) instead of read as having no options. The
three catalogs are own units for `pg_depend` (`pg_user_mapping` through its view, which any role can read).

Foreign tables are modelled too (ADR 0073 Decisions 2.1 and 9, PGC-07-4; `tests/foreign-tables.native.test.ts`): relkind `f` is read into `tables` with `postgresql:server` (`pg_foreign_table.ftserver`), `postgresql:options` (`ftoptions`) and a column entry `FdwOptions` (`attfdwoptions`), the options sorted by name as the canonical model has them (PostgreSQL keeps written order, which is not state). A foreign table may be a partition or an inheritance child; the columns, `CHECK`, `NOT NULL` and triggers are read as for a table, and a child does not take the `OPTIONS` of its parent's columns (PostgreSQL does not copy them). The fingerprint has a `foreignTables` entry (`laterEntries`): one `table` row per foreign table with its server and sorted options, one `column` row per column with options. The script allowlist takes `CREATE`, `ALTER` and `DROP FOREIGN TABLE`, not `IMPORT FOREIGN SCHEMA`. A foreign table holds no rows to compare, so `compact` and the data baseline leave it out (they read relkind `r`).

History rows recorded earlier verify unchanged: their snapshots name every user namespace of
their time, and the fingerprint entries are the same.

### Breaking changes

- `inspectDatabase` and `catalogFingerprint` require the managed namespace names.
- Schemas outside the managed scope are no longer drift (they were a `NamespaceAdded` change or a
  `schemas` fingerprint difference), and a database holding only unmanaged objects accepts a first
  migration.
- Extension-owned objects are ignored. Extension-owned functions were refused
  (`function public.armor owned by extension pgcrypto`).
- The unmodeled objects listed above are now refused; they were silently accepted.

## Extensions (ADR 0026 Decision 6)

Introspection (`src/inspect.ts`) checks live objects against the catalog of `@uncutsql/postgresql`.

- `DatabaseSchema.extensions` lists the `pg_extension` rows whose namespace is managed, as
  `{ name, schema, version }` sorted by name, including those outside the catalog. `plpgsql`, in
  `pg_catalog`, is read as the default entry `{ name }` (no schema, no version, a comment only when
  it is not the default one); a database where it was dropped has no entry. The extensions whose
  control file fixes `pg_catalog` (`catalogExtensionNames` in `src/inspect.ts`: `plpgsql` and the
  catalog entries with a `schema`, ADR 0073 Decision 15.3) are read from `pg_catalog` too, as
  `{ name, version }` without schema (`extensionOfRow`), and `checkExtension` and the references
  compare them against `fixedExtensionSchema`. The fingerprint holds
  it, `isNonempty` and the empty-replay check ignore it, and `emptySchema` holds it.
- A column, function argument or result of a type that a catalog extension owns, in any
  namespace, is `{ name, schema, modifiers?, dimensions? }`: name and schema from `pg_type` (the
  element type for an array), so they do not depend on `search_path`, and modifiers from
  `format_type`. Other extension types are refused by name (`column type ltree public.t.a`).
- An index method is built in, or one a catalog extension provides and owns. An operator class is
  built in, or a catalog class of its method that its extension owns in the extension's namespace.
  It is stored only when `pg_get_indexdef` writes it (not the default), with `opclassSchema` for a
  namespace other than `public`. Class parameters are refused.
- `fromDatabaseSchema` writes an introspected model back only without defaults, checks, indexes
  and other expressions, which the live model holds as presence only (until PGA-11). The external
  declarations are not in a live model and must be added.
- The catalog fingerprint has an `extensions` entry: name, schema and version of the extensions
  in managed namespaces. Members are not fingerprinted, so `ALTER EXTENSION … ADD` or `DROP` of a
  member outside UncutSQL is not expected to be detected (untested).
- Tip verification compares versions, so `ALTER EXTENSION … UPDATE` outside UncutSQL is drift.
  The comparison with `desired` ignores the live version of an extension that `desired` does not
  pin (`withoutUnpinnedVersions` in `src/index.ts`).
- Without history, a managed namespace that holds an extension makes the database nonempty.

### Breaking changes

- Extension-typed columns and extension operator classes are introspected instead of refused, as
  are extension-typed function arguments and results and extension index methods.
- `inspectDatabase` returns the extensions of managed namespaces. A database with one installed
  there now differs from snapshots that do not declare it: `apply` fails with a schema difference.
- A first migration on a `public` holding an extension is refused as a nonempty database (it was
  accepted).
- History rows written before the fingerprint had `extensions` decode it as empty, and their
  snapshots have none. An extension installed by hand in a managed namespace of such a database is
  drift (`apply` reports the schema difference first; the fingerprint differs in `extensions`).
  Drop it, or move it to an unmanaged schema and declare it external.

## Extension availability (ADR 0026 Decision 7)

`checkExtensions` (`src/extensions.ts`) checks `desired.extensions` in every up transaction of
`runMigrations`: after history verification and before `checkExternals` and the script, including
the final transaction with nothing pending. `down` does not run it.

- Installed (`pg_extension`): the schema is the declared one, and another version than a pinned
  one has a path in `pg_extension_update_paths`.
- Not installed: `pg_available_extension_versions` has the name and any pinned version. The
  `trusted` flag of that version (of the default version without a pin) decides the privilege: a
  superuser if untrusted, `CREATE` on the database if trusted. The control file's `superuser`
  flag is not read, so an untrusted extension with `superuser = false` is refused to other roles.
- Not checked: required extensions, and extensions that only intermediate migrations create.
  PostgreSQL fails at the statement.

All problems are reported in one `PostgresExecutionError`, in extension name order:
`Extensions are not available on the server: <problem>; <problem>`.

### Breaking changes

- `apply` fails before any script when a managed extension of the lock cannot be created or
  updated as declared, also with nothing pending.
- Changed message: a pinned version that the installed one cannot be updated to is reported as
  `<name> cannot be updated from <installed> to <pinned> (no update path)` instead of a desired
  schema difference.

## External objects (ADR 0024 Decision 5)

`externalMismatches` (`src/externals.ts`) compares externals with the catalog, without locks, and
returns each mismatch with its external and part (a column, a key, or the whole object). These
checks use it ([ADR 0038](../../docs/adr/0038-externals-at-up-and-down.md) Decisions 2 and 3):

- **Preflight.** Under the migration lock, before the first migration transaction, a read-only
  transaction reads the history without creating it. `apply` checks `desired.externals` and
  attributes each mismatch to the pending sources, a partly applied one included, whose `externals`
  hold that part; a source without `externals` holds all of them, and a whole-object mismatch goes
  to any use of the object. `down` checks the tip's `down.externals` and nothing without them. It is
  skipped when there is nothing to check, and leaves a history that does not match the run to the
  first migration transaction.
- **Up transactions.** `checkExternals` on `desired`, on resumption and after history verification,
  including the final transaction with nothing pending. Another tool may change an external between
  transactions.
- **Down transactions.** The rolled-back migration's `down.externals`, after history verification
  and before the script, and on resumption.
- `adopt` uses `checkExternals` on the replay option's externals.

Compatibility rules:

- Table: `relkind` `r` or `p`. Each declared column exists with the same `format_type` (modifiers
  and dimensions included); declared `NOT NULL` requires `attnotnull`. A declared primary key
  equals the live primary key's column set. A declared `UNIQUE` equals, in any order, the key
  columns of a unique index that is valid, immediate (non-deferrable), not an exclusion
  constraint, not partial and without expressions.
- Function: found by `to_regprocedure` on its identity argument types, with `prokind 'f'`, the
  same `pg_get_function_result` and `proretset`, and the same volatility when one is declared.
- Extension (ADR 0026 Decision 7): installed, in the declared schema, and at the pinned version
  if one is declared.
- A type of a catalog extension, in a column or a function signature, is compared with its schema
  when that is not `public`.
- Not checked: privileges and foreign key type compatibility; PostgreSQL fails at the statement.

All mismatches are reported in one `PostgresExecutionError`: enums, tables, functions, then
extensions, each in key or name order. The preflight and the down transactions use the report of
ADR 0038 Decision 2 (`formatExternalsReport`); up transactions and `adopt` use
`External objects do not match their declarations: <mismatch>; <mismatch>`.

### Breaking changes

- `apply` fails when an external of the lock is missing or incompatible, also with nothing
  pending. This includes external extensions.
- SCR-13-3: `down` fails when an external of the source's `down.externals` is incompatible.
- SCR-13-3, changed message: an incompatible external found before `apply` runs anything now reads
  "External objects are not compatible with the migrations to apply; nothing was applied: …".

## Sequences (ADR 0022 Decision 6)

Introspection (`src/inspect.ts`) models every sequence of a managed namespace without an identity
dependency (`deptype 'i'`) as a `DatabaseSequence`; identity sequences stay inside their columns.

- `definition.dataType` is `format_type(seqtypid)`; the parameters come from `pg_sequence` through
  the function identity columns use, so defaults are omitted. `last_value` and `is_called` are never
  read: the current value does not change the model or the fingerprint.
- The owner is the `pg_depend` row (`classid = refclassid = pg_class`, `refobjsubid > 0`,
  `deptype 'a'`). An owner that is not an ordinary table is refused:
  `Unsupported live schema object sequence s.p owned by a view column`. An unlogged sequence
  (`relpersistence = 'u'`) reads as `definition.unlogged: true`, as replay records it (PGO-03-7);
  a temporary one stays refused. A sequence that a column owns records no owner role
  ([Owners and privileges](#owners-and-privileges-adr-0074-decision-113-pgp-08)).
- A default whose `pg_get_expr` text is exactly `nextval('<regclass>'::regclass)` of the sequence
  its `pg_attrdef` dependency (`deptype 'n'`) names is the model's `Default` (presence only, as for
  every default). Any other default that reads a sequence (`currval`, `setval`, `lastval`, a
  `::text` argument, `nextval(…) + 1`, two sequences) is refused:
  `Unsupported live schema object default reading a sequence s.t.a`. A function call found by name
  in the text without a dependency is refused too.
- The fingerprint `schemas` and `sequences` entries carry `role`, the owner role by name, absent
  (null) when it is the running role or, for `public`, `pg_database_owner` (ADR 0061 Decision 2.3);
  a changed owner is drift, described by Object differences. Breaking change: history rows written
  before it lack the key.
- The catalog fingerprint has a new `sequences` entry (type, parameters, owner by names). Breaking
  change: history rows written before it lack the entry, so the first migration after upgrading
  reports catalog drift (see Object differences).

## Views (ADR 0061 Decision 3, PGO-04-4)

Introspection reads a plain view's `reloptions` (`check_option`, `security_barrier`, `security_invoker`) into `postgresql:checkOption`, `postgresql:securityBarrier` and `postgresql:securityInvoker` (`viewReloptions` of `@uncutsql/postgresql`; a stored `false` reads as absent), and the columns that have a `pg_attrdef` row into `postgresql:columnDefaults` (presence only, as for table defaults). The owner is not read: the canonical form drops it, as for sequences and types. `extract` restores the default expressions from `pg_get_expr` and writes the options with `CREATE VIEW`, the defaults with `ALTER VIEW`.

- **Script.** The body takes every `CREATE VIEW` and `ALTER VIEW` form (`src/body.ts`). Temporary views are accepted as temporary tables are: they are outside the structure and gone at the end of the session. `ALTER MATERIALIZED VIEW` is accepted since PGO-05-6 (below).
- The fingerprint `views` entry carries `options` (the `reloptions`, sorted) and `defaults` (column and `pg_get_expr` text); a changed option or default is drift. Breaking change: history rows written before it lack the keys.
- Tests: `tests/schema-objects.native.test.ts` (inspect equals the canonical replay for options, off options and defaults), `tests/extract.native.test.ts` test 2 (a view with options, a check option and a default), `tests/script.test.ts` (allowlist). Breaking change: `CREATE OR REPLACE VIEW` was refused by the allowlist.

## Materialized views (PGO-05-6)

ADR 0061 Decision 5, Keys; ADR 0020 Decision 6 (its refusal of an index on one is gone).

**Read** (`inspect.ts`, `viewOptions`). A materialized view's `options` hold, next to `postgresql:materialized`, the keys replay records, each absent at PostgreSQL's default: `postgresql:accessMethod` (not `heap`), `postgresql:parameters` (the `reloptions` and the TOAST table's as `toast.name=value`, sorted), `postgresql:tablespace`, `postgresql:clusterOn` (the index with `indisclustered`), `postgresql:dependsOn` (`pg_depend` `x` on an extension) and `postgresql:columnProperties` (the new `viewColumnProperties` query: storage only where it differs from the type's, compression, statistics target, `attoptions` without the internal `pg_attver`). Its indexes are read by `indexModel` as a table's are and sit in `postgresql:indexes`, sorted by name, with their comments. The owner is not in the model (the canonical form drops it) but in the fingerprint. `attributeQuery` (extract) no longer lists these attributes for a materialized view. Index parameters, tablespace and statistics are read for no index yet, so such an index is still refused as before.

**Fingerprint** (`catalog.ts`, `differences.ts`). The `views` entry adds `method`, `tablespace`, `clustered`, `role`, `extensions` and `columnProperties` (null for a plain view) and its `options` include the TOAST parameters; they are reported as `access method`, `tablespace`, `clustered index`, `role`, `extensions` and `column properties`. Breaking change: history rows written before it lack the keys, and a materialized view whose catalog differs in them is drift.

**Script** (`body.ts`; splitter in `script.ts`). The body accepts `ALTER MATERIALIZED VIEW` (every form, `ALL IN TABLESPACE` included) and `REFRESH MATERIALIZED VIEW [CONCURRENTLY]`, in the migration transaction only: PostgreSQL 18.7 runs `CONCURRENTLY` in a transaction block. `CALL` and `DO` stay refused. Contract change, recorded in [Migration script format](../postgresql/DEVELOPMENT.md#migration-script-format) and as an amendment of ADR 0020.

**Extract.** `restoreDefinitions` restores the index definitions of a materialized view (`postgresql:indexes`) as a table's, and `schemaParts` places their statements in the part of the views, after the view. The column types of a view are not known there, so an operator class is kept as the catalog wrote it.

**Tests.** `tests/materialized-views.native.test.ts` (inspect equals replay, the fingerprint, apply of `REFRESH [CONCURRENTLY]` and the `ALTER` forms with history and verification, extract round trip); `tests/script.test.ts`; the fixtures `matview-*` moved from `migrations-driver-pending` to `migrations` (H2 and native apply), except `matview-indexes-change`, which sets index storage parameters.

**Breaking changes.** The allowlist accepts `ALTER MATERIALIZED VIEW` and `REFRESH MATERIALIZED VIEW [CONCURRENTLY]`, which older drivers refuse; `inspect` no longer refuses an index on a materialized view (`index on materialized view s.v.i`); the `views` fingerprint entry has new keys.

## Functions (ADR 0023 Decision 7)

Introspection (`src/inspect.ts`) reads `pg_proc` in managed namespaces into `DatabaseFunction`s in
the shape of `canonicalDatabaseSchema`: PostgreSQL's default attributes are omitted, argument
defaults are `true` (presence only) and the body is `prosrc` verbatim.

- Refused, each as `Unsupported live schema object …`: `aggregate s.f`,
  `event_trigger function s.f`, and `function s.f` followed by
  `with polymorphic type anyarray`, `with argument type t` or `with result type t` (outside the
  column type list; `record` needs two `OUT` or `TABLE` columns), `with an empty or unreadable
  search_path` or `with an argument default reading a sequence`. See Routines (PGO-06-8) for what
  is read. A routine's `TRANSFORM FOR TYPE` is read from `protrftypes` into `postgresql:transforms`, and the `pg_transform` rows that no extension owns into the model's `transforms`; the fingerprint has a `transforms` entry and a `transforms` attribute on functions (ADR 0073 Decisions 2.1 and 6.7, PGC-02-9). The `pg_conversion` rows of managed schemas that no extension owns are read into the model's `conversions`, with a `conversions` fingerprint entry (ADR 0073 Decision 2.1, PGC-02-9-c). The `pg_operator` rows of managed schemas that no extension owns, shells (`oprcode = 0`) included, are read into the model's `operators`, with an `operators` fingerprint entry; the script allowlist takes `CREATE`, `ALTER` and `DROP OPERATOR` (ADR 0073 Decision 2.1, PGC-03-7). The `pg_opfamily`, `pg_opclass`, `pg_amop` and `pg_amproc` rows of managed schemas that no extension owns are read into the model's `operatorFamilies` (members of a class by their `INTERNAL` dependency, the others loose in the family), index terms and partition keys may name declared classes and methods, the fingerprint has an `operatorFamilies` entry, and the allowlist takes `CREATE`, `ALTER` and `DROP OPERATOR CLASS | FAMILY` (ADR 0073 Decisions 2.1 and 4, PGC-04-6). Exclusion constraints are still not read.
- Extension-owned functions are excluded (see Managed scope).
- `proconfig` is the model's `set` object, each parameter's text as stored (PGO-06-1); a `search_path` is checked to be an identifier list.
- Limit: `procost` and `prorows` are `real`. A `COST` or `ROWS` with more digits than `real`
  keeps (such as `123456789`) reads back rounded, so it does not match the declared model.
- The catalog fingerprint has a new `functions` entry (identity arguments, arguments with their
  defaults, result, language, attributes, `proconfig`, `prosrc`; no OIDs). Breaking change:
  history rows written before it lack the entry, so the first migration after upgrading reports
  catalog drift (see Object differences).

## Routines (PGO-06-8)

ADR 0061 Decision 7, ADR 0046 Decision 2.1.

**Read** (`inspect.ts`, `functionModel`). As replay stores them: `kind: "procedure"` (no `returns`), `window: true` (`prokind w`), `leakproof`, `support { name, schema }` (the support function as `pg_proc` names it), `set` with every `proconfig` parameter, `VARIADIC` as `mode: "variadic"`, any language by name, the C form as `body` = `probin` and `linkSymbol` = `prosrc` only when `prosrc` differs from the function name (PostgreSQL's default, omitted as in replay; replay pins the old name after a `RENAME`), the cost default per language (1 for `c` and `internal`, else 100), and the pseudo-types `internal`, `cstring` and the handler types in a signature. A SQL-standard body (`prosqlbody`) is `returnBody: null` or `atomicBody: null`: `canonicalDatabaseSchema` reduces both to presence, as a view query, and drops `returnBodyType`. The owner is not in the model (ownership is outside verification).

**Fingerprint** (`catalog.ts`, `differences.ts`). The `functions` entry adds `objectFile` (`probin`), `sqlBody` (`pg_get_function_sqlbody`), `support` and `role` (the owner, absent for the running role), reported as `object file`, `SQL body`, `support` and `role`. Breaking change: history rows written before it differ on these keys only for routines that use them.

**FROM CURRENT.** The live value of a `SET` that the desired model writes as `{ fromCurrent: true }` counts as `{ fromCurrent: true }`, in desired and adopt verification only (`withFromCurrentSettings` in `src/index.ts`). Snapshot and tip checks compare inspected models and keep the live string.

**Extract.** `ExtractDefinitions.functionBodies` carries `pg_get_function_sqlbody` of each routine with a SQL-standard body; `restoreDefinitions` parses it as a `CREATE FUNCTION | PROCEDURE … <body>` statement and stores the `RETURN` expression or the statements. The round trip of `fromDatabaseSchema` does not compare `returnBodyType` when the model has none, since replay derives it.

**Script** (`body.ts`; splitter in `script.ts`). The body accepts `CREATE [OR REPLACE] PROCEDURE`, `ALTER FUNCTION | PROCEDURE | ROUTINE` and `DROP PROCEDURE | ROUTINE`. The splitter keeps the semicolons of a `BEGIN ATOMIC … END` body of a `CREATE FUNCTION | PROCEDURE` in the statement (`CASE … END` nests), as `psql` does. Semicolons inside parentheses (a multi-action `CREATE RULE … DO (…)`) stay in the statement too. `CALL` and `DO` stay refused.

**Limits.** An external function of kind procedure or window (`references.ts`) is still refused. A function with composite result types stays pending: `functions-return-body` is in `migrations-driver-pending`. `TRANSFORM` is refused.

**Tests.** `tests/routines.native.test.ts` (inspect equals replay for each property, the fingerprint, apply of every form, `CALL` and `DO` refused, extract round trips); `tests/script.test.ts`; the fixtures `function-*`, `procedure-*` and `functions-return-body-table` moved from `migrations-driver-pending` to `migrations` (H2 and native apply).

## Triggers (ADR 0027 Decision 5)

Introspection (`src/inspect.ts`) reads the non-internal `pg_trigger` rows on relations of managed
namespaces, without extension relations and the history table, into `DatabaseTrigger`s with
`scope: "target"` in the shape of `canonicalDatabaseSchema`. `when` is presence only. The function
is named by its `pg_proc` namespace, whether or not that is managed.

- Refused, each as `Unsupported live schema object …`: `disabled trigger s.t.x`,
  `replica trigger s.t.x`, `always-enabled trigger s.t.x` (`tgenabled` `D`, `R`, `A`),
  `trigger s.t.x calls function s.f owned by extension e`. A clone on a partition (`tgparentid`
  set) is read with `inherited: true` and no longer refused (see "Partitions"); its state is
  refused like any other.
- A constraint trigger's `FROM` table is read as `constraint.from` (`tgconstrrelid`), and the
  extensions a trigger depends on (`pg_depend` type `x`) as `postgresql:dependsOn`. A migration may
  contain `ALTER TRIGGER` (ADR 0061 Decision 10.1).
- Constraint introspection skips the `pg_constraint` rows of type `t`; the `constraints`
  fingerprint entry lists them.
- A `CHECK` or foreign key with `convalidated` or `conenforced` false is read as `notValid` and
  `notEnforced` (a not enforced one is never validated, so it carries both, as in the dialect's
  model); on any other constraint kind it is refused. Period keys and `NO INHERIT` checks are
  refused as `Unsupported live schema object constraint s.t.k`. A `NOT NULL` is read from its
  `pg_constraint` row (`contype` `n`, joined once per column in the columns query):
  `convalidated` false gives `notValid`, `connoinherit` gives `noInherit`; a plain one keeps
  `properties: {}`.
- The catalog fingerprint has a `triggers` entry: schema, table, name, `pg_get_triggerdef(oid)`
  (read under `search_path = pg_catalog`; no OIDs) and `tgenabled`. It covers the `WHEN` text,
  which the canonical model does not.
- A history row without the entry decodes it as empty.

### Breaking changes

- The catalog fingerprint has a new `triggers` entry. History rows written before it report no
  drift: introspection refused every managed trigger then. An older driver still refuses triggers.
- Triggers are introspected instead of refused as `trigger s.t.x`; the refusals above replace that
  message.

## Enums (ADR 0028 Decision 5)

- Introspection reads the enum types of managed namespaces, labels from `pg_enum` in
  `enumsortorder` order, empty enums included. One owned by an extension is refused as
  `Unsupported live schema object type s.t is owned by extension e`.
- A column, function argument or result of any enum, in any namespace, is
  `{ kind: "enum", schema, name, dimensions? }`, read from `atttypid` (`typelem` for an array) and
  `pg_type`, never from `format_type` (`enumTypeOf` in `src/inspect.ts`).
- The catalog fingerprint has an `enums` entry, one row per managed enum that no extension owns:
  `schema`, `name` and `labels`, the JSON text of the labels in sort order. It has no OIDs or
  `enumsortorder` values. A history row without the entry decodes it as empty.
- Without history, a managed namespace that holds an enum makes the database nonempty.
- The apply-time check of external enums requires an enum of the declared schema and name with
  exactly the declared labels. Mismatches write enum column and signature types as
  `enum schema.name`.

### Breaking changes

- The catalog fingerprint has a new `enums` entry. History rows written before it report no drift:
  introspection refused every managed enum then. An older driver still refuses enums.
- Enums, and columns and function signatures that use them, are introspected instead of refused
  (`type s.t`, `column type …`, `function s.f with argument type …`).
- A first migration on a `public` holding only an enum is refused as a nonempty database.

## Comments (ADR 0029 Decision 4)

- Introspection reads the `pg_description` text of every object it models into `comment`, and
  view and materialized view column comments into `columnComments`. `pg_shdescription`,
  extension-owned objects and unmanaged namespaces are not read.
- `public`'s `standard public schema`, and an extension comment equal to
  `pg_available_extension_versions.comment` of the installed version, read as no comment
  (`namespaceComment` and `extensionComment` in `src/inspect.ts`).
- The body takes `COMMENT ON` of every kind but `LARGE OBJECT` (PGC-09-3, `src/body.ts`).
  `inspect` reads the comment of every kind it models, access methods included (`pg_am`); foreign
  tables are read with the tables.
- Comments the model cannot hold are refused as `comment on <kind> <name> cannot be represented:
  …`: on `NOT NULL` constraints, constraint triggers' `pg_constraint` rows, indexes of primary key
  and unique constraints and identity sequences.
- The catalog fingerprint has a `comments` entry, one row per managed comment: `kind` (`schema`,
  `extension`, `table`, `view`, `materialized view`, `sequence`, `index`, `column`, `constraint`,
  `trigger`, `function`, `type`, or, since PGC-09-3, `foreign table`, `access method`, `cast`, `foreign data wrapper`, `server`, `transform`, `operator family` and `operator class`), `schema`, `name`, `sub` (column, constraint, trigger or
  function identity arguments, otherwise null) and `comment`. Default comments have no row, and
  there are no OIDs. A history row without the entry decodes it as empty.
- Comments do not make a database without history nonempty. A non-default comment on `public`
  there is a schema difference.

### Breaking changes

- The catalog fingerprint has a new `comments` entry. A comment set by hand on a database with
  older history rows is reported as drift: declare it with `COMMENT ON` or remove it.
- `inspectDatabase` returns comments, which it ignored, and refuses the comments listed above.

## Databases, tablespaces and ALTER SYSTEM (PGP-04-7)

ADR 0074 Decisions 8.5, 9.2 and 11.1. In the migration transaction the allowlist takes `ALTER DATABASE` except `SET TABLESPACE`, `ALTER TABLESPACE`, `GRANT`, `REVOKE`, `COMMENT ON` and `SECURITY LABEL ON` `DATABASE | TABLESPACE`.

Refused before anything runs (`src/body.ts`): `CREATE DATABASE`, `DROP DATABASE`, `ALTER DATABASE … SET TABLESPACE` (and `[WITH] TABLESPACE`), `CREATE TABLESPACE`, `DROP TABLESPACE` and `ALTER SYSTEM`, as `<form> changes a cluster object around the managed database, which inspection does not see`. A setting written `ALTER DATABASE d SET …` is not refused.

Tests: `tests/script.test.ts` (each form), `tests/allowlist-forms.native.test.ts` (apply; no label provider is loaded, so no `SECURITY LABEL`).

## OWNED statements and role switches (PGP-07-7)

ADR 0074 Decisions 11.1 and 12.1. In the migration transaction the allowlist takes `REASSIGN OWNED` and `DROP OWNED`.

Refused before anything runs (`src/body.ts`): `SET [SESSION | LOCAL] ROLE`, `RESET ROLE`, `SET [SESSION | LOCAL] SESSION AUTHORIZATION` and `RESET SESSION AUTHORIZATION`, as `<form> changes the role of the later statements, and a migration runs as one role`.

Tests: `tests/script.test.ts` (each form), `tests/allowlist-forms.native.test.ts` (both `OWNED` statements apply).

## Owners and privileges (ADR 0074 Decision 11.3, PGP-08)

Owners, access lists and default privileges are state (planner decisions J1 to J8 and J12 of [libs/postgresql DEVELOPMENT.md](../postgresql/DEVELOPMENT.md#introspection-extract-drift-and-replay-databases-adr-0074-decisions-31-33-and-11-pgp-08)).

- **Read** (`inspect.ts`). `ownerRole` names the owner, absent for `current_user`; `namespaceOwnerRole` also leaves `pg_database_owner` off `public`. `withOwner` records it where replay does: `options` of tables, views, enums and schemas, `definition.owner` of collations, `definition["postgresql:owner"]` elsewhere. None for a sequence a column owns, an identity sequence or an extension.
- **Fingerprint** (`catalog.ts`, `differences.ts`). Entries with a `role` keep it. `owners` (kind, schema, name, role) covers tables, foreign tables, plain views, enums, other types, domains and collations, with a row only for a named owner; lines read `changed table s.t: role a instead of none`, `none` being the migration role. A dropped domain or collation with a named owner also gets such a line. History rows without the entry read as empty. The caller's model check runs before the fingerprint's, so through the CLI a changed owner is first reported as a model difference, which names the object only.
- **Lists** (`privilegeQuery`, `inspect.ts`). One row per object or column whose list differs, as a set, from its default (`pg_init_privs`, else `acldefault`; hard-coded for `public`), shared by `inspect`, the fingerprint and `listDatabaseWide`. It also returns extension members of the managed schemas and `pg_catalog`; `privilegeModels` keeps those the catalog lists and the model declares.
- **Built-in objects.** `HeldObjects.builtins` holds their `privilegesKey`: from the snapshot (`heldObjects`), plus the keys whose list a script changed (`executeUp`), and after the last migration of an up run the keys of the desired model (`withHeldLists`, planner decision J6).
- **Fingerprint.** `privileges` (object, schema, name, column, arguments, items as one sorted text); no row for a default list, so lines read `changed privileges on table s.t: …`, `none` being the default. History rows without the entry read as empty.
- **Extract.** One `DECLARE EXTERNAL ROLE` per role that the owners, lists and user mappings of the written units name, predefined roles apart (`externalRoles`, `references.ts`); the self-check compares roles and lists. A list is dropped with its unit (`omitUnits`). Items whose grantor is not the owner are an omission; `compact` refuses them by its omission rule (no native test: replay records no such grantor).
- **Default privileges** (`defaultPrivilegeQuery`, `inspect.ts`). The rows of `pg_default_acl` without schema and of managed schemas, shared by `inspect`, the fingerprint and `listDatabaseWide`. Entries without schema of other roles are kept only when `HeldObjects.defaultPrivileges` holds their `defaultPrivilegesKey` (from the snapshot, plus those a script changed, plus after the last migration of an up run those of the desired model, `withHeldLists`). The fingerprint entry `defaultPrivileges` (role, schema, objects, items) gives lines such as `changed default privileges for role r in schema s on tables: privileges`. `extract` reads every entry and declares the roles they name; omitting a unit keeps them.

Tests: `tests/owners.native.test.ts`, `tests/privileges.native.test.ts`, `tests/default-privileges.native.test.ts`, `tests/differences.test.ts`; the fixtures `privileges-*` and `default-privileges-*` are in `migrations` (H2).

### Breaking changes

- `inspectDatabase` and `canonicalDatabaseSchema` give every object's owner; they differ from snapshots written before, for databases with named owners.
- The catalog fingerprint has an `owners` entry.
- `extract` writes `OWNER TO` and `DECLARE EXTERNAL ROLE`, and `adopt` compares owners.
- `inspectDatabase` and `canonicalDatabaseSchema` give access lists, the fingerprint has a `privileges` entry, `extract` writes `GRANT` and `REVOKE`, and a grant added by hand is drift.
- `HeldObjects` has `builtins`.
- `inspectDatabase` and `canonicalDatabaseSchema` give default privileges, the fingerprint has a `defaultPrivileges` entry, `extract` writes `ALTER DEFAULT PRIVILEGES`, an entry set by hand is drift, and `HeldObjects` has `defaultPrivileges`.

## Tablespaces (ADR 0074, PGP-08)

Planner decision J9 (`tests/tablespaces.native.test.ts`).

- **Read** (`inspect.ts`). `tablespaceName` names the tablespace of a relation, NULL when `reltablespace` is 0 or `pg_default`. It gives `postgresql:tablespace` of tables, partitioned tables, partitions, materialized views and plain indexes, and `tablespace` of a key's index.
- **Fingerprint.** `relations` (tables) and `indexes` entries have `tablespace`, as `views` does; lines read `changed table s.t: tablespace x instead of none`. A history row without the value reads as the default.
- **Extract.** One `DECLARE EXTERNAL TABLESPACE` per tablespace that the written tables, materialized views and indexes name (`externalTablespaces`, `references.ts`); the self-check compares them.
- **Partitions.** A partition that writes no tablespace takes its parent's, and the dialect writes `TABLESPACE pg_default` for one in the default tablespace under such a parent. PostgreSQL refuses that on a partitioned table: a partitioned partition moved to `pg_default` under such a parent cannot be written, and `extract` fails its read-back.

### Breaking changes

- `inspectDatabase` gives the tablespace of tables and plain indexes, and the fingerprint has `tablespace` on `relations` and `indexes`: databases with tablespaces differ from snapshots written before.
- `extract` writes `DECLARE EXTERNAL TABLESPACE` and `TABLESPACE` instead of listing `unsupported tablespace <name>`.

## Security labels (ADR 0073 Decision 13, PGC-09-7)

- The body takes `SECURITY LABEL [FOR provider] ON kind …` for every kind but `LARGE OBJECT` (`src/body.ts`).
- `inspect`, the fingerprint and `extract` read `pg_seclabel` (`securityLabelQuery` in `src/inspect.ts`), never
  `pg_shseclabel`, into `securityLabels`, `objsubid` giving the column. Objects of managed schemas, languages,
  publications and subscriptions are read, and so are the type, function and language objects of an
  extension the model declares (`plpgsql` always). A provided function is matched to its catalog entry by its
  argument types; a label on an object of an undeclared extension is refused. Event triggers are not read by
  `inspect` (it refuses them), so their labels are not either. A label on an object `inspect` does not hold is skipped.
- The fingerprint has a `securityLabels` entry (`laterEntries`: absent from older history rows): provider, label, kind,
  schema, name, column, extension and argument types, no OIDs.
- `canonicalDatabaseSchema` keeps `securityLabels`, so `verify` compares them.
- Tests: `tests/security-labels.native.test.ts`. The stock server has no label provider, so the test inserts
  `pg_seclabel` rows directly as superuser (the embedded server accepts the DML); `SECURITY LABEL` itself is
  never run natively (Decision 13.3). Generated label statements are checked by reparsing in `libs/postgresql`.

## Inheritance (ADR 0056 Decision 4.6, PGT-07-6)

`inspectDatabase` reads ordinary-table inheritance into the model replay builds (see `libs/postgresql/DEVELOPMENT.md`, "Inheritance"):

- `postgresql:inherits`: the direct parents from `pg_inherits` in `inhseqno` order.
- `Inherited` column entry: `count` is `attinhcount`, `local: true` when `attislocal`; none when `attinhcount` is 0.
- `inherited` / `local` on `CHECK` constraints and `NotNull` entries: `coninhcount` and `conislocal`. A `NOT NULL` taken from a parent whose name is not `<table>_<column>_not_null` carries that `name`, as replay's does.
- Tables come parents first (name order otherwise), as a script creates them; `sameModel` in the write-back compares order.
- Still refused: any inheritance link to a relation that is not a table, a foreign table or an index. Partitions are read since PGT-08-9 (see "Partitions"), foreign tables since PGC-07-4 (see "Foreign data").

Rows: `readData` and the `INSERT` writer read `FROM ONLY`, so a parent never reads its children's rows. Native tests: `tests/inheritance.native.test.ts` (inspect equals replay for multiple and multi-level inheritance, merged columns, inherited `CHECK` and `NOT NULL`, after `INHERIT` and `NO INHERIT`; partitions refused; `ONLY` row counts).

Layout: `extract` writes each table that inherits in its own part, after its parents (ADR 0062 Decision 5), and `checkReadBack` compares without the parent-given `NOT NULL` names. Native test: extract of a family of tables (multi-level, multiple parents) replays equal. `generate` writes inheritance since PGT-07-7 (the `inherits-*` migration fixtures run through the fixture tests); a baseline round trip with rows of a family has no test yet, and the catalog fingerprint does not read `pg_inherits`.

## Partitions (ADR 0056 Decision 5.11, PGT-08-9)

`inspectDatabase` reads partitions into the model replay builds (`libs/postgresql/DEVELOPMENT.md`, "Partitions"). The inspected model is canonical, so it equals `canonicalDatabaseSchema` of the replay of the same SQL:

- **Tables.** Relkind `p` is a table. `postgresql:partitionBy` is `{ strategy, key }` with index-term shapes (`{ column }` or `{ expression: null }`, a `collation` the element does not have by itself, a non-default `opclass`), read from the elements of `pg_get_partkeydef` and the `pg_partitioned_table` arrays (`src/partitions.ts`; the collation and class are told from the text, as for an index). `postgresql:partitionOf` is `{ name, schema, bound }`, the bound read from `pg_get_expr(relpartbound, oid)` into the datum strings PostgreSQL prints. A partition has no `postgresql:inherits`. Tables come parents first, a partition after its parent.
- **Marks.** Columns, `CHECK`, `NOT NULL`, and now `PRIMARY KEY`, `UNIQUE` and foreign key constraints carry `inherited` / `local` from `attinhcount`, `coninhcount` and `conislocal`. A clone keeps the name PostgreSQL gave it; the canonical model of the replay derives the same name. A foreign key per referenced partition is a foreign key of the referencing table.
- **Indexes.** Relkind `I` is an index; `pg_get_indexdef` writes `ON ONLY` for it. An index attached to another holds `postgresql:attachedTo` `{ name, schema }`. The completeness of a partitioned index is derived, so it is never read.
- **Triggers.** A clone (`tgparentid`) has `inherited: true` in its `definition`. A trigger state other than enabled (`tgenabled` `D`, `R`, `A`) is refused on a clone as on any trigger, and the states of internal foreign-key triggers are not read (as for any table).
- **Still refused:** unlogged and temporary partitioned tables and partitions, a bound or key the reader cannot parse (`partition bound`, `partition key`), a key `EXCLUDE` (as everywhere), an operator class that is not built in.
- **Rows** are read `FROM ONLY` as before: a partitioned table has none, each partition its own.
- **Fingerprint.** `catalogFingerprint` does not read bounds, keys or `pg_inherits`; a change of bound or parent made by hand is not drift (known limit, as for inheritance). `pg_get_indexdef` is read, so `ON ONLY` changes are.
- **Omissions.** `extract` omits a table whose parent is omitted: the dependency between a child (partition or inheritance child) and its parent, and between an attached index and its parent index, is read from `pg_inherits` (`src/omissions.ts`).

**Extract** (`libs/postgresql/src/extract.ts`). A partition goes in its own part (ADR 0062 Decision 5); the partitioned indexes are written as the write-back writes them (Decision 6.6). `ExtractDefinitions` gains `partitionKeys` (`pg_get_partkeydef`), which `restoreDefinitions` parses to put the expressions into the key. The clones a partition gets never reach the text: a key clone loses its name where it is the derived one, and the write-back compares the constraints of a partition without their order (they come in the order of the statements that made them). The self-check compares the inspected model without the marks of keys and foreign keys, which the canonical model leaves out.

**Script.** In the body, `ALTER TABLE … DETACH PARTITION name CONCURRENTLY` and `… FINALIZE` are refused (`src/body.ts`); `CONCURRENTLY` is a step (see "Steps and progress"). The other `ATTACH` and `DETACH` forms pass.

**Tests.** `tests/partitions.native.test.ts`: inspect equals replay for list, range (expression, collation, operator class) and hash trees with a sub-partition and a `DEFAULT`, partitioned indexes with derived and chosen names (`ON ONLY`, attached), cloned keys, foreign keys from and to partitioned tables, cloned row triggers beside statement and own triggers, an attached and a detached partition; the order of the tables; the refused clone state and unlogged partition; rows `FROM ONLY`; extract writes and replays a tree; the two refusals and a run of the other forms through `applyMigrations`. `tests/script.test.ts` covers the token check. Known limit: a bound datum of a key that is an expression is stored by PostgreSQL as the constant it computes, so it differs from the text as written (ADR 0056 Decision 5.7).

### Breaking changes

- `inspectDatabase` reads partitioned tables, partitions, partitioned indexes and their clones instead of refusing them (`partition`, `partitioned table`, `partitioned index`, `trigger on partition`); key and foreign key constraints of an inspected model can carry `inherited`.
- `ExtractDefinitions` gains `partitionKeys`; `extract` places a partition in its parent's part; `extract` omits the children of an omitted table.
- A body with `DETACH PARTITION … CONCURRENTLY` or `… FINALIZE` is refused by the script check.
- `canonicalDatabaseSchema` reduces the terms of `postgresql:partitionBy` as it does index terms (`{ expression: null }` for an expression).

## Types, domains and collations (ADR 0057 Decision 5.10)

`inspectDatabase` and `inspectForExtract` read collations, domains, composite, range and shell types and typed tables into the model replay builds, in the canonical form (`libs/postgresql/DEVELOPMENT.md`):

- **Collations.** One entry per managed collation that no extension owns: identity, name and comment, with an empty `definition` (a copy `FROM` a host collation and the version depend on the server).
- **Domains.** `postgresql:type` is the base type as a column's is (`format_type(typbasetype, typtypmod)`, `typndims`; an enum or a domain base is a reference read by `enumTypeOf` and `domainTypeOf`, which share `typeOfKind` in `src/inspect.ts`). `postgresql:collation` and `postgresql:collationSchema` appear when `typcollation` differs from the base type's; the schema is left out for `pg_catalog` and `public`, as the canonical form leaves it out. `postgresql:default` is `true` for a `typdefaultbin`; `postgresql:notNull` is `{ name }` of the `pg_constraint` row of kind `n`; `postgresql:checks` are `{ name, notValid? }` sorted by name (PostgreSQL checks them in that order). A domain `NOT NULL` that is not valid is refused as `domain NOT NULL constraint not valid`.
- **Columns.** A column of a domain, or of an array of one, is `{ kind: "domain", schema, name, dimensions? }`, a domain over a domain likewise. A domain owned by an extension is not one of the model (it is ignored, as before).
- **Composite types.** The `pg_class` row of kind `c` of a managed type that no extension owns (not a table's row type; relkind `c` is no longer refused as a relation). `postgresql:attributes` lists the live attributes in `attnum` order, each `{ name, type, collation?, collationSchema? }` with the column `DataType` shapes; a collation appears when `attcollation` differs from the attribute type's `typcollation`, without its schema for `pg_catalog` and `public`.
- **Range types.** One entry per `pg_range` row: `postgresql:subtype`; `postgresql:subtype-opclass` when the operator class is not the default one (`opcdefault`); `postgresql:collation` `{ name, schema? }` when `rngcollation` is not the subtype's; `postgresql:canonical` and `postgresql:subtype-diff` as `{ name, schema }` of the function; `postgresql:multirange` only when the multirange type is not the one `multirangeIdentity` derives; `postgresql:constructor` only when the constructors (the `pg_proc` rows with an internal dependency on the range type) do not carry its name, as after `ALTER TYPE … RENAME`. The multirange type, the array types and the constructors of both are not entries: the `functions` query leaves out the functions with an internal dependency on a range or multirange type. A range with a `CANONICAL` function is still refused through that function (it is `internal` or `C`).
- **Shell types.** `typtype = 'p'` with `typisdefined = false`: kind `shell`, an empty `definition`.
- **Types in columns.** A column, attribute, domain base type or range subtype of a composite, range or multirange type, or an array of one, is `{ kind: "composite", schema, name, dimensions? }` (`compositeTypeOf`; a type of `pg_catalog` such as `int4range` stays a built-in type name; a table's row type is not read as one).
- **Typed tables.** `reloftype` gives `postgresql:ofType` `{ name, schema }`; the columns are the table's own, with the defaults, constraints and collations of an ordinary table.
- **Still refused:** base types (`Unsupported live schema object type s.t`). Their I/O functions are not refused as functions first: the `functions` query leaves out the functions a base type names as input, output, receive, send, modifier, analyze or subscript function, so the type is the object named.
- **Canonical form.** The canonical collation of an attribute or a range is read without its schema when it is in `pg_catalog` or `public`, but replay keeps a schema as written, so `pg_catalog."C"` written in a migration reads back as drift (known limit).
- **Fingerprint.** No new entry: the `constraints` entry gains rows of type `dc` (a domain `CHECK`: `pg_get_constraintdef`), `dd` (a domain default, named `default`: `pg_get_expr(typdefaultbin, 0)`) and `cl` (a collation, named `properties`: provider, locale, `LC_COLLATE`, `LC_CTYPE`, determinism and ICU rules, never the version), with the domain or collation in `table`. A database without them has the same fingerprint, and the differences read "domain check constraint", "domain default" and "collation". It does not read the attributes of composite types, the options of range types, shell types nor `reloftype`: the canonical form keeps all of them, so `inspect` compares them, and only a composite type's relation row (`composite type`) is a fingerprint row.
- **Extract.** `ExtractDefinitions` gains `domainChecks`, `domainDefaults` and `collations` (`CollationProperties`); `restoreDefinitions` parses the texts into the model and writes the properties as replay does (`lcCollate` and `lcCtype` for libc, `locale` and `provider` otherwise, `deterministic: false`, `rules`). Collations go in `1-collations`, domains and types in `2-types` in dependency order, a typed table as `CREATE TABLE … OF` in its table file; `omitDependents` treats both as units, and the self-check compares them.
- **Script.** `CREATE`, `ALTER` and `DROP` of `DOMAIN` and `COLLATION` are allowed; `PREPARE`, `EXECUTE` and `DEALLOCATE` stay refused (ended by PGS-08-3). `COMMENT ON` is allowed for every kind `generate` writes (PGO-12-8: `AGGREGATE`, `COLLATION`, `DOMAIN`, `EVENT TRIGGER`, `POLICY`, `PROCEDURE`, `ROUTINE`, `RULE`, `STATISTICS`, and the earlier kinds); shared objects stay refused.

**Tests.** `tests/types.native.test.ts`: inspect equals the canonical replay for a composite type with a collated attribute and an attribute of another composite type, ranges (non-default operator class, collation, named multirange, subtype diff, over a domain, in another schema), shell types, columns and array columns of composite, range and multirange types, a domain over a composite type, a typed table with `WITH OPTIONS` and `ALTER TYPE … ADD | DROP | ALTER ATTRIBUTE … CASCADE`; a renamed range (replay's model, no canonical form); constructors are not functions; comments; a base type is refused (`tests/base-type.ts` creates it on the engine); extract writes and replays the types and a typed table. `tests/collations-domains.native.test.ts`: inspect equals the canonical replay for ICU, libc, builtin, nondeterministic (`RULES`) and `FROM` collations and for domains with a default, `NOT NULL`, named, derived and `NOT VALID` checks, over a domain, over an array, with a collation, over an enum and as a column type; comments; a hand-made `ALTER DOMAIN` and a changed collation are drift; a database without them keeps its fingerprint keys; extract writes and replays them; `apply` runs them and refuses `LISTEN`. `tests/types-apply.native.test.ts`: `applyMigrations` creates a collation, composite and range types, a domain with a `CHECK` and a table using them, a second migration alters them (`ALTER DOMAIN … ADD CONSTRAINT`, `ALTER TYPE … ADD ATTRIBUTE`, `ALTER COLLATION … RENAME TO` of an unused collation: replay refuses to rename one a column uses), verification passes at `applied` and `desired`, and both migrations roll back through `down`; `tests/script.test.ts` covers the body classifier. Known limits: a domain `DEFAULT NULL` is no default in the catalog, and `COLLATE "default"` equals the base type's, so neither reads back as replay writes it; a collation `FROM` a host collation is read by its properties.

### Breaking changes

- `inspectDatabase` reads domains and collations instead of refusing them (`domain`, `collation`); columns of a domain type read as `kind: "domain"`.
- `inspectDatabase` reads composite, range and shell types and typed tables (`postgresql:ofType`) instead of refusing them; columns of those types read as `kind: "composite"`; the refusal `composite type s.t` is gone and a base type reads `type s.t` whatever its I/O functions.
- The range and multirange constructors, and the I/O functions of a base type, are not read as functions.
- `@uncutsql/postgresql` exports `multirangeIdentity`.
- `ExtractDefinitions` gains `domainChecks`, `domainDefaults` and `collations`; `extract` writes collations and domains.
- The `constraints` entry of the catalog fingerprint holds rows of types `dc`, `dd` and `cl`.
- The script check allows `CREATE|ALTER|DROP DOMAIN|COLLATION`.

## Statistics (PGO-12-7)

ADR 0061 Decision 14.2, ADR 0046 Decision 2.1; the planner decision of [libs/postgresql DEVELOPMENT.md](../postgresql/DEVELOPMENT.md) "Comment migrations" > "Driver scope": the driver reads extended statistics only.

**Allowlist.** `CREATE STATISTICS`, `ALTER STATISTICS` and `DROP STATISTICS` run in the migration transaction (`script.ts`); `COMMENT ON STATISTICS` too.

**Read** (`inspect.ts`, `statistics` query and `statisticsModel`). One row per `pg_statistic_ext` in a managed schema, extension members skipped (`notExtensionOwned`). `columns` follow `stxkeys` in key order; the expressions are held as presence only (`expressions: [null, …]`, the count taken from `pg_get_statisticsobjdef` parsed by the dialect), as a check constraint's is; `postgresql:kinds` is absent when `stxkind` has the three default kinds or none (a single expression); `postgresql:statisticsTarget` is absent when `stxstattarget` is NULL; the comment is `description("pg_statistic_ext", …)`. Statistics on a table the model lacks (unmanaged schema, extension table, other relation kinds) are `unsupported("statistics", schema, name)`; `unitAddresses` keeps `pg_statistic_ext`, so `extract` drops them with a refused table.

**Canonical form.** `canonicalDatabaseSchema` now keeps `statistics`, sorted, with each expression reduced to `null`. The expressions themselves are drift in the fingerprint (`terms`). `extract` reads `pg_get_statisticsobjdef` under `search_path = pg_catalog` and `restoreDefinitions` parses it into the resolved expressions replay stores (`ExtractDefinitions.statistics`); `schemaParts` writes `ALTER STATISTICS` in the part of the `CREATE STATISTICS` it follows.

**Fingerprint** (`catalog.ts`, `differences.ts`). A `statistics` entry: schema, name, table schema and table, `terms` (`pg_get_statisticsobjdef_columns`), `kinds` (`stxkind` letters), `target` and `role` (`NULLIF(pg_get_userbyid(stxowner), current_user)`); the `comments` entry covers `COMMENT ON STATISTICS`. Object differences print `changed statistics s.n: target 100 instead of none; role r instead of none`. A statistics object is listed even when its table is gone, since its schema and name are its own.

**Tests.** `tests/statistics.native.test.ts` (inspect equals replay on a table, a materialized view and a partitioned table, extension-owned skipped, fingerprint, apply of `CREATE`, `ALTER SET STATISTICS` and `COMMENT ON STATISTICS` compared with `pg_statistic_ext` and `pg_description`, desired verification, extract round trip); `tests/script.test.ts`; `tests/differences.test.ts`; the fixtures `statistics-*` (nine) moved from `migrations-driver-pending` to `migrations` (H2 and native apply).

**Known limits.** Rules, policies, row-level security, aggregates and event triggers are still refused by `inspect`, so the `comments-objects-*` fixtures stay in `migrations-driver-pending` until they are read.

**Breaking changes.** `inspect` no longer refuses `extended statistics`; the catalog fingerprint has a `statistics` entry and a `statistics` row in `comments`, so history rows written before differ only for databases with statistics (a row without the entry reads as empty); `canonicalDatabaseSchema` keeps `statistics`.

## Targets

The target is a `postgres://` or `postgresql://` URI, parsed by `pg`'s connection-string support:
`?host=/socket/dir` for Unix sockets, `sslmode` and libpq `options` are accepted. Any other target
is refused.

Leave the password out of the URI and supply it through `PGPASSWORD` or `~/.pgpass`, so that it
stays out of shell history:

```sh
PGPASSWORD=… uncutsql apply postgresql://app@db.example.com/app?sslmode=verify-full
```

Every driver error masks the password of the target.

## Sessions

Each migration transaction sets `search_path = public`, `standard_conforming_strings = on`,
`client_encoding = 'UTF8'`, `check_function_bodies = off` (ADR 0023 Decision 6: phase 8c creates
`sql` functions before the tables their bodies read) and, when the session has no lock timeout,
`lock_timeout = '5s'` with `SET LOCAL`. A `lock_timeout` set through the URI's `options` is kept. Servers other than
PostgreSQL 18 are refused.

For statements after `COMMIT`, where `SET LOCAL` has no effect, `setUpSteps` sets `search_path`,
`standard_conforming_strings` and `client_encoding` with session-level `SET` and leaves
`lock_timeout` to the target, before the first step of a run.

Session start (ADR 0075 Decision 13.3):

- **Startup options.** `createClient` (`src/connection.ts`) appends `-c name=value` for the script
  settings, `row_security`, `default_tablespace` and `default_table_access_method` to the user's
  options. It writes `connectionParameters.options` of the `pg.Client`, because `pg` lets the
  connection string win over explicit configuration.
- **Around a body** (`executeScript`): `DEALLOCATE ALL` before it; `CLOSE ALL`, `RESET ALL` and the
  transaction settings after it (W6, W7). `replayScripts` then applies its own settings again.
- **`session_replication_role`** (W8): `verifyReplicationRole`.

W6 to W8 are in [What a migration may run](../postgresql/DEVELOPMENT.md#what-a-migration-may-run-adr-0075-decision-13-pgs-08).
Tests: `tests/connection.test.ts`, `tests/session-start.native.test.ts`.

Breaking: connections send startup options, which override database and role defaults and the same
names in the user's options; each body starts with `DEALLOCATE ALL`; a `session_replication_role`
other than `origin` is refused.

## Supported engine

PostgreSQL 18 only. Every connection reads `server_version_num` and refuses any value that is not
`18xxxx` (`src/connection.ts`, `checkServerVersion`). Each applied migration records the server
version in the history table (`server_version_num`). A later server version is named in drift
errors (`src/index.ts`), because a server upgrade can change catalog text without a schema change.

## Script protocol

A migration is exactly `BEGIN;`, a body and `COMMIT;`, optionally followed by steps. The envelope,
which ends at the first statement that is exactly `COMMIT`, is recognized and never executed: the
driver owns the transaction. `parseScript` (`src/script.ts`) returns the body and the steps.

Each body statement is parsed with the dialect and classified by `bodyRefusal` (`src/body.ts`, ADR
0075 Decisions 13.1, 13.2 and 13.4, planner decisions W1 to W5): an exhaustive switch over
`Statement["_tag"]`, so a new tag fails the type check until it is allowed or given a reason. The
whole script is checked before any statement runs, and a refusal is "statement N is not allowed in a
migration: <reason>: <excerpt>". The reason says why and, where there is one, what to write instead.

- `EXPLAIN` and `PREPARE` have the outcome of the statement they hold; `EXECUTE` is allowed.
- The `set_config` calls of a data statement are the `SET` or `SET LOCAL` they stand for
  (`settingEffects`). The calls replay refuses are left to replay.
- A statement the dialect does not parse is refused without the parser's message, which may quote a
  password.
- `DROP SUBSCRIPTION` is allowed: replay refuses it unless the slot name is `NONE`.
- Allowing a form does not model it: `inspect` still refuses rules, policies, row-level security,
  aggregates and event-trigger functions (PGO-12-7-a), so a migration that leaves one behind fails at
  the inspection after its body and rolls back.

The reserved names stay token checks: body names must not name `__uncutsql_migrations` or another
`__uncutsql_` identifier, except the drop guard's forms and the temporary names `__uncutsql_old_…`
(ADR 0047 Decision 3). So does the history schema (`historySchema`, `public`; ADR 0061 Decision
6.2): a `DROP SCHEMA` naming it, or `ALTER SCHEMA public RENAME TO`, is refused
(`touchesHistorySchema`). A temporary object must not outlive the migration (`execution.ts`:
"Migration left temporary schema objects behind"). This protocol targets trusted, generated
migrations; it is not a sandbox. Tests: `tests/script.test.ts`,
`tests/operational-statements.native.test.ts` (one migration per operational family, applied and
replayed; every refused form of Decision 13.2), `tests/allowlist-forms.native.test.ts`,
`tests/data-statements.native.test.ts`, `tests/schema-objects.native.test.ts`. The helpers they
share are in `tests/migrations.ts`.

Known limit: replay records a table's clustering index (`CLUSTER … USING`, `CLUSTER ON`) and
`inspect` does not read it, so `canonicalizeDesired` removes `postgresql:clusterOn` from the tables
of the desired model (not from materialized views) before the comparison; limit: a change made by
hand is not reported as drift.

Each statement after `COMMIT` is parsed the same way and classified by `stepOutcome` (`src/step.ts`,
ADR 0075 planner decision Y1), under the same reserved names (`__uncutsql_progress` included). The
steps are `CREATE [UNIQUE] INDEX CONCURRENTLY name` without `IF NOT EXISTS`; `DROP INDEX
CONCURRENTLY schema.name`, one index, without `IF EXISTS` or `CASCADE`; `COMMENT ON INDEX`; and
`VACUUM`, `ANALYZE`, `CLUSTER` and `REINDEX` in every form except `REINDEX SYSTEM CONCURRENTLY`.
Anything else is refused before anything
runs. Each step carries its `target` (the index it names, unqualified names in `public`, or the
parsed `CLUSTER` or `REINDEX`), and `commit` is the number of the `COMMIT` statement. Execution is in
Steps and progress. Tests: `tests/script.test.ts`, `tests/progress.test.ts`,
`tests/steps.native.test.ts`.

Run `pnpm --filter @uncutsql/postgresql-driver check` to verify the driver. Its native file
(`tests/native.test.ts`: introspection, fingerprint, execution, conformance and the PGA-05
acceptance) runs in about 35 s wall time on the embedded PostgreSQL 18.7 cluster, startup
included. `tests/external-scope.native.test.ts` (the PGA-02 acceptance),
`tests/extract.native.test.ts`, `tests/references.native.test.ts` (ADR 0031) and
`tests/replay.native.test.ts` and `tests/adopt.native.test.ts` (ADR 0032) and
`tests/compact.native.test.ts` (ADR 0033) and `tests/externals-preflight.native.test.ts`
(ADR 0038) start their own clusters. `UNCUTSQL_POSTGRES=off` skips
them all with their reason, and `UNCUTSQL_POSTGRES_URL` selects an external server; any other value, a malformed URL or an embedded server that cannot start fails the
run. The embedded server has no pgvector: tests that need it skip with "extension vector is not
available on this server", and run when `UNCUTSQL_POSTGRES_URL` points at a server that has it
(ADR 0026 Decision 9).

### Breaking changes

- PGA-07-6 (ADR 0027 Decision 4): the script protocol also accepts `CREATE TRIGGER`,
  `CREATE CONSTRAINT TRIGGER` and `DROP TRIGGER`, a change of the script format contract.
- DMG-03-3 (ADR 0046 Decision 2.1): the script protocol also accepts `UPDATE`, `DELETE FROM`,
  `INSERT INTO` and `TRUNCATE` in the body, never after `COMMIT`.
- ADR 0054: the script protocol also accepts queries in the body, never after `COMMIT`.
- PGT-10-2 (ADR 0046 Decision 2.1): the script protocol also accepts `CREATE [GLOBAL | LOCAL]
  TEMP|TEMPORARY TABLE` and `CREATE UNLOGGED TABLE` in the body.
- PGO-13-3 (ADR 0046 Decision 2.1): the script protocol also accepts `CREATE [OR REPLACE] AGGREGATE`,
  `CREATE EVENT TRIGGER`, `CREATE [OR REPLACE] RULE`, `CREATE POLICY`, `CREATE OR REPLACE [CONSTRAINT]
  TRIGGER`, `CREATE [GLOBAL | LOCAL] TEMP|TEMPORARY SEQUENCE`, and `ALTER`/`DROP` of `AGGREGATE`,
  `EVENT TRIGGER`, `RULE` and `POLICY`. Older drivers refuse scripts that contain them.
- Breaking: PGS-08-3 (ADR 0075 Decision 13): the body is classified from the parsed statement. It now
  accepts savepoints, `SET CONSTRAINTS`, `SET LOCAL`, `SHOW`, prepared statements, cursors without
  `WITH HOLD`, `NOTIFY`, every `LOCK`, `EXPLAIN`, `ANALYZE`, `CLUSTER table`, `REINDEX INDEX | TABLE`
  and `DROP SUBSCRIPTION`. It now refuses a statement the dialect does not parse, and `set_config`
  calls that stand for a refused `SET`. Refusal messages carry a reason.

### Conformance

After its version test, the native file runs `migrationConformance` from the private
`@uncutsql/conformance` suite (a test-only devDependency) on every schema of
`@uncutsql/postgresql/conformance`. Each schema gets a fresh database of the same server: it
migrates up from the empty baseline, tears down with every removal answered `drop`, re-applies as a
no-op and rolls back the teardown. The environment variables above apply: under
`UNCUTSQL_POSTGRES=off` every conformance check is skipped with the same reason.
