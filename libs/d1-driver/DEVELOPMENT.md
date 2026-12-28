# @uncutsql/d1-driver — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For usage, see the [README](README.md).

**Scope.** Executes D1 scripts, as decided in
[ADR 0016](../../docs/adr/0016-cloudflare-d1-target.md) Decisions 4 and 6. Dependencies:
`@uncutsql/core`, `@uncutsql/d1`, `@uncutsql/sqlite` (`./tokens`) and `effect`; `miniflare` is an
optional peer dependency, imported only for local targets. No other driver, no Wrangler.

## Progress at a glance

**Checked means implemented within the stated limits.** The checklist follows the slices of
[ADR 0016, Decision 9](../../docs/adr/0016-cloudflare-d1-target.md#decision-9--implementation-slices).

- [x] 4. DIA-12-5: package, [targets](#targets), [local transport](#transport),
      [splitter](#statement-splitter) and [local harness and probes](#testing).
- [x] 5. DIA-12-6: the [executor](#executor) (`apply`, `rollback`, `checkpoint`, `extract`),
      `migrationConformance` and rebuild acceptance on local D1.
- [x] 6. DIA-12-7: the [remote transport](#remote-transport) (`d1://`) and the
      [opt-in remote suite](#remote-suite); the remote run itself is pending an operator.
- [x] 7. DIA-12-8: the CLI's official-plugins entry, [`adopt`](#adoption), and the demo sequence
      on local D1 (`apps/demo/tests/d1.test.ts`).

## Targets

`src/target.ts`: `parseTarget(target, cwd = process.cwd())` returns a `D1LocalTarget`
(`databaseId`, absolute `persist`) or a `D1RemoteTarget` (`accountId`, `databaseId`); anything
else fails with `D1ExecutionError`. Ids are percent-decoded and may not contain `/`, `?`, `#` or
whitespace. `persist` is the only query parameter of `d1-local://`, at most once and non-empty;
`d1://` takes none. `redactTarget` is the identity.

**Wrangler's local layout** (checked against Wrangler 4.169.1's bundle and the Miniflare 5 beta it
bundles, `5.20261127.1-beta`):

- Wrangler persists in `<directory of the Wrangler configuration>/.wrangler/state` (or
  `--persist-to <dir>`), adds `v3`, and gives Miniflare `<root>/v3/d1` as the D1 directory, for
  `wrangler dev` and `wrangler d1 execute --local` alike.
- The local id of a binding is `preview_database_id ?? database_id` (the binding name when both
  are missing).
- Miniflare 4 and 5 store a database as `<d1>/miniflare-D1DatabaseObject/<id>.sqlite`, where
  `<id>` is the Durable Object id of the database id in the namespace `miniflare-D1DatabaseObject`.

So the ADR's default `.wrangler/state/v3/d1` holds when UncutSQL runs from the configuration's
directory, and the target must use the preview id when one is set. `tests/native/transport.test.ts`
checks the file location.

## Transport

`src/transport.ts`, internal: `D1Transport` is `batch(statements) → D1StatementResult[]`
(`changes`, `rows`) plus `close()`; a batch is one transaction (D1-4).

- `bindingTransport(binding, dispose)` runs a batch through a Worker `D1Database` binding
  (`binding.batch(statements.map(prepare))`); an empty batch sends nothing.
- `openMiniflare({ databaseId, persist }, load?, options?)` imports `miniflare` dynamically, starts
  it with one D1 binding (`d1Persist: persist`, `false` for in memory) and returns the binding and
  `dispose`. A missing module (`ERR_MODULE_NOT_FOUND`) gives "Install miniflare to use d1-local
  targets"; any other load failure appends its cause.
- `localTransport(target)` is the transport of a `d1-local://` target.

`miniflare`'s types come from `@cloudflare/workers-types`, which is not installed: the module
and the binding are typed structurally (`MiniflareModule`, `D1Binding`).

### Remote transport

`src/remote.ts`, internal: `remoteTransport(target, { env?, fetch?, timeoutMs? })` reads
`CLOUDFLARE_API_TOKEN` from `env` (default `process.env`) when the target is opened and fails with
`missingToken` when it is unset or blank. A batch is one `POST
https://api.cloudflare.com/client/v4/accounts/<account_id>/d1/database/<database_id>/query` (ids
percent-encoded), `authorization: Bearer <token>`, body `{ batch: [{ sql }, { sql, params }] }`
(parameters as JSON values), with `AbortSignal.timeout(timeoutMs)` (90 s by default; D1 stops a
request after 30 s). A success is `success: true` and one `result` entry per statement
(`results` rows, `meta.changes`). Every message has the token replaced by
`[CLOUDFLARE_API_TOKEN]`.

| Answer                                      | Message                                                                        |
| ------------------------------------------- | ------------------------------------------------------------------------------ |
| HTTP 401, 403                               | Cloudflare refused the token; use a token with `D1 Write` on the account       |
| HTTP 404                                    | Database not found in the account; check the target                            |
| HTTP 413                                    | Request too big (the executor adds the size remedy)                            |
| HTTP 429                                    | Rate limit; wait and run again                                                 |
| Other non-2xx, or `success: false`          | `D1 refused the request (HTTP n: <API messages>)`; the executor maps D1's text |
| 5xx without API messages, timeout, no fetch | `… so its outcome is unknown`                                                  |
| 2xx with a malformed or short `result`      | Unexpected response                                                            |

`batchFailure` turns "its outcome is unknown" into `Migration N may have been applied: … Run the
command again`: the next run's read request finds the history row if the batch committed.
`targetOpener(options)` builds the executor's `OpenTarget`; `openTarget` is `targetOpener()`.

## Statement splitter

`src/script.ts`: `splitScript(script, schema = [])`. An in-memory `node:sqlite` database (foreign
keys off) mirrors the schema: `schema` holds the `sql` of existing `sqlite_schema` rows, needed when
the script references existing objects. From each offset after `skipSqliteTrivia`, SQLite prepares
the rest of the script; `sourceSQL` is the statement, ending at its `;`. A last statement without
`;` loses its trailing comments (the shortest prefix SQLite still reads whole). Comment-only
segments give nothing. Statements whose authorizer actions change the schema run on the mirror so
later statements prepare; others are only prepared.

The authorizer records the first refusal and the statement then fails with
`Refused statement: <reason>\n  <statement>` (`D1ExecutionError.statement` holds it):

| Authorizer action                                                                                                                            | Reason              |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `SQLITE_TRANSACTION`, `SQLITE_SAVEPOINT`                                                                                                     | transaction control |
| `SQLITE_ATTACH`, `SQLITE_DETACH`                                                                                                             | ATTACH and DETACH   |
| `SQLITE_PRAGMA`, or a read of `pragma_<name>`, other than the two allowed                                                                    | PRAGMA `<name>`     |
| `SQLITE_CREATE_TEMP_*`, `SQLITE_DROP_TEMP_*`, or a write in `temp` other than to `sqlite_temp_master` (which `ALTER TABLE … RENAME` updates) | temp objects        |

Reads of `temp.sqlite_schema`, used by the D1 scripts' guards, pass (and D1 accepts them, D1-9).
A statement SQLite cannot read fails with `SQLite cannot read the statement: <cause>` and its text
up to the next `;` or line end.

## Executor

`src/executor.ts`: `executor` is `makeExecutor(openTarget)`; `openTarget` opens a `d1-local://`
or `d1://` transport per operation. `makeExecutor(open)`
lets the tests share one in-memory D1 between operations. `dialect` is `"d1"`; no `compact`
(ADR 0016 Decision 4).

The history is `main."__uncutsql_migrations"`, with the SQLite driver's columns and checks, and
`dialect = 'd1'`. Reserved names: the history and `__uncutsql_apply_guard`; a desired model outside
`main` is refused.

**Per migration** ([ADR 0016 Decision 5](../../docs/adr/0016-cloudflare-d1-target.md#decision-5--history-verification-and-resumption-without-spanning-transactions)):

1. **Read.** `sqlite_schema` (`main`, without `sqlite_…`, `_cf_…` in any case, and the history),
   ordered ordinary tables, virtual tables (`rootpage = 0`, in creation order), views, indexes,
   triggers, the others by name. The shadow tables of virtual tables are then left out
   (`withoutShadows`): the reserved names of each module tell which tables to read the virtual
   tables without, and a table is dropped only if `createdShadowTables` names it. No
   `pragma_table_list`, so the same code reads D1's rows and the replay's, with no extra request.
   A batch cannot read a missing table, so
   a first batch reads `sqlite_schema` alone; when the history exists, a second batch reads
   `sqlite_schema`, `pragma_table_xinfo` of the history and its last one (two for rollback) rows.
   Then `continuesRun`, the refusal of a nonempty database without history, the live model
   (SQLite's grammar, `toDatabaseSchema`) and the `"applied"` verification.
2. **Replay.** `splitScript(sql, live SQL)`, then the live SQL and the statements on an in-memory
   `node:sqlite` database with foreign keys on; its decoded schema is the snapshot. At the last
   migration it is verified against `desired`; a rollback verifies it against the previous snapshot
   (`"applied"`). A statement failing there (`Replay migration N: …`) is never sent.
3. **Write batch:** `CREATE TABLE IF NOT EXISTS` history (only when it did not exist at the read);
   `CREATE TABLE main."__uncutsql_apply_guard" (tip … CONSTRAINT uncutsql_history_tip_moved CHECK
   (tip = 0), violations … CONSTRAINT uncutsql_foreign_key_violations CHECK (violations = 0),
   schema …)` (`schema` serves [adoption](#adoption)); the
   tip guard (`tip` is 0 when the last history row's `id || ' ' || sha256` `IS` the value read, or
   `NULL` for an empty history); the statements; `count(*)` of
   `pragma_foreign_key_check(NULL, 'main')` into `violations`; the history insert (or, for a
   rollback, the delete) with bound parameters; the guard table's drop.
4. **Read-back.** Step 1 again; a difference from the snapshot fails with `Migration N committed,
   but the live schema differs from the replayed model: <objects>`. The read-back is the next
   migration's read.

**Errors.** `D1ExecutionError` carries `migrationId` and `appliedIds` as the SQLite driver's error
does, and its message appends "migrations … were committed before this failure". `batchFailure(id,
cause)` writes `Migration N was not applied: …` from D1's message:

| D1's message                                                       | Report                                    |
| ------------------------------------------------------------------ | ----------------------------------------- |
| `its outcome is unknown` (remote transport)                        | "may have been applied": run again        |
| `uncutsql_history_tip_moved`                                       | history changed after the read: run again |
| `uncutsql_foreign_key_violations`, `FOREIGN KEY constraint failed` | foreign-key violations                    |
| `SQLITE_TOOBIG`, `too big`                                         | 2 MB row / 100,000-byte statement: split  |
| `timeout`, `timed out`, `took too long`                            | 30-second limit: split the migration      |
| `not authorized`, `SQLITE_AUTH`                                    | refused operation or function: replace it |
| anything else                                                      | D1's message                              |

**Transport parameters.** A batch statement is a string or `{ sql, params }` (`prepare(sql).bind(...)`),
so the snapshot JSON does not count toward the statement limit.

### Adoption

`adopt` fits the protocol above (ADR 0016 Decision 4 left it to slice 7), so it is implemented:

1. **Replay.** The prefix's positions and checksums are checked as in the SQLite driver; each
   migration is split with `splitScript` and run on one in-memory `node:sqlite` database with
   foreign keys on, followed by `PRAGMA foreign_key_check`. Each decoded schema is that
   migration's snapshot; the tip's is verified against `desired` when the CLI passes it.
2. **Read.** One `sqlite_schema` read. A history or guard name in any case fails with "Database
   already contains migration history or a reserved object"; the live model is verified against
   the tip's snapshot. The model leaves out shadow tables; the name check and the guard's
   fingerprint cover the unfiltered rows.
3. **Write batch:** `CREATE TABLE` history (without `IF NOT EXISTS`, so a concurrent creation
   fails the batch); the guard table, whose `schema … CONSTRAINT uncutsql_schema_changed CHECK
   (schema = 0)` column receives 0 only when the `main` objects (as read in step 2, without the
   history and the guard) still concatenate to the value read; one history row per prefix
   migration (`baselineCheckpoint ?? sha256`, the snapshot); the guard's drop.
4. **Read-back.** The history tip must be the prefix's last migration and the live model its
   snapshot, or "Adoption committed, but the live history or schema differs from the replayed
   prefix".

`adoptFailure(cause)`: an unknown remote outcome reports "may have been adopted"; the schema guard
or `already exists` reports "its schema or history changed after it was read … Run the command
again"; anything else "The database was not adopted: <D1's message>". The refusal of a nonempty
database without history points to `adopt <database> <migration-number>`.

## Testing

`pnpm --filter @uncutsql/d1-driver test` runs `tests/*.test.ts`, `tests/native/*.test.ts`
and `tests/remote/*.test.ts` (skipped without its variables). No check needs the network:

- `tests/package.test.ts`: dependencies, the exact `miniflare` pin, exports, no static import of
  `miniflare`.
- `tests/target.test.ts`: target forms, defaults, malformed targets, `redactTarget`, the missing
  `miniflare` remedy (injected loader).
- `tests/script.test.ts`: trivia, comment-only segments, strings and triggers, the schema mirror
  (the D1-17 closure sequence), allowed pragmas, every refusal and unreadable statements.
- `tests/native/harness.ts`: Miniflare in-process, a fresh in-memory D1 (random id) per check, the
  runtime's stdout and stderr captured. `UNCUTSQL_D1=off` skips with its reason; another start
  failure fails the check with the remedy (run `pnpm install`, or set `UNCUTSQL_D1=off`).
- `tests/native/probes.test.ts`: the pin, then the local facts D1-1, D1-3, D1-4, D1-5, D1-7 to
  D1-12 and D1-15 to D1-17 of ADR 0016 (D1-2, D1-6, D1-13 and D1-14 are documentation or remote
  facts). D1-16 runs the four `ON DELETE` actions with and without `defer_foreign_keys`; D1-17 the
  closure for `CASCADE`, `SET NULL` and `NO ACTION`, parent/child and self-referencing.
- `tests/executor.test.ts`: the messages of failed write batches.
- `tests/native/executor.test.ts`: `migrationConformance("D1", …)` over
  `@uncutsql/sqlite/conformance`, each fixture on a fresh in-memory D1 shared through
  `makeExecutor`; the rebuild acceptance (child, parent with `CASCADE`, `SET NULL` and `NO ACTION`
  children holding rows, grandchild, self-reference; rows and acting links preserved) and the
  `ForeignKeyCycle` refusal; two appliers held until both read the tip, exactly one failing on the
  tip guard; history, checkpoint, extract, rollback; drift; a nonempty database without history; a
  read-back divergence; replay and foreign-key-guard refusals; a statement over the size limit;
  adoption (a mismatched prefix refused, history written, a second adoption refused, `apply`
  continuing with rows kept), an adoption failing on the schema guard without writing, and an
  invalid prefix refused; the exported executor on a `d1-local://` directory.
- `apps/demo/tests/d1.test.ts` (CLI end to end on a temporary `d1-local://` directory, skipped
  under `UNCUTSQL_D1=off`): `generate`, `apply`, the rebuild of a referenced table with child rows,
  `down`/`up`, `adopt`, the `compact` refusal and `codegen`.
- `tests/native/transport.test.ts`: a `d1-local://` target in a temporary working directory runs a
  split script, the file lands where Wrangler looks, and a second Miniflare sees the data; a failing
  batch changes nothing.
- `tests/fake-d1.ts`: a recorded fake `fetch` of `/query`. It records requests, checks the bearer
  token, and runs each batch as one transaction on an in-memory `node:sqlite` database per database
  id (foreign keys on), answering in the API's shape (`errors`, `result`, `success`; code 7500 on a
  failing statement).
- `tests/remote.test.ts`: the request (URL, method, headers, body), results, an empty batch, a
  failing batch changing nothing, the missing token, HTTP 401/403/404/413/429/500/502, timeout and
  unreachable API, malformed answers, the token absent from every message (the fake echoes it);
  `migrationConformance("D1 over the REST transport", …)` and apply, checkpoint, extract and a
  refused migration through `targetOpener`; the remote suite's skip rule.
- Virtual tables: `tests/remote.test.ts` (no Miniflare) applies, re-applies, extracts, adopts,
  rolls back and drops an FTS5 table, keeps user tables that resemble its shadows, and refuses a
  virtual table without history or outside what `desired` may hold; `tests/native/executor.test.ts`
  runs apply, re-apply, extract, adopt, roll back and drop for one FTS5 table on local D1.

### Remote suite

`tests/remote/remote.test.ts` settles the **(H)** facts of ADR 0016 on a real D1. It runs only when
both variables are set, against a **disposable** database: every check drops all its tables and
views before and after.

```sh
UNCUTSQL_D1_REMOTE=d1://<account_id>/<database_id> CLOUDFLARE_API_TOKEN=<token> \
  pnpm --filter @uncutsql/d1-driver check:remote
```

The token needs `D1 Write`; create the database with `wrangler d1 create <name>`. Checks: a failing
REST batch leaves nothing (D1-6; if it fails, a REST batch is not atomic and the executor's protocol
does not hold); `null`, integer and text parameters; a 2,000-statement batch; a query stopped by
D1's 30-second limit, its message mapped to the remedy (its text and duration are printed as
diagnostics); 57 function, pragma and statement probes with the same outcome (ok, not authorized,
no such function, transaction refused, other error) as on local D1, plus equal
`pragma_function_list` and `pragma_module_list` rows (D1-12, D1-13; needs local D1 too); then
`migrationConformance("D1 remote", …)` through the exported executor. Results amend ADR 0016.

**Install.** `workerd` (from `miniflare`) runs from its platform package without its postinstall
script under pnpm 12; `pnpm-workspace.yaml` denies the script (`workerd: false`), because pnpm fails
the install on an unlisted build script.
