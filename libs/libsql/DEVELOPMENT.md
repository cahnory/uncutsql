# @uncutsql/libsql — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For usage, see the [README](README.md).

**Scope.** libSQL 0.9.30 (SQLite 3.45.1), composed over `@uncutsql/sqlite`'s public exports as
decided in [ADR 0017](../../docs/adr/0017-libsql-target.md). Dependencies: `@uncutsql/codec`,
`@uncutsql/core`, `@uncutsql/sqlite` and `effect`; no libSQL client and no driver (`libsql` is a
devDependency of the [native tests](#native-testing) only).
`libs/sqlite` and `libs/sqlite-driver` never name libSQL or Turso (boundary gate below).

## Progress at a glance

**Checked means implemented within the stated limits.** The checklist follows the slices of
[ADR 0017, Decision 9](../../docs/adr/0017-libsql-target.md#decision-9--implementation-slices).

- [x] 1. Table-option hook and the libSQL grammar: DIA-13-2, the `tableOptions` hook in
      `libs/sqlite` ([SQLite notes](../sqlite/DEVELOPMENT.md#table-options-hook)); DIA-13-3, this
      package's [grammar](#grammar), boundaries and [conformance](#testing).
- [x] 2. Native harness and probes: DIA-13-4, `libsql` 0.5.29 as a devDependency,
      `UNCUTSQL_LIBSQL=off`, the probes of Decision 6 and the differential check of SQLite's
      parser inputs ([native testing](#native-testing)).
- [x] 3. Model, lowering and semantics: DIA-13-5, `sqliteModel(profile)` and the `model` and
      `grammar` fields of `sqliteLowering` ([SQLite notes](../sqlite/DEVELOPMENT.md#model-profile)),
      and this package's [model, lowering and semantics](#model-lowering-and-semantics).
- [ ] 4. Executor seam: `sqliteExecutor(profile)` in `libs/sqlite-driver`.
- [ ] 5. `@uncutsql/libsql-driver`.
- [ ] 6. CLI, demo and closure.

## Grammar

`src/grammar.ts` builds `libsqlGrammar()` by calling `sqliteGrammar` with three hooks; it copies
no SQLite rule. The record type is `SqliteGrammar` with the option type
`LibsqlTableOption = TableOption | "RANDOM ROWID"` (exported as `LibsqlGrammar`), so the AST is
SQLite's. Each call builds an independent grammar; `grammar` is the default instance, and
`schema`, `createTable` and `expression` are its fields.

| Hook                 | libSQL value                                                                                                             | ADR 0017 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------- |
| `tableOptions`       | SQLite's, then `RANDOM ROWID`                                                                                            | L4       |
| `primaryExpressions` | `NumericLiteral` refuses a value containing `_`; `RaiseExpression` refuses a message that is not a name (below)          | L9       |
| `columnConstraints`  | `Default` refuses a `NumericLiteral`, or a signed one, containing `_` (bare `DEFAULT` reads them without the expression) | L9       |

**Refusals.** `refusing(codec, refused, message)` wraps a member with `transformEffect`. The
mapping sees only the value, so the wrapped codec is built per read with the cursor where the form
starts: the parse error is committed, at that offset, with `digitSeparatorMessage` or
`raiseMessageMessage` as its expected text, both naming libSQL 0.9.30 (SQLite 3.45.1). The encoder
refuses the same values with an `EncodeError`, so an AST read by SQLite's grammar cannot be
written as libSQL.

**RAISE messages.** SQLite 3.45.1 reads `RAISE(action, nm)`, where `nm` is a string or a name
token used as the message text. The refusal accepts a `StringLiteral`, a one-part
`ColumnReference` (`"err"`, `err`, `[err]`, `abort`) and a `KeywordLiteral` (`CURRENT_TIME`,
`TRUE`), all of which libSQL runs; the differential check found the name case (DIA-13-4). Changed
message: `raiseMessageMessage` now reads "a string literal or a name as the RAISE message".

**Limits.** Parentheses are not in the AST, so `RAISE(ABORT, ('x'))` is read as a string literal
message and written as `RAISE(ABORT, 'x')`; libSQL refuses the parenthesized text but accepts the
written one. Removing both refusals is the
pin move to libSQL's `0.10` line (ADR 0017 Decision 1).

## Model, lowering and semantics

ADR 0017 Decision 4. `src/model.ts`: `sqliteModel({ grammar, statementRule, tableOptions })` with
SQLite's options plus `"RANDOM ROWID": "sqlite:RANDOM ROWID"`, and `libsqlDiagnostics`
(`src/diagnostics.ts`) as its [statement rule](../sqlite/DEVELOPMENT.md#model-profile).
`lowerMigration` and `encodeMigration` are `sqliteLowering({ grammar, model })`'s: every script
field at SQLite's default (L10).

- **Diagnostics** (codes in the README): from the probes (`tests/native/probes.test.ts`, L4, L6,
  L7) and a probe run for DIA-13-5 on the pinned engine: parameter keys and words compare in any
  case; `'metric = cosine'` and `'insert_l= 5'` are refused; `'search_l=1.5'`, `'alpha=1e1'` and
  `'max_neighbors=0x10'` are accepted, so numbers are checked by form only; `COLLATE` on the
  key part is refused; a qualified column is refused ("the "." operator prohibited");
  `libsql_vector_idx()` without arguments crashes the engine (exit 139). A user table named
  `<index>_shadow` (any case) or `libsql_vector_meta_shadow` makes creation fail; an index named
  `<index>_shadow_idx` and a trigger named `<index>_shadow` do not, but the first is refused
  anyway (ADR 0017 Decision 2) and triggers are not checked.
- **Formatting.** The formatter quotes the function name (`"libsql_vector_idx"("e", …)`); the
  engine recognizes it (native lowering test).
- **Semantics** (`src/semantics.ts`): SQLite's resolution, then `declared` set to `binary` for
  columns whose model `dataType` matches `isVectorType` (`src/vector.ts`). Possible values,
  enforcement, diagnostics and views stay SQLite's.
- **Dialect record** (`src/dialect.ts`): `name: "libsql"`, `parse`/`format` from the default
  `libsqlGrammar()` instance's `schema`, SQLite's `combineSchemas`, `supportsDropGuards: true`,
  no `languageService`.
- **Typing.** `SqliteModel<LibsqlTableOption>` types the model; the lowering's `MigrationPlan`
  keeps SQLite's option type, so a plan's `CreateTable.options` may hold `"RANDOM ROWID"` at run
  time.

## Static replay (ADR 0036, S4-2)

- [x] libSQL's scripts replay through its `parse` and `toDatabaseSchema`; `RANDOM ROWID` and
      vector types are carried by SQLite's ADD COLUMN, rebuild and rename effects.
      `notReplayableYet` is empty and no libSQL normal form is needed (H9).
- [x] libSQL's rules run on each applied statement against the structure at that point: a vector
      index reads the table as it then is, ADD COLUMN checks the added column, and a dropped
      vector index reserves no name.
- [ ] Not checked natively: whether libSQL refuses a table rename to a shadow name (replay does).

Changed diagnostics: libSQL's carry `statement` (and `document`), are reported with SQLite's
instead of only after SQLite's model succeeds, and `ReservedVectorName` on an object declared
before its vector index is reported at the `CREATE INDEX`. Breaking change:
`libsqlDiagnostics` is now a `SqliteStatementRule` (was `(statements, side)`).

## Testing

- `tests/replay.test.ts`: generated ADD COLUMN, rebuild and rename scripts over `RANDOM ROWID`
  and vector columns replay to the target model; the rules over `DROP` and `ALTER TABLE`.
- `tests/native/replay.test.ts`: the replayed structure equals that of the declarations libSQL
  stores after running the files.
- `tests/model.test.ts`: `modelConformance("libSQL", …)` over SQLite's `schemas` and the libSQL
  fixtures (`RANDOM ROWID`, vector columns and indexes); the dialect record; `captureIsolation`
  of SQLite's default model and creation scripts, taken before the libSQL model loads.
- `tests/diagnostics.test.ts`: one test per rule, with the accepted forms.
- `tests/semantics.test.ts`: vector columns declare `binary`; everything else equals SQLite's.
- `tests/native/lowering.test.ts`: a `RANDOM ROWID` add and remove executed on libSQL, keeping
  explicit rowids (including 7,000,000,000); a vector-indexed table rebuilt, then answering
  `vector_top_k`, and its index dropped with the shadow objects.
- `tests/conformance.test.ts`: `captureIsolation` of SQLite's `schema` output over
  `@uncutsql/sqlite/conformance`'s `schemas` and the libSQL inputs, taken before the libSQL grammar
  loads; `grammarConformance("libSQL", …)` over SQLite's `sqliteCorpus` extended with libSQL inputs
  for table options, numeric literals, `RAISE` and `DEFAULT`; `assertIndependent` over `grammar`,
  a second `libsqlGrammar()` and SQLite's `grammar`.
- `tests/grammar.test.ts`: `RANDOM ROWID` (case, spacing, order with `STRICT`, schema, SQLite's
  refusal), and each refusal on decode (committed, offset, message) and on encode.
- `tests/package.test.ts`: dependencies, exports and the test glob.
- `tests/native/`: see [Native testing](#native-testing).

## Native testing

`libsql` **0.5.29** is an exact devDependency (ADR 0017 Decision 6). Its native code comes from
the `@libsql/<os>-<cpu>` optional dependency; the package has no install script (its scripts are
`prepack`, `build` and the like), the lockfile marks no entry `requiresBuild`, and `pnpm add`
reported no ignored build, so `pnpm-workspace.yaml` has no `allowBuilds` entry for it.

- `tests/native/engine.ts`, exported in development only as `@uncutsql/libsql/native-testing`:
  `nativeEngine()` with `withMemory` (a fresh `:memory:` database per check), `withFile` (a file
  in a fresh `mkdtemp` directory, removed afterward) and `bindings()`. `UNCUTSQL_LIBSQL=off` skips
  the native tests with its reason; another value is a configuration error; bindings that fail to
  load fail the run with the `pnpm install` remedy.
- `tests/native/probes.test.ts`: L2 and L4–L11 of ADR 0017 as assertions (version and source id,
  `RANDOM ROWID`, `ALTER COLUMN`, vector types and indexes with their shadow objects, refused wasm
  functions and `BEGIN CONCURRENT`, the post-3.45.1 SQLite forms, SQLite's migration script from
  the SQLite lowering, and the JS API quirks).
- `tests/native/differential.test.ts`: every accepted input of `sqliteCorpus` (each rule has a
  wrapper into an executable statement) and of `libs/sqlite/tests/fixtures` (schema, CREATE TABLE,
  expression and `previous/` fragments) runs on node:sqlite and on libSQL, on a database with
  context tables or, failing that, an empty one. Where node:sqlite runs it and libSQL does not,
  the libSQL grammar must refuse it (`expectedDivergences`, empty today); and the libSQL grammar
  must not refuse an input that libSQL runs.

The native tests run with `pnpm check:test` (`tests/*.test.ts tests/native/*.test.ts`).

**Boundaries** (`scripts/check-codegen-boundaries.ts`): `libsql` may depend on `codec`,
`conformance` (tests only), `core` and `sqlite`; its `src/` imports no driver (`libsql`,
`@libsql/*`, …). A gate fails when a file under `src/` or `tests/` of `libs/sqlite` or
`libs/sqlite-driver` matches `/libsql|turso/i`.

**Type cost.** `npx tsc --noEmit -p tsconfig.json --extendedDiagnostics` in `libs/libsql`
(src and tests): 71,144 instantiations, 31,643 types, check time 0.65 s (DIA-13-4; 69,844 after
DIA-13-3).
