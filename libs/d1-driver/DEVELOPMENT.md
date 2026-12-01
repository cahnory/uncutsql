# @uncutsql/d1-driver — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For usage, see the [README](README.md).

**Scope.** Executes D1 scripts, as decided in
[ADR 0016](../../docs/adr-0016-cloudflare-d1-target.md) Decisions 4 and 6. Dependencies:
`@uncutsql/core`, `@uncutsql/d1`, `@uncutsql/sqlite` (`./tokens`) and `effect`; `miniflare` is an
optional peer dependency, imported only for local targets. No other driver, no Wrangler.

## Progress at a glance

**Checked means implemented within the stated limits.** The checklist follows the slices of
[ADR 0016, Decision 9](../../docs/adr-0016-cloudflare-d1-target.md#decision-9--implementation-slices).

- [x] 4. DIA-12-5: package, [targets](#targets), [local transport](#transport),
      [splitter](#statement-splitter) and [local harness and probes](#testing).
- [ ] 5. Apply, rollback and checkpoint; `migrationConformance` and rebuild acceptance on local D1.
- [ ] 6. Remote transport (`d1://`) and the remote probe subset.
- [ ] 7. CLI entry, demo and closure.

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

## Testing

`pnpm --filter @uncutsql/d1-driver check:test` runs `tests/*.test.ts` and
`tests/native/*.test.ts`:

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
- `tests/native/transport.test.ts`: a `d1-local://` target in a temporary working directory runs a
  split script, the file lands where Wrangler looks, and a second Miniflare sees the data; a failing
  batch changes nothing.

**Install.** `workerd` (from `miniflare`) runs from its platform package without its postinstall
script under pnpm 12; `pnpm-workspace.yaml` denies the script (`workerd: false`), because pnpm fails
the install on an unlisted build script.
