# @uncutsql/duckdb-driver

Migration driver for DuckDB 2.0.1 database files, used with
[`@uncutsql/duckdb`](../duckdb/README.md).

> **Status: in development.** The package currently provides target parsing and the script
> checks. The executor (`apply`, `rollback`, `checkpoint`) is not available yet.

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

## One writer per file

DuckDB lets only one process open a database file for writing. The driver opens the file with
its own instance, never a cached one, and that file lock keeps other processes out for the whole
run.

- If another process holds the file, the driver retries for up to 5 seconds, then fails with
  "Another process holds the DuckDB database <path> (DuckDB allows one writing process); retry
  when it has finished", followed by DuckDB's message, which names the process ID.
- Runs on the same file within one process wait for each other.
- **Limit:** no other code in the driver's process may hold the file open during a run. A second
  DuckDB instance on the same file in one process is an independent database, so it voids the
  lock and the drop guards. The `uncutsql` CLI runs in its own process.

The driver opens every file with extension autoloading and autoinstalling disabled, external
access disabled and `preserve_identifier_case = 'preserve_case'`. It refuses an engine other than
DuckDB 2.0.1 with "@uncutsql/duckdb targets DuckDB 2.0.1".

## Use as a library

```ts
import { Effect } from "effect";

import { checkScript, parseTarget } from "@uncutsql/duckdb-driver";

const path = await Effect.runPromise(parseTarget("./app.duckdb"));
const body = await Effect.runPromise(checkScript(migrationSql));
```

`checkScript` returns the statements between the script's `BEGIN` and `COMMIT` and refuses any
statement a generated migration does not contain. Failures are `DuckdbExecutionError`s, with the
statement number when one statement is at fault.
