# @uncutsql/duckdb-driver

> [!CAUTION]
> **Experimental.** DuckDB support is a proof of concept, not actively developed.
> UncutSQL focuses on SQLite and PostgreSQL; this package exists to check that the
> architecture holds beyond them. Its coverage is partial, it can lag behind or break between
> releases, and gaps are not prioritized. Do not rely on it for production databases. See
> [Experimental dialects](../../README.md#experimental-dialects).
>
> The CLI loads it only once your configuration accepts it with `"experimentalDriver": "duckdb"`. See
> [Experimental plugins](../../README.md#experimental-plugins).

Migration driver for DuckDB 2.0.1 database files, used with
[`@uncutsql/duckdb`](../duckdb/README.md).

It applies and rolls back migrations, and `npx uncutsql init` offers it with `@uncutsql/duckdb`.

## Targets

A target is the path of a DuckDB database file:

```sh
uncutsql apply ./app.duckdb
uncutsql apply /srv/data/app.duckdb
```

- A relative path resolves against the working directory. Symbolic links resolve to the real file.
- A Windows path with a drive letter (`C:\data\app.duckdb`) is a path.
- `:memory:`, an empty target and any `scheme:` prefix (`md:`, `s3://`, `duckdb:`) are refused
  with "expected the path of a DuckDB database file".
- `apply` creates the file when it does not exist. The process needs read and write access to the
  file and its directory, where DuckDB also writes the `.wal` file and spills temporary data to
  `<file>.tmp`. `checkpoint` needs read access only and never creates the file.

## One writer per file

DuckDB lets only one process open a database file for writing. The driver opens the file with
its own instance, never a cached one, and that file lock keeps other processes out for the whole
run.

- If another process holds the file, `apply`, `up` and `down` wait until it is released, without
  a time limit. This is any process that has the file open, an application included, not only
  another `uncutsql` run.
- A waiting run says once, on stderr: "Waiting for the DuckDB database <path>: another process
  holds it (DuckDB allows one writing process):", followed by DuckDB's message, which names the
  process ID. Press Ctrl-C to stop it: nothing is applied while it waits. To bound a run, use your
  CI job's timeout.
- Any other failure to open the file fails at once.
- Runs on the same file within one process wait for each other.
- **Limit:** no other code in the driver's process may hold the file open during a run. A second
  DuckDB instance on the same file in one process is an independent database, so it voids the
  lock and the drop guards. The `uncutsql` CLI runs in its own process.

The driver opens every file with extension autoloading and autoinstalling disabled, external
access disabled (so `ATTACH`, `COPY` and file readers fail) and
`preserve_identifier_case = 'preserve_case'`. It refuses an engine other than DuckDB 2.0.1 with
"@uncutsql/duckdb targets DuckDB 2.0.1".

## Applying migrations

Each migration file runs in one transaction. Its statements are checked before anything runs:
only the statements a generated migration contains are accepted. A failing statement rolls back
the whole file; earlier files stay applied, and the error names the migration, the statement
number and the files already committed.

The applied history lives in `main."__uncutsql_migrations"`, created by the first migration.
Names starting with `__uncutsql_` are reserved.

Before each file, the driver compares the database with the state the last migration recorded
and refuses a difference:

- a structural change is reported by the schema verification;
- a change only in an expression, a default or a view's text fails with "Database catalog differs
  from the last applied migration: <entries>".

A database with tables, views or schemas but no history is refused: "Refusing to apply to a
nonempty database without migration history; apply to an empty database (adopt is not available
for DuckDB)".

`rollback` runs the latest migration's down script in one transaction and removes its history
row.

**Not supported yet:** `adopt` (existing databases), `compact` and `extract`.

## Use as a library

```ts
import { Effect } from "effect";

import { executor } from "@uncutsql/duckdb-driver";

const result = await Effect.runPromise(
  executor.apply("./app.duckdb", migrations, desiredModel, verifySchema),
);
const checkpoint = await Effect.runPromise(executor.checkpoint("./app.duckdb"));
```

`checkpoint`, `apply` and `rollback` take
`ExecutionOptions` (from `@uncutsql/core`) as their last argument: `onLockWait` receives the wait
message instead of stderr, once per call. Interrupting the effect (for example with
`Effect.timeout`) ends the wait with nothing applied.

`checkScript` and `splitScript` check and split a script without running it, and `parseTarget`
resolves a target. Failures are `DuckdbExecutionError`s, with `migrationId`, `statementNumber`
and `appliedIds` when they apply.
