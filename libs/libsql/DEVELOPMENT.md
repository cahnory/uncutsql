# @uncutsql/libsql — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For usage, see the [README](README.md).

**Scope.** libSQL 0.9.30 (SQLite 3.45.1), composed over `@uncutsql/sqlite`'s public exports as
decided in [ADR 0017](../../docs/adr-0017-libsql-target.md). Dependencies: `@uncutsql/codec`,
`@uncutsql/core`, `@uncutsql/sqlite` and `effect`; no libSQL client and no driver.
`libs/sqlite` and `libs/sqlite-driver` never name libSQL or Turso (boundary gate below).

## Progress at a glance

**Checked means implemented within the stated limits.** The checklist follows the slices of
[ADR 0017, Decision 9](../../docs/adr-0017-libsql-target.md#decision-9--implementation-slices).

- [x] 1. Table-option hook and the libSQL grammar: DIA-13-2, the `tableOptions` hook in
      `libs/sqlite` ([SQLite notes](../sqlite/DEVELOPMENT.md#table-options-hook)); DIA-13-3, this
      package's [grammar](#grammar), boundaries and [conformance](#testing).
- [ ] 2. Native harness and probes: `libsql` 0.5.29 as a devDependency, `UNCUTSQL_LIBSQL=off`,
      the probes of Decision 6 and the differential check of SQLite's parser inputs.
- [ ] 3. Model, lowering and semantics: `sqliteModel(profile)`, the libSQL model, its
      diagnostics, the semantic wrapper, the `dialect` record and `modelConformance`.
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
| `primaryExpressions` | `NumericLiteral` refuses a value containing `_`; `RaiseExpression` refuses a message that is not a `StringLiteral`       | L9       |
| `columnConstraints`  | `Default` refuses a `NumericLiteral`, or a signed one, containing `_` (bare `DEFAULT` reads them without the expression) | L9       |

**Refusals.** `refusing(codec, refused, message)` wraps a member with `transformEffect`. The
mapping sees only the value, so the wrapped codec is built per read with the cursor where the form
starts: the parse error is committed, at that offset, with `digitSeparatorMessage` or
`raiseMessageMessage` as its expected text, both naming libSQL 0.9.30 (SQLite 3.45.1). The encoder
refuses the same values with an `EncodeError`, so an AST read by SQLite's grammar cannot be
written as libSQL.

**Limits.** Parentheses are not in the AST, so `RAISE(ABORT, ('x'))` is read as a string literal
message and written as `RAISE(ABORT, 'x')`, which libSQL accepts. Removing both refusals is the
pin move to libSQL's `0.10` line (ADR 0017 Decision 1).

## Testing

- `tests/conformance.test.ts`: `captureIsolation` of SQLite's `schema` output over
  `@uncutsql/sqlite/conformance`'s `schemas` and the libSQL inputs, taken before the libSQL grammar
  loads; `grammarConformance("libSQL", …)` over SQLite's `sqliteCorpus` extended with libSQL inputs
  for table options, numeric literals, `RAISE` and `DEFAULT`; `assertIndependent` over `grammar`,
  a second `libsqlGrammar()` and SQLite's `grammar`.
- `tests/grammar.test.ts`: `RANDOM ROWID` (case, spacing, order with `STRICT`, schema, SQLite's
  refusal), and each refusal on decode (committed, offset, message) and on encode.
- `tests/package.test.ts`: dependencies and exports.

**Boundaries** (`scripts/check-codegen-boundaries.ts`): `libsql` may depend on `codec`,
`conformance` (tests only), `core` and `sqlite`; its `src/` imports no driver (`libsql`,
`@libsql/*`, …). A gate fails when a file under `src/` or `tests/` of `libs/sqlite` or
`libs/sqlite-driver` matches `/libsql|turso/i`.

**Type cost.** `npx tsc --noEmit -p tsconfig.json --extendedDiagnostics` in `libs/libsql`
(src and tests): 69,844 instantiations, 30,425 types, check time 0.63 s.
