# @uncutsql/libsql-driver — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For usage, see the [README](README.md).

**Scope.** Executes libSQL scripts on local files, as decided in
[ADR 0017](../../docs/adr/0017-libsql-target.md) Decision 5. Dependencies: `@uncutsql/core`,
`@uncutsql/libsql`, `@uncutsql/sqlite` (`./tokens`), `@uncutsql/sqlite-driver`, `effect` and
`libsql` `0.5.29` exactly. No other driver, no `@libsql/client`.

## Executor

`src/index.ts`: `executor = sqliteExecutor(libsqlProfile)` from `@uncutsql/sqlite-driver`, so the
whole migration protocol (history, verification, checkpoint, rollback, adopt, extract, compact)
is the SQLite driver's. Each operation refuses a remote target first, then maps
`SqliteExecutionError` to `LibsqlExecutionError` with the same `message`, `appliedIds` and
`migrationId`. `applyMigrations` and `rollbackMigration` are `executor.apply` and
`executor.rollback`. `compact` replays on two libSQL `:memory:` databases.

## Profile

`src/profile.ts`, `libsqlProfile`:

| Field             | Implementation                                                                                                                                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connector`       | `new Database(target, { timeout: 5000 })`. Remote targets (`isRemoteTarget`) fail with `remoteTargetMessage`. `"read"` requires an existing file instead of the `readonly` option, which does not prevent writes (L11). Rows are read `raw` and keyed by column name: object rows carry an extra `_metadata` field. |
| `runScriptBody`   | `src/script.ts`, below.                                                                                                                                                                                                                                                                                             |
| `dialect`         | `@uncutsql/libsql`'s `dialect` (`"libsql"`).                                                                                                                                                                                                                                                                        |
| `internalObjects` | `sqliteInternalObjects`, plus `libsql_vector_meta_shadow`, and the `<index>_shadow` table and `<index>_shadow_idx` index of each index whose SQL calls `libsql_vector_idx(`, names compared ASCII-nocase.                                                                                                           |
| `checkEngine`     | `sqlite_source_id()` must equal `pinnedSourceId`; the error names both ids. The test asserts it equals `@uncutsql/libsql/native-testing`'s pin.                                                                                                                                                                     |

`close` rolls back an open transaction before `Database.close()`: a closed connection whose
statements are not yet collected stays open with its locks, so `extract`'s read transaction blocked
the next write ("database is locked").

## Script runner

`src/script.ts`. `prepare` reads only the first statement and libSQL has no `sourceSQL` (L11), so
`splitScript` of `@uncutsql/sqlite-driver` (`src/split.ts` there) splits it with `sqlite3_complete`'s state table (complete.c: SEMI, WS,
OTHER, EXPLAIN, CREATE, TEMP, TRIGGER, END), with `skipSqliteTrivia` as whitespace and comments and
`'…'`, `"…"`, `` `…` `` and `[…]` as single tokens. A statement ends where a `;` returns to the
START state, so `CREATE [TEMP] TRIGGER … BEGIN …; END;` stays whole. Text after the last `;`
that is not trivia is a last statement.

`runScriptBody` then classifies each statement by keywords (`classify`) and applies the rules and
messages of `libs/sqlite-driver/src/script.ts`:

- `PRAGMA foreign_keys` `OFF`/`0` before `BEGIN` and `ON`/`1` after `COMMIT` are accepted and not
  run; `PRAGMA foreign_key_check` runs in the body; any other pragma is refused.
- One `BEGIN` and one `COMMIT`/`END`, accepted and not run; `EXPLAIN` of either is refused.
- Outside the body, anything else is refused; in it, `ATTACH`, `DETACH`, `SAVEPOINT`, `RELEASE`
  and `ROLLBACK TO` are refused, as is any bare or quoted name equal to the history table.
- Every other statement runs alone with `run`.

Unlike the authorizer, the keyword check cannot see the schema of a qualified name; `ATTACH` is
refused and SQLite refuses it inside the driver's transaction, so only `main` and `temp` exist.
The history tip (row count, last id and its checksum) is read when the body starts and again at
`COMMIT`; a difference (for example from a trigger) fails the migration with the history-access
message.

## Testing

`pnpm test` runs `tests/*.test.ts` and `tests/native/*.test.ts`. Native tests use
`@uncutsql/libsql/native-testing` (fresh `mkdtemp` files or `:memory:`) and are skipped under
`UNCUTSQL_LIBSQL=off`; the splitter, package, remote-refusal and internal-object tests always run.

- `tests/script.test.ts`: splitting (trivia, strings and quoted names, trigger bodies, `CASE … END`
  inside a body, `trigger_log` names, unterminated bodies) and `classify`.
- `tests/native/conformance.test.ts`: `migrationConformance("libSQL", …)` over
  `@uncutsql/sqlite/conformance`'s schemas plus RANDOM ROWID and vector-index fixtures.
- `tests/native/driver.test.ts`: script-runner refusals (second envelope, stray pragmas, history
  access, savepoints, `ATTACH`, `EXPLAIN BEGIN`), the history-tip check, remote targets on every
  operation, the engine check, shadow-object filtering in drift checks and `extract`, the rebuild
  acceptance (parent with child rows, RANDOM ROWID rowids up to 7,000,000,000, `vector_top_k`
  after the rebuild and after its rollback), the SQLite driver's executor scenarios (CLI header
  lines, failed copy and retry, checksum and drift refusals, untracked databases, foreign-key
  violations, adopt), `compact` and the history dialect refused both ways.

## Roadmap

- [x] DIA-13-7 (ADR 0017 slice 5): package, profile, splitter, conformance and rebuild acceptance.
- [ ] Provider targets (`libsql://`, Turso): not yet.
