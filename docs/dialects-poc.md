# DIA-02 rule composition proof of concept — notes

Notes for the DIA-02 change in [ADR 0002](adr/0002-multi-dialect-grammar-composition.md). The go/no-go criteria are in that ADR's "DIA-02 go/no-go criteria" section. This file records the measurements taken before the change so the after-change figures can be compared on the same machine, and the [decision gate](#dia-02-decision-gate) outcome.

## Pre-change measurements

Environment:

- Commit: `7ff3186` (`main`, before the DIA-02 change)
- Machine: Apple M1 Pro (10 logical cores), macOS Darwin 25.6.0, arm64
- Node: v24.22.3
- TypeScript: 5.9.3

### Type-check cost

Command: `npx tsc --noEmit -p tsconfig.json --extendedDiagnostics` from `libs/sqlite`.

| Metric         | Value  |
| -------------- | ------ |
| Types          | 32,858 |
| Instantiations | 62,691 |
| Check time     | 0.75 s |
| Total time     | 1.69 s |

Instantiation counts are deterministic and are the primary type-cost metric. Times are indicative.

### Runtime (reduced gate configuration)

Command: `node scripts/bench/dialect-baseline.ts --tables 25 --synthetic-runs 3 --synthetic-warmup 0` from the repository root.

Demo schema files, medians in ms (one row per file):

| Document                              | Parse median (ms) | Format median (ms) |
| ------------------------------------- | ----------------: | -----------------: |
| codegen/schema/accounts.uncut.sql     |             2.370 |              0.367 |
| codegen/schema/orders.uncut.sql       |             3.721 |              0.483 |
| multipart/schema/blog/posts.uncut.sql |             2.210 |              0.366 |
| multipart/schema/users.uncut.sql      |             4.285 |              0.332 |
| schema-expand.sql                     |            11.277 |              0.817 |
| schema-next.sql                       |            13.641 |              0.894 |
| schema-renamed.sql                    |            13.818 |              0.864 |
| schema.sql                            |             7.386 |              0.762 |
| **Sum of medians**                    |        **58.708** |          **4.885** |

Synthetic 25-table schema (31,527 bytes, 96 statements, 3 samples, 0 warm-up):

| Operation       | Median (ms) |  p95 (ms) |
| --------------- | ----------: | --------: |
| parse           |   1,734.582 | 1,756.180 |
| format (encode) |      40.823 |    41.511 |

The script also reports `toDatabaseSchema` (257.965 ms median) and `analyzeSchema` (1,742.837 ms median) for the synthetic schema, plus `analyzeSchema` on the same schema with a trailing syntax error (1,836.720 ms median). These are not part of the G6 gate and are listed for reference.

## Pre-change measurements with the `ParseError` fix

`b87a5a1` changed `libs/codec/src/model.ts` so that discarded parse errors no longer compute their line and column or capture a stack trace. This removed a quadratic parse cost and speeds up every runtime figure, so measurements taken with the fix cannot be compared with the pre-change figures above. The rows below were re-measured at `7ff3186` with `b87a5a1` applied, on the same machine and with the same commands. From `b87a5a1` onward, compare runtime against these rows. The "After DIA-02-2" and "After DIA-02-3" sections below predate the fix and remain comparable with the original pre-change figures.

### Type-check cost

| Metric         | Value  | Change vs. pre-change |
| -------------- | ------ | --------------------- |
| Types          | 32,849 | −9                    |
| Instantiations | 62,526 | −165 (−0.3 %)         |
| Check time     | 0.71 s | −0.04 s               |
| Total time     | 1.60 s | −0.09 s               |

### Runtime (reduced gate configuration)

Demo schema files, medians in ms:

| Document                              | Parse median (ms) | Format median (ms) |
| ------------------------------------- | ----------------: | -----------------: |
| codegen/schema/accounts.uncut.sql     |             1.030 |              0.188 |
| codegen/schema/orders.uncut.sql       |             1.626 |              0.253 |
| multipart/schema/blog/posts.uncut.sql |             0.911 |              0.160 |
| multipart/schema/users.uncut.sql      |             1.812 |              0.165 |
| schema-expand.sql                     |             4.946 |              0.415 |
| schema-next.sql                       |             5.565 |              0.533 |
| schema-renamed.sql                    |             5.686 |              0.490 |
| schema.sql                            |             2.779 |              0.315 |
| **Sum of medians**                    |        **24.355** |          **2.519** |

Synthetic 25-table schema (31,527 bytes, 96 statements, 3 samples, 0 warm-up):

| Operation       | Median (ms) | p95 (ms) |
| --------------- | ----------: | -------: |
| parse           |     366.791 |  372.029 |
| format (encode) |      20.824 |   23.257 |

For reference: `toDatabaseSchema` 138.052 ms, `analyzeSchema` 366.641 ms, and `analyzeSchema` with a trailing syntax error 368.374 ms.

An indicative measurement, not taken with the gate command (`--runs 20 --warmup 5 --tables 25 --synthetic-runs 3`): at `e706824` with the fix, the 25-table parse median was 165.703 ms, about 2.2× faster than the row above. With the quadratic error cost gone, the grammar changes account for a larger share of the parse time than the "After DIA-02-3" figures suggest.

## After DIA-02-2 (types only)

Expression and query AST types made generic in their expression type (`Self`, defaulting to the SQLite `Expression`); codecs unchanged. Same machine and command as the pre-change measurements (`npx tsc --noEmit -p tsconfig.json --extendedDiagnostics` from `libs/sqlite`). The figures include the new compile-only checks in `libs/sqlite/tests/types.typecheck.ts`.

| Metric         | Value  | Change vs. pre-change |
| -------------- | ------ | --------------------- |
| Types          | 33,644 | +786 (+2.4 %)         |
| Instantiations | 63,988 | +1,297 (+2.1 %)       |
| Check time     | 0.75 s | unchanged             |
| Total time     | 1.71 s | +0.02 s               |

## After DIA-02-3 (expression factory and `sqliteGrammar`)

The expression is built by `expressionRule` over a member record, and `sqliteGrammar` ties expression and query with `lazy`. The expression sub-rules and the query rules are generic in `Self`. Same machine and commands as the pre-change measurements.

### How a derived expression type is checked without a cast

A generic body cannot prove that a SQLite node belongs to `Self`: TypeScript has no lower-bound constraint. The check therefore happens where `Self` is concrete, on the value returned by the `primaryExpressions` hook.

- `sqliteExpressionMembers(context)` returns `SqliteExpressionMembers<Self>`. Its members keep their own node types, for example `ExpressionMember<CaseExpression<Self>>`.
- The hook returns `ExpressionMembers<Self>`, a mapped type over `Self["_tag"]`. The member under a tag encodes `Self & { _tag: Tag }` and decodes into `Self`. An index signature applies the decoder check to keys that are not tags of `Self`.
- Assigning the first to the second is the proof. It fails to compile if a node kind has no member, if a member has no precedence, or if a decoder yields a node outside `Self`.
- Inside `expressionRule`, a guard narrows a node to `Self & { _tag: Self["_tag"] }` after checking that the record has a member for its tag. Indexing the mapped type by that tag then accepts the node. An unknown tag is an `EncodeError`.

Consequences for the ADR's design target:

- The record passed to the hook holds the infix forms (COLLATE, null test, BETWEEN, IN, pattern, binary) next to the primary forms. Infix forms build nodes too, so they need the same check. The hook is still named `primaryExpressions`.
- `sqliteGrammar` has two signatures. `sqliteGrammar(overrides?)` builds the SQLite `Expression`. `sqliteGrammar<Self>(overrides)` requires `primaryExpressions`, because only its result relates the SQLite nodes to `Self`.
- Primary forms are tried in the record's key order. The lint rule sorts object keys within a group, so `sqliteExpressionMembers` separates the order groups with blank lines.
- `result-column.ts` reads the node shapes that decide result names structurally, so the query rules need no bound on `Self`.

Not converted here: the internals of `query` still rebuild the nested CTE and derived-table queries on each nested read, as before. ADR 0002 assigns that to the assembly's own `lazy` instances (DIA-03).

### Type-check cost

The figures include the new compile-only checks and tests.

| Metric         | Value  | Change vs. pre-change |
| -------------- | ------ | --------------------- |
| Types          | 38,232 | +5,374 (+16.4 %)      |
| Instantiations | 72,029 | +9,338 (+14.9 %)      |
| Check time     | 0.85 s | +0.10 s               |
| Total time     | 1.86 s | +0.17 s               |

### Runtime (reduced gate configuration)

Demo schema files, medians in ms:

| Document                              | Parse median (ms) | Format median (ms) |
| ------------------------------------- | ----------------: | -----------------: |
| codegen/schema/accounts.uncut.sql     |             1.878 |              0.290 |
| codegen/schema/orders.uncut.sql       |             2.943 |              0.359 |
| multipart/schema/blog/posts.uncut.sql |             2.057 |              0.337 |
| multipart/schema/users.uncut.sql      |             3.569 |              0.289 |
| schema-expand.sql                     |            10.208 |              0.840 |
| schema-next.sql                       |            12.247 |              0.789 |
| schema-renamed.sql                    |            11.918 |              0.831 |
| schema.sql                            |             5.691 |              0.607 |
| **Sum of medians**                    |        **50.511** |          **4.342** |

Change in the sums vs. pre-change: parse −14.0 %, format −11.1 %.

Synthetic 25-table schema (31,527 bytes, 96 statements, 3 samples, 0 warm-up):

| Operation       | Median (ms) |  p95 (ms) | Change in median vs. pre-change |
| --------------- | ----------: | --------: | ------------------------------- |
| parse           |   1,537.085 | 1,549.620 | −11.4 %                         |
| format (encode) |      35.502 |    36.678 | −13.0 %                         |

Expression codecs are now built once per grammar instead of on every primary read. Where the remaining parse time goes was not profiled.

## DIA-02 decision gate

Post-change measurements for the go/no-go criteria of ADR 0002, taken after DIA-02-7 (`a82eb02`, clean tree apart from the new assembly benchmark) on the same machine as the pre-change figures: Apple M1 Pro (10 logical cores), macOS Darwin 25.6.0 arm64, Node v24.22.3, TypeScript 5.9.3. Runtime and type-check deltas are against "[Pre-change measurements with the `ParseError` fix](#pre-change-measurements-with-the-parseerror-fix)", the only pre-change rows comparable with code that includes `b87a5a1`.

### Type-check cost (G2)

Command: `npx tsc --noEmit -p tsconfig.json --extendedDiagnostics` from `libs/sqlite` (the same TypeScript through `pnpm exec`). The figures include the tests, the compile-only checks and the mini-dialect fixture.

| Metric         | Pre-change | Post-change | Change            | Threshold |
| -------------- | ---------: | ----------: | ----------------- | --------- |
| Types          |     32,849 |      44,346 | +11,497 (+35.0 %) | —         |
| Instantiations |     62,526 |      88,190 | +25,664 (+41.0 %) | ≤ +50 %   |
| Check time     |     0.71 s |      1.04 s | +0.33 s (+46.5 %) | ≤ +50 %   |
| Total time     |     1.60 s |      2.05 s | +0.45 s (+28 %)   | —         |

Instantiations are deterministic (identical on every run). Times are the median of five sequential runs; check time ranged from 0.96 s to 1.27 s and total time from 1.87 s to 2.16 s, so single runs can exceed +50 % (the slowest is +79 %). The pre-change check time is a single recorded run. Against the first pre-change figures (0.75 s, 62,691 instantiations) the changes are +38.7 % and +40.7 %. Re-measuring the pre-change commit in the same session was not possible here, so the check-time margin is the weakest result of the gate. No "excessively deep" or "possibly infinite" error was reported.

Hover. Checked with the TypeScript 5.9.3 language service: a script loads `libs/sqlite/tsconfig.json`, adds a virtual probe file in `libs/sqlite/tests/` (never written to disk) and prints `getQuickInfoAtPosition` for type aliases and narrowed locals:

- `Value<typeof mini.createTableStatement>` is `never`. `createTableStatement` is a `document(...)`, not a `Codec`, and `Value<>` has never applied to documents (SQLite's published `createTableStatement` was already a document at `7ff3186`). This is the wording problem noted in DIA-02-6, not a type-cost problem.
- The document's decoded type, `Effect.Success<ReturnType<typeof mini.createTableStatement.decode>>`, and `Value<typeof mini.createTableStatementGrammar>` both show `CreateTableAs | CreateTable<SqliteTableDefinition<MiniExpression, { Comment: Codec<CommentConstraint>; Check: Codec<CheckColumnConstraint<MiniExpression>>; …; NotNull: typeof notNullColumnConstraint; … }>>`.
- A column narrowed from it shows `ColumnDefinition<ColumnConstraintOf<{ … }>>`, a constraint `ColumnConstraintOf<{ … }>`, and the expression of a narrowed CHECK `MiniExpression`.

Every level resolves to a named type; no anonymous structural expansion and no `any` appears. The constraint union is displayed through its member record (`ColumnConstraintOf<{ … }>`) rather than as a list of constraint types.

### Runtime (G6)

Command: `node scripts/bench/dialect-baseline.ts --tables 25 --synthetic-runs 3 --synthetic-warmup 0`. The measured workload is unchanged.

| Document                              | Parse median (ms) | Change      | Format median (ms) | Change      |
| ------------------------------------- | ----------------: | ----------- | -----------------: | ----------- |
| codegen/schema/accounts.uncut.sql     |             0.769 | −25.3 %     |              0.143 | −23.9 %     |
| codegen/schema/orders.uncut.sql       |             1.090 | −33.0 %     |              0.200 | −20.9 %     |
| multipart/schema/blog/posts.uncut.sql |             0.650 | −28.6 %     |              0.152 | −5.0 %      |
| multipart/schema/users.uncut.sql      |             1.164 | −35.8 %     |              0.136 | −17.6 %     |
| schema-expand.sql                     |             2.905 | −41.3 %     |              0.367 | −11.6 %     |
| schema-next.sql                       |             3.106 | −44.2 %     |              0.377 | −29.3 %     |
| schema-renamed.sql                    |             2.931 | −48.5 %     |              0.376 | −23.3 %     |
| schema.sql                            |             1.574 | −43.4 %     |              0.260 | −17.5 %     |
| **Sum of medians**                    |        **14.189** | **−41.7 %** |          **2.011** | **−20.2 %** |

The largest single-document change is −5.0 % (format of `blog/posts.uncut.sql`); every demo median is faster.

Synthetic 25-table schema (31,527 bytes, 96 statements, 3 samples, 0 warm-up):

| Operation       | Median (ms) | p95 (ms) | Pre-change median (ms) | Change  |
| --------------- | ----------: | -------: | ---------------------: | ------- |
| parse           |     192.013 |  279.802 |                366.791 | −47.7 % |
| format (encode) |      18.653 |   20.237 |                 20.824 | −10.4 % |

For reference: `toDatabaseSchema` 61.234 ms, `analyzeSchema` 189.288 ms, and `analyzeSchema` with a trailing syntax error 174.899 ms. The parse speed-up matches the indicative 165.703 ms measured at `e706824`: building expression and query codecs once per grammar, instead of on each nested read, removed most of the per-read construction cost.

Assembly construction. Command: `node scripts/bench/grammar-assembly.ts` (defaults `--runs 30 --warmup 0`). Each sample times one `sqliteGrammar()` call. Importing the package already builds the default instance, so the samples run warm module code. The expression family is built on first use (Decision 3), so its cost is part of the first parse, not of the assembly.

| Run | Median (ms) | p95 (ms) | Min (ms) | Max (ms) |
| --- | ----------: | -------: | -------: | -------: |
| 1   |       0.312 |    0.596 |    0.242 |    5.931 |
| 2   |       0.337 |    0.502 |    0.250 |    7.729 |

### Go/no-go table

| #   | Criterion       | Measured                                                                                                                                                                                                                                                                                                                                                                                      | Threshold                                                      | Result                                     |
| --- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------ |
| G1  | Type inference  | Compile-only checks in `tests/types.typecheck.ts` pass (`pnpm check`). Lines added since `7ff3186` to `libs/sqlite/src`, `libs/codec/src` and the mini fixture contain no `as` type assertion, `any`, `@ts-ignore` or `!` non-null assertion; the only `as` are five `as const` moved unchanged from the pre-change files. See note 1 for explicit type arguments.                            | no casts; only recursion self types as explicit type arguments | Pass                                       |
| G2  | Type-check cost | Instantiations +41.0 %, check time +46.5 % (median of 5), no deep/infinite errors, hover resolves to named types                                                                                                                                                                                                                                                                              | ≤ +50 %, ≤ +50 %, none, named types                            | Pass (narrow margin on check time, note 2) |
| G3  | Recursion       | Expression ↔ query tied with `lazy` in `assemble` (`libs/sqlite/src/grammar.ts`). `mini reads ARRAY inside a subquery of a column CHECK` passes on `CHECK (x IN (SELECT ARRAY[1, 2]))`. The instrumented-factory test `assembly builds the recursive chain once; reading and writing build nothing` passes. See note 3.                                                                       | as in the ADR                                                  | Pass                                       |
| G4  | Symmetry        | The conformance harness covers every codec field of both assemblies (default and mini) and fails on a rule without a fixture; it passes. The SQLite suite passes (911 tests). See note 4.                                                                                                                                                                                                     | every rule of both assemblies; existing suite unmodified       | Pass (note 4)                              |
| G5  | Coexistence     | `SQLite, mini and two independently overridden mini instances coexist` passes                                                                                                                                                                                                                                                                                                                 | passes                                                         | Pass                                       |
| G6  | Runtime         | Demo sums: parse −41.7 %, format −20.2 %; largest single demo change −5.0 %; synthetic parse −47.7 %, format −10.4 %; assembly 0.31–0.34 ms median                                                                                                                                                                                                                                            | ≤ +10 %, ≤ +10 %, ≤ +25 %, ≤ +15 %, ≤ 10 ms                    | Pass                                       |
| G7  | Boundaries      | `pnpm check` passes, including `scripts/check-codegen-boundaries.ts`. No file under `libs/sqlite/src` imports the fixture (also asserted by `the mini-dialect uses public entry points only, and SQLite does not know it`); the only mention is the `MiniExpression` example in a doc comment of `codecs/expression/types.ts`. No `package.json` or `pnpm-lock.yaml` changed since `7ff3186`. | `pnpm check` passes; no reference; no new dependency           | Pass                                       |

Notes:

1. Explicit type arguments. The mini fixture's only explicit type is the recursion self type, written as the annotation `miniExpressions: PrimaryExpressionsOverride<MiniExpression>` rather than as `sqliteGrammar<MiniExpression>(…)` (TypeScript infers no type argument of a call that passes one; see DIA-02-7). The `make<…>` arguments in the converted rules follow the codec-construction idiom that predates DIA-02 (`make<Query>` became `make<Query<Self>>`). Three new arguments forward an enclosing type parameter: `columnConstraintRule<Members>(members)` in `grammar.ts` and `taggedUnion<Members>(members)` in `column-constraint-rule.ts` and `table-constraint-rule.ts`. They are redundant: with all three removed, `tsc --noEmit -p tsconfig.json` in `libs/sqlite` still passed (checked and reverted for this gate). They do not steer inference at any call site, so G1 holds; removing them is a cleanup for DIA-03.
2. Check time is noisy at this scale (0.96–1.27 s over five runs) and the median is 3.5 points under the threshold. Instantiations, the deterministic metric, are 9 points under. The cost comes from generic AST types, the member-record checks of Decision 2 and the new compile-only tests; DIA-03 converts more rules and should re-measure before it grows this further.
3. The instrumented test spies on the expression family and the query, SELECT core, FROM clause, table source, subquery, EXISTS, IN and parenthesized factories: assembly runs no decoder, each factory runs once per instance, and a second round trip builds nothing. The column-constraint → CREATE TABLE → schema factories are called in straight-line code in `assemble`, outside any callback. The expression family itself is built inside the first read of its `lazy` knot, once per instance, as Decision 3 specifies.
4. Nine existing test files changed in DIA-02-5 (`between-expression`, `bind-parameter`, `case-expression`, `cast-expression`, `collate-expression`, `function-call`, `in-expression`, `pattern-expression` and `row-value-expression`): they imported the internal `defaultColumnConstraint` constant, which became a factory, and now encode with `grammar.columnConstraints.Default`. Inputs and assertions are unchanged, and no published name or behavior changed. `expression.test.ts` and `types.typecheck.ts` only gained tests and imports.

**Outcome: go.** Every criterion holds. ADR 0002 is accepted, and DIA-03 may start.

## DIA-03: schema statements over the grammar's expression

DIA-03-1 makes CREATE TABLE AS, INDEX, VIEW and TRIGGER (their AST types, rule factories, `SqliteSchemaStatements`, `Statement` and `CreateTableStatement`) generic in `Self`, with SQLite's `Expression` as the default. Every grammar now builds these statements over its own expression and queries. `defaultSchemaStatements`, which read them from the default grammar, is gone. `TriggerAction<Self>` and `CreateTrigger<Self>` are still inferred from their factories: `Value<ReturnType<typeof triggerActionRule<Self>>>`, the same form as `StatementDocument`.

Same machine, Node and TypeScript as the gate. Command: `npx tsc --noEmit -p tsconfig.json --extendedDiagnostics` from `libs/sqlite`. The figures include the new runtime and compile-only tests.

| Metric         | Pre-change | DIA-02 gate | After DIA-03-1 | Change vs gate   | Change vs pre-change | Threshold |
| -------------- | ---------: | ----------: | -------------: | ---------------- | -------------------- | --------- |
| Types          |     32,849 |      44,346 |         45,740 | +1,394 (+3.1 %)  | +39.2 %              | —         |
| Instantiations |     62,526 |      88,190 |         93,044 | +4,854 (+5.5 %)  | +48.8 %              | ≤ +50 %   |
| Check time     |     0.71 s |      1.04 s |         0.94 s | −0.10 s (−9.6 %) | +32 %                | ≤ +50 %   |
| Total time     |     1.60 s |      2.05 s |         1.68 s | −0.37 s          | +5 %                 | —         |

Times are the median of five sequential runs: check time 0.92–0.94 s, total time 1.66–1.82 s. The gate commit (`4fc9be5`) measured in the same session gave 88,190 instantiations (deterministic, unchanged), a 0.91 s check time and a 1.80 s total time in a single run. So the gate's 1.04 s median came from a noisier session. On this session's figures, check time changed by about +3 %.

The source changes alone account for +3,278 instantiations (91,468, 45,259 types). The new tests account for the other +1,576. No "excessively deep" or "possibly infinite" error was reported.

Instantiations are now 1.2 points under the G2 threshold. Before more rules are converted, the next DIA-03 task should look for savings. Candidates:

- Explicit `TriggerAction<Self>` and `CreateTrigger<Self>` interfaces instead of types inferred from the factories. The current types expose the inferred mutable `_tag` and `value` fields, so this choice affects the published types.
- Removing the redundant forwarded type arguments listed in note 1 of the gate.

### DIA-03-2: table constraint override

`sqliteGrammar` accepts a `tableConstraints: (base) => members` override that mirrors `columnConstraints`. `SqliteGrammar`, `SqliteGrammarOverrides`, `DerivedSqliteGrammarOverrides` and `SqliteTableDefinition` take a third type parameter, `TableMembers`, which defaults to `SqliteTableConstraintMembers<Self>`. So the published types do not change. The grammar exposes the frozen `tableConstraints` record. The codecs that contain table constraints fail and require what either member record does. The three redundant `<Members>` arguments of gate note 1 are removed.

The implementation assembles one of four combinations: with or without each override. TypeScript cannot prove that a missing override means the default members, so each combination is a separate `assemble` call, and the return type is their union (`AssembledGrammar`). A single helper, `assembleOverrides`, holds the four calls. Splitting it into one helper per override cost about 400 more instantiations.

Same command and machine as above.

| Metric         | Pre-change | DIA-02 gate | DIA-03-1 | After DIA-03-2 | Change vs DIA-03-1 | Change vs pre-change | Threshold |
| -------------- | ---------: | ----------: | -------: | -------------: | ------------------ | -------------------- | --------- |
| Types          |     32,849 |      44,346 |   45,740 |         46,811 | +1,071 (+2.3 %)    | +42.5 %              | —         |
| Instantiations |     62,526 |      88,190 |   93,044 |         98,555 | +5,511 (+5.9 %)    | **+57.6 %**          | ≤ +50 %   |
| Check time     |     0.71 s |      1.04 s |   0.94 s |         1.14 s | +0.20 s            | **+61 %**            | ≤ +50 %   |
| Total time     |     1.60 s |      2.05 s |   1.68 s |         2.05 s | +0.37 s            | +28 %                | —         |

Times are the median of five sequential runs: check time 1.01–1.23 s, total time 1.81–2.31 s. DIA-03-1 (`af8e63e`) measured in the same session gave 93,044 instantiations and a 0.97 s median check time (0.95–1.18 s, three runs). So in this session check time changed by about +18 %. This session was noisier than the DIA-03-1 session.

With only `src` checked (a temporary tsconfig that includes `src/**/*.ts`), instantiations go from 66,963 to 70,018. The source changes therefore account for +3,055, and the new tests for the other +2,456. Each `SqliteGrammar<Self, Members, TableMembers>` instantiation at a new set of type arguments re-instantiates every codec field. The four `assemble` calls in the generic helper, the third type parameter on each field type, and the union of both records' errors account for the source cost. Writing that union as `Errors<column> | Errors<table>` rather than `Errors<column | table>` saved about 150. No "excessively deep" or "possibly infinite" error was reported.

**Instantiations are now 7.6 points over the G2 threshold**, and check time is over it too, though check time is noisy. The remaining DIA-03 work must bring the cost back under the threshold, or a decision must revise the threshold. The candidates listed for DIA-03-1 still apply, and the redundant type arguments are now gone. Two more:

- Make the implementation signature of `sqliteGrammar` non-generic, or move the four combinations into the overloads, so the generic helper does not instantiate `SqliteGrammar` at its own type parameters.
- Collapse the column and table member records into one type parameter (a record of records) to halve the parameters threaded through each field type. This changes the published generic signatures.

### DIA-03-4: type-cost recovery

Slice 1 of the [DIA-03 conversion plan](adr/0002-multi-dialect-grammar-composition.md#dia-03-conversion-plan) applied the Decision 10 savings in order and stopped after the second:

1. **Linear hook defaulting.** `sqliteGrammar` keeps its two generic overloads, but its implementation signature is non-generic. It reads every call as one over `Expression` with any member records, defaults each missing hook (`primaryExpressions`, `columnConstraints`, `tableConstraints`, `instrumentRules`) and calls `assemble` once. `AssembledGrammar`, `assembleOverrides` and `isDerived` are gone. Alone, this brought the total from 98,555 to 95,764 instantiations, still over the ceiling.
2. **Explicit trigger interfaces.** `TriggerAction<Self>` is the union of `TriggerSelect`, `TriggerInsert`, `TriggerUpdate` and `TriggerDelete` interfaces, and `CreateTrigger<Self>` an interface extending `CreateTableHeader`, all with `readonly` fields. `triggerActionRule` and `createTriggerBodyRule` declare them as their codec types. This brought the total to 93,344 before the new tests. This is a published type change, recorded in [Breaking changes](../libs/sqlite/DEVELOPMENT.md#breaking-changes).

F1 was not needed: the published generic signatures of `SqliteGrammar` and its overrides are unchanged. The new compile-only checks (the four hook combinations, plus a derived expression without constraint hooks) add 352 instantiations.

Same command and machine as above.

| Metric         | Pre-change | DIA-02 gate | DIA-03-2 (`d9c57d8`, this session) | After DIA-03-4 | Change vs DIA-03-2 | Change vs pre-change | Threshold |
| -------------- | ---------: | ----------: | ---------------------------------: | -------------: | ------------------ | -------------------- | --------- |
| Types          |     32,849 |      44,346 |                             46,811 |         45,978 | −833 (−1.8 %)      | +40.0 %              | —         |
| Instantiations |     62,526 |      88,190 |                             98,555 |         93,696 | −4,859 (−4.9 %)    | +49.9 %              | ≤ 93,789  |
| Check time     |     0.71 s |      1.04 s |                             1.01 s |         0.97 s | −0.04 s (−4 %)     | +37 %                | ≤ 1.07 s  |
| Total time     |     1.60 s |      2.05 s |                             1.77 s |         1.70 s | −0.07 s            | +6 %                 | —         |

After DIA-03-4, times are the median of five sequential runs: check time 0.93–1.06 s, total time 1.67–1.91 s. The previous commit (`d9c57d8`, the DIA-03-3 plan, whose sources equal DIA-03-2's) was measured in the same session with the changed files temporarily restored, verified identical with `git diff`: 98,555 instantiations, as recorded, and check times of 1.01, 0.96 and 1.04 s (median 1.01 s; total 1.71–2.03 s, median 1.77 s). Instantiation counts are deterministic.

With only `src` checked (a temporary tsconfig outside the repository that includes `libs/sqlite/src/**/*.ts`), instantiations go from 70,018 (27,749 types) at `d9c57d8` to 64,135 (26,740 types). The source changes therefore save 5,883. The tests now account for 29,561 instantiations instead of 28,537 (+1,024): +352 for the new checks, and the rest for instantiations the source no longer performs first and the tests now do. No "excessively deep" or "possibly infinite" error was reported.

**Instantiations are back under the G2 ceiling, by 93.** The margin is small: under Decision 10, the next slices must stay within +2,500 each and the total must end at or below 93,789, so the next slice that adds cost must first look for savings (F1 remains available).

### DIA-03-5: lexicon, name factories and the `operators/` boundary

Slice 2 of the [DIA-03 conversion plan](adr/0002-multi-dialect-grammar-composition.md#dia-03-conversion-plan). `lexer/keywords.ts` exports SQLite's two word lists as frozen arrays, `lexer/lexicon.ts` adds `SqliteLexicon` and the frozen `sqliteLexicon`, and `codecs/lexical.ts` builds the non-generic `SqliteLexical` record (`names`, `windowSyntax`, `constraintLabels`, `aliases`, `windowNames`) with `sqliteLexical(lexicon)`. Its transitional `defaultSqliteLexical` re-exports today's codec names. Because `operators/` may no longer import `codecs/`, the importers of `namedConstraint`, `constraintEntry`, `constraintLabel` and `windowKeyword`, and the importers of the former module-level names, now import them from `codecs/lexical.ts`. Only the import lines changed.

The slice was first 497 instantiations over the previous commit, all in the source, and then 404 over the ceiling. `Object.freeze` is overloaded, and resolving it against an object literal costs about 30 instantiations per call. A one-signature helper, `lexer/frozen.ts` (`<T extends object>(value: T) => T`), replaces it in the new factories and in the existing `Object.freeze` calls of `grammar.ts`, `query.ts` and `sqlite-members.ts`. Every one of these results already has a declared type. The source then ends 25 below the previous commit. In the new test, the boundary check first cost about 1,150 instantiations, because of `String.prototype.matchAll` iterator types and `readdirSync` URL overloads. It now reads lines with `RegExp.exec` and uses string paths, so the whole test file costs 74.

Same command and machine as above.

| Metric         | Pre-change | DIA-02 gate | DIA-03-4 (`96600b5`, this session) | After DIA-03-5 | Change vs DIA-03-4 | Change vs pre-change | Threshold |
| -------------- | ---------: | ----------: | ---------------------------------: | -------------: | ------------------ | -------------------- | --------- |
| Types          |     32,849 |      44,346 |                             45,978 |         46,114 | +136 (+0.3 %)      | +40.4 %              | —         |
| Instantiations |     62,526 |      88,190 |                             93,696 |         93,745 | +49 (+0.05 %)      | +49.9 %              | ≤ 93,789  |
| Check time     |     0.71 s |      1.04 s |                             0.96 s |         1.00 s | +0.04 s (+4 %)     | +41 %                | ≤ +10 %   |
| Total time     |     1.60 s |      2.05 s |                             1.90 s |         1.88 s | −0.02 s            | +18 %                | —         |

After DIA-03-5, times are the median of five sequential runs: check time 0.99–1.13 s, total time 1.73–1.95 s. The previous commit (`96600b5`) was measured once in the same session, before any change: 93,696 instantiations, as recorded, check time 0.96 s, total time 1.90 s.

With only `src` checked (the temporary tsconfig outside the repository, now with `typeRoots` pointing at the repository's `node_modules/@types`), instantiations go from 64,135 (26,740 types) at `96600b5` to 64,110 (26,763 types), −25. Without `tests/lexical.test.ts`, the whole project has 93,671 instantiations, so the new test adds 74. No "excessively deep" or "possibly infinite" error was reported.

**Instantiations stay under the G2 ceiling, by 44.** No published API changed: `identifier` from `index.ts` and `tokens.ts` keeps its `Codec<string>` type.

### DIA-03-6: DDL and type-name leaves on the lexical record

Slice 3 of the [DIA-03 conversion plan](adr/0002-multi-dialect-grammar-composition.md#dia-03-conversion-plan). `tableReferenceRule`, `createRelationHeaders` (one CREATE header per relation kind: `TABLE`, `VIEW`, `TRIGGER`), `foreignKeyOptionRule`, `foreignKeyClauseRule`, `indexedColumnRule`, `indexHintRule` and `typeNameRules` are factories over the names of a lexicon. `typeNameRules(names)` returns `{ cast, columnDeclaration }`, both built from one type-word rule; the declaration variant only adds the `GENERATED ALWAYS AS` lookahead. `sqliteLexical` builds them all once. `ForeignKeyOption` and `ForeignKeyAction` are now declared unions (same shapes), so the factory needs no inferred `Value<typeof …>`. `assemble` calls `rules.sqliteLexical` on a further frozen copy of `sqliteLexicon`, in straight-line code before the expression family, and exposes `lexicon` and `lexical`. The published `identifier`, `columnType` (`tokens.ts`), `tableReference` and `foreignKeyClause` (`index.ts`) are fields of the default grammar's record, with their declared types unchanged. The transitional `defaultSqliteLexical` re-exports the new leaves under their old names (`createTableHeader`, `createRelationHeader(kind)`, `columnType`, `columnDeclarationType`, …), so the unconverted importers changed only their import lines.

The first version was 358 instantiations over the previous commit, all in the tests, and 314 over the ceiling. Each `Equal<…>` assertion costs about 38 instantiations whatever its operands, and comparing the published codecs as one tuple cost about 2,000. The compile-only checks now use `Same<A extends B, B extends C, C = A>`, mutual assignability through constraints, which costs about 5 per check. Two `@ts-expect-error` cases show that it rejects a wider and a narrower type. The two `tokens.ts` checks duplicate the `index.ts` ones (same symbols) and were dropped. In the source, freezing the five new codecs with one `frozen` call in a loop over `readonly object[]` costs 15 less than five generic calls.

Same command and machine as above.

| Metric         | Pre-change | DIA-02 gate | DIA-03-5 (`05e2655`, recorded) | After DIA-03-6 | Change vs DIA-03-5 | Change vs pre-change | Threshold |
| -------------- | ---------: | ----------: | -----------------------------: | -------------: | ------------------ | -------------------- | --------- |
| Types          |     32,849 |      44,346 |                         46,114 |         46,384 | +270 (+0.6 %)      | +41.2 %              | —         |
| Instantiations |     62,526 |      88,190 |                         93,745 |         93,782 | +37 (+0.04 %)      | +50.0 %              | ≤ 93,789  |
| Check time     |     0.71 s |      1.04 s |                         1.00 s |         0.96 s | −0.04 s (−4 %)     | +35 %                | ≤ +10 %   |
| Total time     |     1.60 s |      2.05 s |                         1.88 s |         1.70 s | −0.18 s            | +6 %                 | —         |

After DIA-03-6, times are the median of five sequential runs: check time 0.95–0.97 s, total time 1.68–1.90 s. The previous commit could not be re-measured in this session: restoring its files (`git apply -R`, or an extracted copy outside the repository) was not permitted by the runner's command filter. Its instantiation count is deterministic, so the recorded 93,745 is exact; the check-time comparison uses the DIA-03-5 median (1.00 s) and is therefore cross-session. Its −4 % is well inside the +10 % budget, but it carries the session noise that Decision 10 describes.

With only `src` checked (the temporary tsconfig outside the repository), instantiations go from 64,110 (26,763 types) at `05e2655` to 64,012 (26,809 types), −98. The tests account for 29,770 instead of 29,635 (+135): the new compile-only checks, the lexical round trips of the instrumented test and the conformance enumeration of `lexical`. No "excessively deep" or "possibly infinite" error was reported.

**Instantiations stay under the G2 ceiling, by 7.** The margin is now minimal: slice 4 must find savings before it adds cost, or apply F1.

### DIA-03-7: expression family on the lexical record

Slice 4 of the [DIA-03 conversion plan](adr/0002-multi-dialect-grammar-composition.md#dia-03-conversion-plan). `ExpressionContext` carries `lexical: SqliteLexical`, and `sqliteExpressionMembers` passes it to `columnReference(lexical)` (now a factory), `functionCall`, `castExpression` (`lexical.typeNames.cast`), `collateExpression`, `inExpression`/`inTableTarget` (`lexical.tableReference`) and `overClause`/`windowDefinition` (window keyword, base and named windows). These modules import only the `SqliteLexical` type; a boundary test in `tests/lexical.test.ts` checks it. `ExpressionRules` has an optional `lexical`, which `expressionFamily` puts in the context (transitional default: `defaultSqliteLexical`); `assemble` passes the grammar's record, and `primaryExpressions` receives it as a fourth argument. The query family (`select-query.ts`, `table-source.ts`) passes `defaultSqliteLexical` to `windowDefinition` and `inTableTarget` until slice 6.

Threading the record is cost-neutral in the source (−4 instantiations, `src` only), but the new tests were not: building an expression over a custom record costs about 20, and a first version of the import boundary test, with `String.prototype.matchAll` and tuple destructuring, cost 936 (the version kept splits lines and costs nothing). Since the margin was 7, this slice recovered cost first: `StatementDocument` (`create-table-statement-rule.ts`) is a declared interface instead of `ReturnType<typeof statementDocument<A, E, R>>`, an instantiation expression that every grammar type re-evaluated. This saves 275 instantiations (120 in `src`, the rest in tests that read grammar types). A compile-only `Equal` check confirms that the interface is exactly the type that `document` builds (+90), so the published type is unchanged.

Same command and machine as above.

| Metric         | Pre-change | DIA-02 gate | DIA-03-6 (`fd06895`, this session) | After DIA-03-7 | Change vs DIA-03-6 | Change vs pre-change | Threshold |
| -------------- | ---------: | ----------: | ---------------------------------: | -------------: | ------------------ | -------------------- | --------- |
| Types          |     32,849 |      44,346 |                  46,384 (recorded) |         46,468 | +84 (+0.2 %)       | +41.5 %              | —         |
| Instantiations |     62,526 |      88,190 |                             93,782 |         93,617 | −165 (−0.2 %)      | +49.7 %              | ≤ 93,789  |
| Check time     |     0.71 s |      1.04 s |                             0.96 s |         0.96 s | 0 %                | +35 %                | ≤ +10 %   |
| Total time     |     1.60 s |      2.05 s |                             1.76 s |         1.69 s | −0.07 s            | +6 %                 | —         |

After DIA-03-7, times are the median of five sequential runs: check time 0.95–0.99 s, total time 1.66–1.79 s. The previous commit (`fd06895`) was measured in the same session before any change, five times: 93,782 instantiations, as recorded, check time 0.94–0.99 s (median 0.96 s), total time 1.72–1.82 s (median of the four recorded totals 1.76 s).

With only `src` checked (the temporary tsconfig outside the repository), instantiations go from 64,012 at `fd06895` (recorded) to 63,888, −124. The tests account for 29,729 instead of 29,770 (−41). No "excessively deep" or "possibly infinite" error was reported.

**Instantiations are under the G2 ceiling by 172.**

### DIA-03-8: constraints and CREATE TABLE on the lexical record

Slice 5 of the [DIA-03 conversion plan](adr/0002-multi-dialect-grammar-composition.md#dia-03-conversion-plan). `collateColumnConstraint`, `referencesColumnConstraint`, `primaryKeyTableConstraint`, `uniqueTableConstraint` and `foreignKeyTableConstraint` are factories of the lexical record, and `keyTableConstraint(tag, words, lexical)` reads `lexical.indexedColumn`. `sqliteColumnConstraintMembers`, `sqliteTableConstraintMembers`, `columnConstraintRule` and `tableConstraintRule` take `lexical` as a second argument, and the two rules read their `CONSTRAINT` labels from `lexical.constraintLabels`. `ColumnDefinitionRules` (column names, `lexical.typeNames.columnDeclaration`, constraint entries), `TableDefinitionRules` (labels) and `CreateTableStatementRules` (`lexical.createHeaders.TABLE`) carry the record. `assemble` passes the grammar's `lexical` everywhere, and the `columnConstraints` and `tableConstraints` hooks receive it as a last argument; one-parameter overrides still compile (compile-only checks in `tests/types.typecheck.ts`). None of these modules imports a name codec, which the boundary test in `tests/lexical.test.ts` now checks. The fixed keyword phrases (NOT NULL, UNIQUE, PRIMARY KEY, conflict clauses, deferrability, table options) stay direct imports.

**Deferred test.** A factory-level test that builds the whole CREATE TABLE chain (`columnConstraintRule` → `columnWithLabelRule` → `tableDefinitionRule` → `createTableStatementBodyRule`) over a custom record cost about 233 instantiations and put the total at 93,875, 86 over the ceiling. Inferred type arguments, wider member types, casts and one reader per factory were all more expensive (93,911–93,977). By operator decision, that test moves to DIA-03-10 (slice 7), where `sqliteGrammar({ lexicon })` builds the chain at almost no type cost. This slice keeps the hook test, which shows both constraint hooks receiving the grammar's record, and the boundary test.

Same command and machine as above.

| Metric         | Pre-change | DIA-02 gate | DIA-03-7 (`992e395`, previous session) | After DIA-03-8 | Change vs DIA-03-7 | Change vs pre-change | Threshold |
| -------------- | ---------: | ----------: | -------------------------------------: | -------------: | ------------------ | -------------------- | --------- |
| Types          |     32,849 |      44,346 |                                 46,468 |         46,493 | +25 (+0.05 %)      | +41.5 %              | —         |
| Instantiations |     62,526 |      88,190 |                                 93,617 |         93,642 | +25 (+0.03 %)      | +49.8 %              | ≤ 93,789  |
| Check time     |     0.71 s |      1.04 s |                                 0.97 s |         1.00 s | +3 %               | +41 %                | ≤ +10 %   |
| Total time     |     1.60 s |      2.05 s |                                 1.69 s |         1.73 s | +0.04 s            | +8 %                 | —         |

After DIA-03-8, check time is the median of three sequential runs (0.95, 1.00, 1.03 s; total time 1.73–1.97 s). `992e395` was measured in the previous session of this task, before any change: 93,617 instantiations, as recorded, and a check time of 0.97 s. It could not be re-measured here because the runner's command filter does not allow the worktree to be reverted, so the check-time comparison crosses sessions. Instantiation counts are deterministic.

The source change costs +2 instantiations overall (`src` only: 63,894, +6 on 63,888). The compile-only hook-arity checks cost nothing. The remaining +23 come from the new hook and boundary tests. No "excessively deep" or "possibly infinite" error was reported.

**Instantiations are under the G2 ceiling by 147.**

### DIA-03-9: query family and INDEX/VIEW/TRIGGER on the lexical record

Slice 6 of the [DIA-03 conversion plan](adr/0002-multi-dialect-grammar-composition.md#dia-03-conversion-plan). The query factories take the lexical record as their last argument: `selectCore` (window names, the WINDOW keyword, `windowDefinition`), `resultColumn` (qualifier, result aliases), `fromClause` and `joinConstraint` (USING columns), `tableSource` (table target, source alias, index hint), `queryRule`, `withClause` and `commonTableExpression` (CTE names and columns). `queryFamily(expression, lexical, rules?)` passes it to each `QueryRules` factory. `createIndexBodyRule(expression, lexical, indexTerm?)`, `createViewBodyRule(query, lexical)`, `createTriggerBodyRule(expression, triggerAction, lexical)` and `TriggerRules.lexical` read names, table references and the VIEW and TRIGGER headers from the record, and `SqliteStatementSources` carries it into `sqliteSchemaStatements` (a grammar is still a valid argument). `ExpressionRules.lexical` is required. The transitional `defaultSqliteLexical` and its re-exported names are deleted; `language-service.ts`, `migration.ts` and `rebuild.ts` read `grammar.lexical.names`. Boundary tests in `tests/lexical.test.ts` check that `grammar.ts` is the only source module that imports a name codec module (it imports `sqliteLexical`) and the only one that calls `sqliteLexical`. Propagation tests build a query family and the three statements over a record that reserves ARRAY.

The propagation tests first cost about 1,150 instantiations, which put the total at 94,839, 1,050 over the ceiling. A recursive `readdirSync` with options and `String.prototype.matchAll` cost about 800 (as in DIA-03-5); the boundary tests now recurse with plain `readdirSync(path)` and test a multi-line regular expression, for 2 instantiations. Reading through `document(codec)` with a generic helper and tables of `[label, (name) => source]` tuples cost about 290 more; the tests now read with `codec.decode` through a non-generic `Reader` interface (a `decode` member only) and use template strings with a `$` placeholder.

Same command and machine as above.

| Metric         | Pre-change | DIA-02 gate | DIA-03-8 (`3257916`, recorded) | After DIA-03-9 | Change vs DIA-03-8 | Change vs pre-change | Threshold |
| -------------- | ---------: | ----------: | -----------------------------: | -------------: | ------------------ | -------------------- | --------- |
| Types          |     32,849 |      44,346 |                         46,493 |         46,576 | +83 (+0.2 %)       | +41.8 %              | —         |
| Instantiations |     62,526 |      88,190 |                         93,642 |         93,629 | −13 (−0.01 %)      | +49.7 %              | ≤ 93,789  |
| Check time     |     0.71 s |      1.04 s |                         1.00 s |         0.95 s | −5 %               | +34 %                | ≤ +10 %   |
| Total time     |     1.60 s |      2.05 s |                         1.73 s |         1.67 s | −0.06 s            | +4 %                 | —         |

After DIA-03-9, times are the median of five sequential runs: check time 0.92–1.00 s, total time 1.65–1.88 s. `3257916` was not re-measured in this session (the runner does not allow reverting the worktree), so the check-time comparison crosses sessions. Instantiation counts are deterministic.

With only `src` checked (the temporary tsconfig outside the repository), instantiations go from 63,894 at `3257916` (recorded) to 63,809 (26,810 types), −85. The tests account for 29,820 instead of 29,748 (+72): the propagation and boundary tests, and the explicit `lexical` that `tests/expression.test.ts` now passes to `expressionRule` and `query`. No "excessively deep" or "possibly infinite" error was reported.

**Instantiations are under the G2 ceiling by 160.**

### DIA-03-10: `lexicon` hook

Slice 7 of the [DIA-03 conversion plan](adr/0002-multi-dialect-grammar-composition.md#dia-03-conversion-plan). `SqliteGrammarOverrides` gains `lexicon?: LexiconOverride`, where `LexiconOverride = (base: SqliteLexicon) => SqliteLexicon` has no type parameter; `index.ts` exports it with `SqliteLexicon` (additive, so no README breaking-change entry). The implementation of `sqliteGrammar` defaults a missing hook to an identity function, so `assemble` keeps one path. On each call, `assemble` passes the hook a fresh copy of SQLite's lexicon, folds and copies its result into private Sets with `copyLexicon`, builds the lexical record from them, and exposes `freezeLexicon` of them as `lexicon`. The mini-dialect reserves `ARRAY` through the hook.

Tests: conformance fixtures (`bareArray` in `tests/conformance.test.ts`) accepted by SQLite and rejected by mini for a bare `array` as a table name, a column name, result and source aliases, a qualifier, a type word (CAST and declared types), a collation, an index hint, window names, and `CONSTRAINT array` labels on column and table constraints, at the leaf rules and through `expression`, `query`, `columnDefinition` and `createTable`. The coexistence test keeps the SQLite corpus byte-identical. `tests/grammar.test.ts` releases `group` as a contextual name and shows the folding; one grammar reserves WIDGET through Sets that the test then changes (and changes the hook's `base`), and two tests show that the grammar, its exposed frozen `lexicon` and the default grammar are unaffected. The second of these is the full-chain CREATE TABLE test deferred from DIA-03-8: header, column names, declared types, column and table constraint labels, COLLATE, REFERENCES targets and columns, CHECK, PRIMARY KEY, UNIQUE and FOREIGN KEY columns all reject the bare word and accept it quoted. Built through `sqliteGrammar({ lexicon })`, it costs a few instantiations instead of the 233 of the factory-level version. `tests/types.typecheck.ts` checks that a lexicon override yields the same type as no override, over `Expression` and over a derived expression.

Same command and machine as above; both columns measured in this session.

| Metric         | Pre-change | DIA-02 gate | DIA-03-9 (`4f9a322`) | After DIA-03-10 | Change vs DIA-03-9 | Change vs pre-change | Threshold |
| -------------- | ---------: | ----------: | -------------------: | --------------: | ------------------ | -------------------- | --------- |
| Types          |     32,849 |      44,346 |               46,576 |          46,761 | +185 (+0.4 %)      | +42.4 %              | —         |
| Instantiations |     62,526 |      88,190 |               93,629 |          93,772 | +143 (+0.15 %)     | +50.0 %              | ≤ 93,789  |
| Check time     |     0.71 s |      1.04 s |               0.99 s |          1.00 s | +1 %               | +41 %                | ≤ +10 %   |
| Total time     |     1.60 s |      2.05 s |               1.82 s |          1.82 s | 0                  | +14 %                | —         |

`4f9a322` was measured before any change: check time 1.00, 0.98 and 0.99 s (total 2.20, 1.82, 1.80 s). After DIA-03-10: 1.01, 1.02, 0.98 and 1.00 s (total 2.04, 1.84, 1.81, 1.76 s). Times are medians.

With only `src` checked (the temporary tsconfig outside the repository), instantiations stay at 63,809 and types at 26,813: the hook costs nothing in the source. The +143 come from the tests. Earlier versions cost more: a compile-only check that inferred a derived grammar with all four hooks cost 210, an `@ts-expect-error` call with an ill-typed hook 78 (both overloads are tried), `Object.fromEntries`/`map` to build the fixtures 182, and `Equal` instead of the mutual-assignability `Same` 42. No "excessively deep" or "possibly infinite" error was reported.

**Instantiations are under the G2 ceiling by 17.** Slices 8 and 9 add cost; under Decision 10 they must first find savings (F1 and F2 remain available).

### DIA-03-11-a: F1 member-record parameter (rejected)

Fallback F1 of [Decision 10](adr/0002-multi-dialect-grammar-composition.md#decision-10--type-cost-rule-for-dia-03), measured on `b644ca5` (DIA-03-10) in one session, with the same command and machine as DIA-03-10. Instantiations are deterministic, so each variant is a single run. Nothing is committed.

**Baseline for the next slice.** Slice 8 (statement kinds as an internal member record, typed through `StatementOf`) measured 95,006 instantiations against the 93,789 ceiling, 1,217 over. Against HEAD's 93,772 that is +1,234: source +631 (64,440 source only) and tests +603. In the source, typing `schema` through `StatementOf` cost about 360, the typed `statements` field about 135 and the dispatch chain about 136. That work is in stash `ee8754ab` and is not applied.

| Variant                                                              | Instantiations | Δ vs HEAD | Source only | Δ source |
| -------------------------------------------------------------------- | -------------: | --------: | ----------: | -------: |
| HEAD `b644ca5`                                                       |         93,772 |         — |      63,809 |        — |
| One `M` parameter threaded through every type                        |         94,229 |      +457 |      63,868 |      +59 |
| With shared error/requirement aliases                                |         94,325 |      +553 |      63,952 |     +143 |
| `SqliteMembers` as an interface                                      |         94,175 |      +403 |      63,866 |      +57 |
| Thin one-parameter public types over private two-parameter internals |         94,125 |      +353 |      63,934 |     +125 |
| Same, with overloads typed through the private hooks (best)          |         93,887 |      +115 |      63,850 |      +41 |
| Best, plus `assemble` returning the private type                     |         93,958 |      +186 |      63,921 |     +112 |
| Best, with `SqliteGrammar` as a type alias                           |         93,923 |      +151 |      63,924 |     +115 |
| Best, with `SqliteMembers` as a type alias                           |         93,939 |      +167 |      63,852 |      +43 |

HEAD's types were 46,761 and its check time 0.94 s. The variants' check times were not recorded. No variant reported "excessively deep" or "possibly infinite" errors.

**Cause.** There are only two member records (column and table). F1 adds a layer of indexed access (`M["column"]`) and a record-of-records type, and it removes no parameter. The best variant still needs the private two-parameter hooks, so the public types save little.

**Outcome.** F1 is not committed, and its partial work is in stash `5c7a0153`, not applied. ADR 0002 applies F2 to slice 8 and drops slice 9. Headroom under the 93,789 ceiling is 17 at HEAD. The best F1 variant is 98 over it.

### DIA-03-11-b: statement-kind record

Slice 8 of the [DIA-03 conversion plan](adr/0002-multi-dialect-grammar-composition.md#dia-03-conversion-plan), with **fallback F2 applied** ([Decision 10](adr/0002-multi-dialect-grammar-composition.md#decision-10--type-cost-rule-for-dia-03)). It reuses stash `ee8754ab` (DIA-03-11). `schema-rule.ts` adds `StatementMember`, `StatementMembers`, `StatementOf`, `SqliteStatementMembers` and `sqliteStatementMembers({ createTable, statements })`, which builds `{ TABLE, INDEX, VIEW, TRIGGER }` (TABLE tags `CreateTable` and `CreateTableAs`). `statementBodyRule(members)` reads CREATE, an optional modifier from the union of the members' modifiers and a keyword choice over the keys in record order, then runs the member's codec from the statement start. It encodes through a tag → codec index and fails with `EncodeError` on an unknown tag; an empty record, a key that is not one word or a duplicate tag throws `TypeError` at assembly. The `isIndex`/`isTrigger`/`isView` guards and the CREATE TABLE encode fallback are gone. `StatementRules` is renamed `SqliteStatementRules` (README breaking changes). There is no `statements` hook.

**F2 typing.** `schema` and `schemaGrammar` keep the fixed `Statement<…>`: the grammar casts the result of `statementBodyRule<StatementMembers>` to its `Statement` codec, and `tests/types.typecheck.ts` checks that `StatementOf<SqliteStatementMembers>` equals `Statement`. The grammar builds the record through the untyped implementation of `sqliteStatementMembers` (its argument cast to `never`), freezes it and exposes it as `statements: StatementMembers`, without member types. The typed `sqliteStatementMembers` and `statementBodyRule` are untyped implementations behind typed signatures.

Tests: `tests/schema.test.ts` pins the dispatch error messages (captured before the change, identical after) and covers the `EncodeError` and the three `TypeError` cases; the conformance harness enumerates `statements.*.codec` with fixtures; `tests/types.typecheck.ts` adds the `StatementOf` equality and an `@ts-expect-error` for a TABLE member whose `tags` omits `CreateTableAs`.

Same command and machine as above; both columns measured in this session. Check times are medians of five runs.

| Metric         | Pre-change | DIA-03-10 (`b644ca5`) | After DIA-03-11-b | Change vs DIA-03-10 | Change vs pre-change | Threshold          |
| -------------- | ---------: | --------------------: | ----------------: | ------------------- | -------------------- | ------------------ |
| Types          |     32,849 |                46,761 |            46,833 | +72 (+0.15 %)       | +42.6 %              | —                  |
| Instantiations |     62,526 |                93,772 |            93,661 | −111 (−0.1 %)       | +49.8 %              | ≤ 93,789, ≤ +2,500 |
| Check time     |     0.71 s |                0.94 s |            0.96 s | +2 %                | +35 %                | ≤ +10 %            |

`b644ca5` (the tree is the same at `bea2755`, which changed only docs): 0.96, 0.93, 0.94, 0.93 and 0.95 s. After: 0.96, 0.96, 1.04, 0.95 and 0.99 s.

**Source and tests.** Source only (temporary tsconfig outside the repository): 63,448 instantiations and 26,745 types, against 63,809 and 26,813 at `b644ca5`, so the source is −361 (the guards and the generic `statementBodyRule` chain are gone, and the record is untyped in the grammar). Tests are +250. Cheaper test forms were needed: `Effect.flip` instead of `Effect.result` (about 60), a `satisfies [string, string][]` table instead of `as const` (about 80), one loose `statementBodyRule` type for the `TypeError` calls instead of inferring each record (about 55), and `Same` instead of `Equal` for the `StatementOf` check (13). A second `StatementOf` equality over the mini-dialect's types cost 279 and was left out. No "excessively deep" or "possibly infinite" error was reported.

**Headroom.** 128 under the 93,789 ceiling. Slice 9 (the `statements` hook) is dropped under F2, as ADR 0002 records; this headroom is for the end-of-DIA-03 checks.

### DIA-03-12: benchmarks and closure

Slice 10 of the [DIA-03 conversion plan](adr/0002-multi-dialect-grammar-composition.md#dia-03-conversion-plan), the last one. Slices 1–8 are done, and slice 9 was dropped under F2. Measured at `aaed270` (DIA-03-11-b) with a clean tree, on the same machine as the baseline and the gate: Apple M1 Pro (10 logical cores), macOS Darwin 25.6.0 arm64, Node v24.22.3, TypeScript 5.9.3. No source changed in this slice.

#### Runtime

Two runs of `scripts/bench/dialect-baseline.ts`. The full `pnpm bench:dialects` run (defaults: 30 runs, 5 warm-ups, 200 tables) is compared with the [DIA-01 baseline](dialects-baseline.md), which used the same command. The gate configuration (`--tables 25 --synthetic-runs 3 --synthetic-warmup 0`) is compared with the [DIA-02 gate](#runtime-g6). Both runs use the same demo iterations.

Demo parse and format medians (ms):

| Document                              | Parse, full | vs DIA-01   | Parse, gate config | vs gate    | Format, full | vs DIA-01   | Format, gate config | vs gate    |
| ------------------------------------- | ----------: | ----------- | -----------------: | ---------- | -----------: | ----------- | ------------------: | ---------- |
| codegen/schema/accounts.uncut.sql     |       0.725 | −33.0 %     |              0.673 | −12.5 %    |        0.136 | −34.3 %     |               0.151 | +5.6 %     |
| codegen/schema/orders.uncut.sql       |       1.018 | −42.2 %     |              1.000 | −8.3 %     |        0.201 | −20.6 %     |               0.201 | +0.5 %     |
| multipart/schema/blog/posts.uncut.sql |       0.715 | −21.3 %     |              0.649 | −0.2 %     |        0.145 | −10.5 %     |               0.147 | −3.3 %     |
| multipart/schema/users.uncut.sql      |       1.193 | −32.5 %     |              1.096 | −5.8 %     |        0.152 | −5.6 %      |               0.153 | +12.5 %    |
| schema-expand.sql                     |       2.764 | −40.5 %     |              2.815 | −3.1 %     |        0.362 | −10.8 %     |               0.368 | +0.3 %     |
| schema-next.sql                       |       3.359 | −39.1 %     |              2.908 | −6.4 %     |        0.409 | −17.7 %     |               0.404 | +7.2 %     |
| schema-renamed.sql                    |       2.831 | −49.5 %     |              2.802 | −4.4 %     |        0.382 | −21.6 %     |               0.363 | −3.5 %     |
| schema.sql                            |       1.489 | −47.8 %     |              1.545 | −1.8 %     |        0.257 | −23.3 %     |               0.259 | −0.4 %     |
| **Sum of medians**                    |  **14.094** | **−41.6 %** |         **13.488** | **−4.9 %** |    **2.044** | **−18.5 %** |           **2.046** | **+1.7 %** |

In the full run, the other demo operations are also faster than DIA-01: `toDatabaseSchema` sums to 5.818 ms (−41.5 %; the only slower document, `blog/posts.uncut.sql`, is +1.5 %, 0.202 against 0.199 ms) and `analyzeSchema` sums to 13.565 ms (−43.1 %, every document faster).

Synthetic schema (3 samples, 0 warm-up):

| Operation                     | 200 tables | DIA-01 baseline | Change  | 25 tables | DIA-02 gate | Change  |
| ----------------------------- | ---------: | --------------: | ------- | --------: | ----------: | ------- |
| parse                         |   1356.811 |        2936.923 | −53.8 % |   164.336 |     192.013 | −14.4 % |
| format (encode)               |    140.091 |         176.181 | −20.5 % |    15.807 |      18.653 | −15.3 % |
| toDatabaseSchema              |    490.905 |        1124.429 | −56.3 % |    59.593 |      61.234 | −2.7 %  |
| analyzeSchema                 |   1353.092 |        2961.792 | −54.3 % |   165.621 |     189.288 | −12.5 % |
| analyzeSchema, trailing error |   1349.276 |        3058.208 | −55.9 % |   161.620 |     174.899 | −7.6 %  |

Assembly construction, `node scripts/bench/grammar-assembly.ts` (30 samples, 0 warm-up), two runs:

| Run | Median (ms) | p95 (ms) | Min (ms) | Max (ms) | Gate median (ms) |
| --- | ----------: | -------: | -------: | -------: | ---------------: |
| 1   |       0.604 |    7.231 |    0.487 |    7.897 |            0.312 |
| 2   |       0.486 |    5.314 |    0.424 |    6.044 |            0.337 |

#### Type-check cost

Command: `npx tsc --noEmit -p tsconfig.json --extendedDiagnostics` for `libs/sqlite` (run from the repository root as `-p libs/sqlite/tsconfig.json`, the same project). Five sequential runs: 93,661 instantiations and 46,833 types on each run, check time 0.97, 0.97, 0.95, 0.93 and 0.97 s, total time 1.88, 1.68, 1.66, 1.66 and 1.70 s.

| Metric         | Pre-change | DIA-02 gate | DIA-03-11-b (recorded) | DIA-03-12 (median of 5) | Change vs gate   | Change vs pre-change | Threshold |
| -------------- | ---------: | ----------: | ---------------------: | ----------------------: | ---------------- | -------------------- | --------- |
| Types          |     32,849 |      44,346 |                 46,833 |                  46,833 | +2,487 (+5.6 %)  | +42.6 %              | —         |
| Instantiations |     62,526 |      88,190 |                 93,661 |                  93,661 | +5,471 (+6.2 %)  | +49.8 %              | ≤ 93,789  |
| Check time     |     0.71 s |      1.04 s |                 0.96 s |                  0.97 s | −0.07 s (−6.7 %) | +37 %                | ≤ 1.07 s  |
| Total time     |     1.60 s |      2.05 s |                      — |                  1.68 s | −0.37 s (−18 %)  | +5 %                 | —         |

**Same-session run at the gate commit.** It was not possible in this session: the runner's command filter refused both a temporary worktree at `4fc9be5` (`git worktree add`) and an extracted copy of its tree (`git archive`) outside the repository, as in DIA-03-6, DIA-03-8 and DIA-03-9. Instantiations are deterministic, so the gate's 88,190 is exact. The ratio is only needed when check time exceeds 1.07 s; the median of five, 0.97 s, is under it without that allowance. For reference, the DIA-03-1 session measured the gate commit at 0.91 s, and against that figure this run is +6.6 %, across sessions.

**Source only.** With the temporary tsconfig outside the repository (it includes `libs/sqlite/src/**/*.ts` and sets `typeRoots` to the repository's `node_modules/@types`): 63,448 instantiations and 26,745 types, unchanged from DIA-03-11-b. The tests account for the other 30,213. Pre-change and gate source-only figures were not recorded; the first source-only figure, 64,135 at DIA-03-4, is 687 above today's.

No "excessively deep" or "possibly infinite" error was reported, by either configuration.

**Hover (G2).** Repeated with the gate's method: a script loads `libs/sqlite/tsconfig.json` into the TypeScript 5.9.3 language service, adds a virtual probe in `libs/sqlite/tests/` (never written) and prints `getQuickInfoAtPosition`. The probe has no diagnostics. `Value<typeof mini.createTableStatement>` is still `never` (a document, as at the gate). The decoded type of `mini.createTableStatement` and `Value<typeof mini.createTableStatementGrammar>` show `CreateTable<SqliteTableDefinition<MiniExpression, { Comment: Codec<CommentConstraint, never, never>; Check: Codec<CheckColumnConstraint<MiniExpression>, never, never>; …; References: Codec<ReferencesColumnConstraint>; … }, SqliteTableConstraintMembers<...>>> | CreateTableAs<...>`. A narrowed column shows `ColumnDefinition<ColumnConstraintOf<{ … }>>`, a constraint `ColumnConstraintOf<{ … }>` and a narrowed CHECK expression `MiniExpression`. Every level is a named type, with no anonymous expansion and no `any`. The differences from the gate follow from DIA-03: the third type argument (the table constraint record, shown as `SqliteTableConstraintMembers<...>`), and `References` typed as `Codec<ReferencesColumnConstraint>` since DIA-03-8.

#### Thresholds

| Rule (source)                                       | Measured                                                                                                               | Threshold                                             | Result                            |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | --------------------------------- |
| Demo sums (slice 10, G6)                            | parse −41.6 % / −4.9 %, format −18.5 % / +1.7 % (vs DIA-01 / vs gate)                                                  | ≤ +10 %                                               | Pass                              |
| Single demo median (slice 10, G6)                   | worst +12.5 % (format of `users.uncut.sql` vs gate, note 1); worst vs DIA-01 +1.5 % (`toDatabaseSchema`, `blog/posts`) | ≤ +25 %                                               | Pass                              |
| Synthetic medians (slice 10, G6)                    | parse −53.8 % / −14.4 %, format −20.5 % / −15.3 %; every synthetic operation faster                                    | ≤ +15 %                                               | Pass                              |
| Assembly (slice 10, G6)                             | median 0.49–0.60 ms, about +55 % to +95 % on the gate (note 2)                                                         | ≤ 10 ms                                               | Pass                              |
| Instantiations (Decision 10, end of DIA-03)         | 93,661                                                                                                                 | ≤ 93,789                                              | Pass, 128 under                   |
| Check time (Decision 10, end of DIA-03)             | 0.97 s (median of 5)                                                                                                   | ≤ 1.07 s, or same-session ratio vs `4fc9be5` ≤ +6.3 % | Pass, without the noise allowance |
| Deep or infinite instantiation errors (Decision 10) | none                                                                                                                   | none                                                  | Pass                              |
| Hover (G2)                                          | named types at every level                                                                                             | named types                                           | Pass                              |
| Breaking changes documented (Decision 11)           | every change in the entry-point diff from `4fc9be5` has a README entry (below)                                         | all                                                   | Pass                              |

Notes:

1. The format medians that are slower than the gate are all on documents under 0.41 ms: `users.uncut.sql` +12.5 % (+17 µs), `schema-next.sql` +7.2 % (+27 µs) and `accounts.uncut.sql` +5.6 % (+8 µs), while the format sum is +1.7 %. The same documents are 5.6–34.3 % faster than DIA-01. Encoding a statement now goes through the statement member's tag index (DIA-03-11-b) and the per-assembly name codecs of the lexical record instead of module constants, which adds at most a few lookups per statement. At this scale the 30-sample medians move by about as much from run to run: `accounts.uncut.sql` format is 0.136 ms in the full run and 0.151 ms in the gate-configuration run of the same session. This is an accepted trade-off and stays far inside the +25 % threshold.
2. Each `sqliteGrammar()` call now also builds the lexical record (names, CREATE headers, type names, table reference, foreign-key and index leaves), passes the `lexicon` hook a fresh copy of SQLite's words, folds and copies its result into private Sets and a frozen copy, builds both constraint member records over that record, and builds and checks the statement member record and its tag index. That is DIA-03's per-assembly lexical state (Decision 7) and statement kinds as data (Decision 9), both intended. The median roughly doubles but stays about 17× under the 10 ms threshold. The p95 and maximum (5.3–7.9 ms) come from one or two slow samples per run, as at the gate (max 5.9–7.7 ms there). The benchmark has no warm-up, so these are most likely cold calls or garbage collection. They are also under 10 ms.

The parse and synthetic speed-ups since DIA-01 date from DIA-02 (expression and query codecs built once per grammar, see the gate). DIA-03 kept them: against the gate, every demo parse and every synthetic operation is faster.

#### Breaking changes

`git diff 4fc9be5 -- libs/sqlite/src/index.ts libs/sqlite/src/tokens.ts libs/sqlite/src/create-table.ts libs/sqlite/src/language-service.ts` shows:

- `create-table.ts`: unchanged.
- `language-service.ts`: `analyzeSchema` reads names with `grammar.lexical.names.nameIdentifier` instead of importing `nameIdentifier`. Its signature and behavior are unchanged.
- `tokens.ts` and `index.ts`: `identifier`, `columnType`, `tableReference` and `foreignKeyClause` are now fields of the default grammar's `lexical` record, declared with their former types. The [DIA-03-6 entry](../libs/sqlite/DEVELOPMENT.md#breaking-changes) records this, and compile-only checks confirm the types.
- `index.ts`: `StatementRules` is gone (renamed `SqliteStatementRules`, DIA-03-11-b entry). Its old signature is now given as of the gate, `StatementRules<CreateTableBody, E, R>`, with DIA-03-1's added `Self` noted.
- `index.ts` additions: `LexiconOverride`, `TableConstraintsOverride`, `SqliteLexicon`, `TaggedTableConstraintMembers`, `sqliteStatementMembers`, `SqliteStatementMembers`, `StatementMember`, `StatementMembers` and `StatementOf`. These are additive.

The exports re-exported unchanged from the gate's `index.ts` also changed where their modules changed. The README already recorded `TriggerAction`/`CreateTrigger` (DIA-03-4), `SqliteGrammarRules` (DIA-03-6), the expression family (DIA-03-7), the constraints and CREATE TABLE factories (DIA-03-8), the query and INDEX/VIEW/TRIGGER factories and `SqliteStatementSources` (DIA-03-9), and `statementBodyRule` (DIA-03-11-b). One entry was missing and is added: `SqliteGrammar` has a third type parameter, `TableMembers` (defaulted), and new required `tableConstraints` (DIA-03-2) and `statements` (DIA-03-11-b) fields, which hand-built grammar values must provide. The type parameters added by DIA-03-1 (`Self` on the statement types, `SqliteSchemaStatements` and `SqliteStatementSources`) and DIA-03-2 (`TableMembers` on `SqliteGrammarOverrides`, `DerivedSqliteGrammarOverrides` and `SqliteTableDefinition`) all have defaults that reproduce the gate types, so they need no entry.

**Outcome: DIA-03 is closed.** Every threshold passes, the regressions (assembly median, three small format medians) are explained, and every breaking change of the published entry points is in the README.

## DIA-08: shared components and conformance suite

Slices of [ADR 0008](adr/0008-shared-components-and-conformance-suite.md) Decision 5.

### DIA-08-2: precedence memo and migration-run validation

**Precedence memo.** `memoizeByPrecedence` is defined once in `libs/codec/src/memo.ts` and exported from `@uncutsql/codec`. The copies in `libs/sqlite/src/codecs/expression/operators.ts` and `libs/postgresql/src/codecs/expression/precedence.ts` are deleted; `binary-expression.ts`, `expression-rule.ts` (SQLite) and `expression-family.ts` (PostgreSQL) import it from codec. Neither dialect exported it publicly, so nothing breaks.

**Migration-run validation.** `libs/core/src/executor.ts` adds `MigrationRun`, `migrationRun`, `continuesRun` and `nextMigration` with the ADR 0008 Decision 2 signatures. Their bodies are the checks both drivers' `runMigrations` duplicated (IDs, baseline and checksums; the history tip under the write transaction; the next file). Both drivers call them and keep their error types, messages, reserved-name checks and database access. Each passes its `node:crypto` SHA-256 function, so core has no Node import.

**Tests.** `libs/codec/tests/memo.test.ts` (one build per precedence; separate memos are distinct) and `libs/core/tests/executor.test.ts` (a baseline after a checkpoint, down without its checkpoint, a gap in IDs, empty or NUL SQL, a checksum mismatch, a tip behind the checkpoint, next-file selection up and down). Driver tests pass unchanged, PostgreSQL natively (92 tests, none skipped).

**Type cost.** Command as in DIA-03-12: `npx tsc --noEmit -p libs/sqlite/tsconfig.json --extendedDiagnostics`.

| Project       | DIA-03-12 | Before this slice (HEAD `1c80167`) |  After | Δ vs before |
| ------------- | --------: | ---------------------------------: | -----: | ----------: |
| `libs/sqlite` |    93,661 |                             94,153 | 94,153 |           0 |

Types are 47,246 before and after; check time 0.97–1.00 s. The +492 since DIA-03-12 predates this slice: it comes from the commits that touched `libs/sqlite` afterwards (namespaces in the schema model, the core language-service contract). The "before" figure was measured in the same session by temporarily restoring the local SQLite memo. `libs/postgresql` (`-p libs/postgresql/tsconfig.json`) measures 54,086 instantiations and 37,866 types after the slice; DIA-03 recorded no PostgreSQL figure.

### DIA-08-3: conformance package and grammar checks

**Package.** `libs/conformance` (`@uncutsql/conformance`, private, no build) exports `RuleFixture`, `RuleCorpus`, `TextRule`, `Enumeration`, `rulesOf`, `coverage`, `grammarConformance`, `captureIsolation` and `assertIndependent` ([README](../libs/conformance/README.md)). Two deviations from the ADR 0008 signatures: `captureIsolation` also returns the captured `corpus`, which PostgreSQL's interleaving test compares against, and `assertIndependent` also asserts every record field of each instance frozen (PostgreSQL checked this locally).

**Adoption.** Both conformance files call `grammarConformance`, `captureIsolation` and `assertIndependent`; their corpora and dialect-specific tests are unchanged. SQLite enumerates with `{ data: ["lexicon"], nested: ["lexical"] }`, PostgreSQL with `{ data: ["lexicon"], trivia }`.

| Conformance file                  | Rules before | Rules after | Tests before | Tests after |
| --------------------------------- | -----------: | ----------: | -----------: | ----------: |
| SQLite (SQLite and mini, 58 each) |          116 |         116 |          242 |         242 |
| PostgreSQL                        |           33 |          33 |           40 |          71 |

Rule names were compared from the per-rule test names of both runs; they are identical.

SQLite's test names are byte-identical before and after. PostgreSQL gains the JSON-restoration test per rule (+33) and drops two tests now covered by the suite: its harness self-test (mirrored in `libs/conformance/tests`) and the valid-fixture round trip (the `schema` rule's accepted inputs are those files). Stricter than before: SQLite records, including the nested lexical records, are now asserted frozen; they all are.

**Boundaries.** `scripts/check-codegen-boundaries.ts` adds `conformance: ["codec", "core"]` and the `conformance` edge of `sqlite` and `postgresql`. It reports any `src/` import of `@uncutsql/conformance` and any non-dev manifest entry for it, and bans `pg`, `embedded-postgres` and `node:sqlite` from every conformance source. Checked against a scratch `libs/` tree with each violation.

**Type cost.** No `libs/codec` or dialect `src/` file changed, so instantiation counts are unchanged.

### DIA-08-4: model checks and corpus exports

**Suite.** `@uncutsql/conformance` adds `SchemaFixture` (`file`, `text`), `DialectUnderTest<Ast, Plan = unknown>` and `modelConformance(name, subject)`. Fixed types: `dialect` is `Dialect<Ast, Plan, Error>` (no requirement, errors extend `Error`) and `fromDatabaseSchema` returns `Effect<Ast, Error>`. `Plan` deviates from the ADR's `Dialect<Ast, unknown, Error>`: `encodeMigration` takes the plan as a parameter, so a record with a concrete plan type is not assignable to `unknown`; it is inferred at the call site. `modelConformance` registers one test that the corpus is non-empty with unique files, then two per fixture: `parse → format → parse` gives an equal AST and stable formatting; the model chain through JSON and `decodeDatabaseSchema` returns an equal model, an empty diff and no procedures. Self-tests (`libs/conformance/tests/model.test.ts`) use a synthetic dialect: a `fromDatabaseSchema` that drops a column fails, a lossy `format` fails, an invalid model fails.

**Corpora.** Each dialect exports `./conformance` → `tests/conformance/corpus.ts` in `exports` only (not in `publishConfig.exports`; `files` stays `dist`), asserted by a test in each conformance file. PostgreSQL's corpus is `tests/fixtures/schema/valid/*.sql` (11 files). SQLite's is the new `tests/fixtures/schema/valid/` (5 files in `main`: tables, indexes, views, triggers, `main`-qualified and quoted names) plus the demo's top-level `apps/demo/examples/*.sql` (4 files); a test checks each object kind appears.

**Adoption.** PostgreSQL's former model-chain test is replaced by the suite call. SQLite's chain now goes through `decodeDatabaseSchema` and the diff; every fixture passes, so no fixture is excluded and no follow-up is needed. `libs/sqlite/tests/database.test.ts`'s JSON restoration test stays as a unit test.

| Conformance file | Tests before | Tests after |
| ---------------- | -----------: | ----------: |
| SQLite           |          242 |         263 |
| PostgreSQL       |           71 |          95 |

**Type cost.** No `libs/codec` or dialect `src/` file changed, so instantiation counts are unchanged.

### DIA-08-5: native migrations through the executors

**Suite.** `@uncutsql/conformance` adds `NativeTargets`, `MigrationUnderTest<Ast, Plan, E>` (the executor is `MigrationExecutor<E>`, no requirement) and `migrationConformance(name, subject)`, as ADR 0008 Decision 3 check 4 specifies. Verification goes through the executor: each `apply` receives a verifier that fails on a non-empty `diffDatabases`, and the check asserts the executor called it with stage `desired`. Two choices the ADR left open:

- **Rollback down SQL.** File 2 drops every object, so `planDownMigration` returns "unavailable". Its `down.sql` is file 1's script instead (the same baseline → schema transition).
- **Rollback verification.** Both drivers verify a rollback against the snapshot recorded by file 1, never against `desired`. After the rollback, the check asserts checkpoint `{ id: 1, sha256 }`, then applies file 1 alone. That no-op verifies the live model against the schema's model.

Self-tests (`libs/conformance/tests/migration.test.ts`) use a synthetic dialect whose script is the JSON of the target model, and an in-memory executor built on core's run validation. They cover: the full suite passes; a wrong `dialect` string fails; a missing `rollback` gives one skipped test per schema, with its reason; an empty `skip` throws; a `skip` reason skips every native test but not the dialect test; an executor that never verifies `desired` fails; a teardown that leaves a table fails.

**Callers.** `libs/sqlite-driver/tests/conformance.test.ts` uses one temporary directory per check, with `skip: false`. `libs/postgresql-driver/tests/native.test.ts` derives `targets` from `nativeServer()`, after the version test. Both drivers get the devDependency, and the boundary script gains `sqlite-driver` and the `postgresql-driver` → `conformance` edge.

| Run                     | Schemas | Result                                               |
| ----------------------- | ------: | ---------------------------------------------------- |
| SQLite                  |       9 | all pass                                             |
| PostgreSQL (embedded)   |      11 | all pass; `native.test.ts` 67 → 79 tests             |
| `UNCUTSQL_POSTGRES=off` |      11 | the dialect test passes; 11 skipped with `offReason` |

No divergence was found, so no follow-up is needed. No `libs/codec` or dialect `src/` file changed, so instantiation counts are unchanged.

### DIA-08-6: coexistence and closure

**Suite.** `coexistence(subjects, baselines?)` and `snapshotOutputs(subject)` implement ADR 0008 Decision 3 check 5. Choices the ADR left open:

- **Subject type.** `CoexistingDialect` replaces `DialectUnderTest<unknown>`: `Dialect` takes its AST and plan types invariantly, so SQLite and PostgreSQL records do not fit one `DialectUnderTest<unknown>` record. Its members are declared as methods (bivariant parameters) and are the ones the check calls.
- **Snapshot before import.** Tests run after module load, so the snapshot taken before PostgreSQL's dynamic import comes from `snapshotOutputs` at load and is passed as a baseline; the registered snapshot test must equal it.
- **Outputs.** Per schema: `format(parse(text))`, the model JSON and `format(fromDatabaseSchema(model))`. Interleaving is per operation: for each fixture index, every subject parses, then every subject formats, derives its model, restores and formats.

Self-tests (`libs/conformance/tests/coexistence.test.ts`) use two synthetic dialects: independent ones pass in both orders, with a baseline; a casing switch shared between them fails both orders.

**Caller.** `apps/demo/tests/coexistence.test.ts` imports SQLite statically, takes its baseline, imports PostgreSQL and its corpus dynamically, and calls `coexistence` with both corpora (9 SQLite and 11 PostgreSQL schemas). It also checks `sqliteGrammar()`, SQLite's default `grammar` and `postgresqlGrammar()` with `assertIndependent` on `createTable` and `columnConstraint`. All 6 tests pass; the demo gains the devDependency.

**Checks.** `libs/conformance/src` names no dialect and imports no driver, `pg`, `embedded-postgres` or `node:sqlite`, and no `src/` directory imports `@uncutsql/conformance` (both by `rg`). No `libs/codec` or dialect `src/` file changed.

**Closure.** Both dialects pass the grammar, model and coexistence checks, and both drivers the native checks. The two extractions each have two consumers: `memoizeByPrecedence` (both dialects) and core's run validation (both drivers).

## DIA-10: MySQL schema subset

Slices of [ADR 0009](adr/0009-mysql-schema-subset.md).

### DIA-10-2: package scaffold and trivia

**Package.** `libs/mysql` mirrors `libs/postgresql`'s manifest, tsconfig and tsdown config with the dependencies of ADR 0009 Decision 2 and no native-testing or conformance export. Its exports are `.` and `./tokens`; `index.ts` has no `dialect` record. `pnpm install` added the importer to `pnpm-lock.yaml`.

**Trivia.** `skipMysqlTrivia` and `trivia` implement ADR 0009 Decision 3. A `--` starts a comment only before whitespace, a control character or the end of input. `/*!` and `/*+` stop the skip and are committed errors with their own messages, and so is an unterminated `/*`. The lexical layer reuses no SQLite or PostgreSQL code.

**Boundaries.** `scripts/check-codegen-boundaries.ts` gains the `mysql` edges, extends the driver ban to `libs/mysql/src` and bans `mysql`, `mysql2` and `mysql-memory-server` in the client pattern. No file under `libs/core`, `libs/codec`, `libs/sqlite` or `libs/postgresql` changed.

**Type cost.** Command: `npx tsc --noEmit -p tsconfig.json --extendedDiagnostics` from `libs/mysql`.

| Project      | Instantiations | Types | Check time |
| ------------ | -------------: | ----: | ---------: |
| `libs/mysql` |          6,586 | 4,292 |     0.13 s |

### DIA-10-3: lexical layer

**Files.** `src/lexer/{keywords,lexicon,identifier,strings,numbers,operators}.ts` and `src/codecs/lexical.ts` implement ADR 0009 Decision 3. All codecs have `R = never`. No code is copied from SQLite or PostgreSQL.

**`./tokens` API.** `lexeme`, `keyword`, `punctuation` (`( ) , . ;`), `operator`, `stringValue`, `numberValue`, `identifier` (bare unless reserved, or backticked), `quotedName` (backticks only), `qualifiedName` (`name(.name)*` as a string array; any word after `.`), `mysqlNames(lexicon)` (the three name codecs of a lexicon, built from a private copy), `callee(name)` (a function name with `(` directly after it, written `name(`), `reservedKeywords`, `nonReservedKeywords`, `mysqlLexicon`, `copyLexicon`, `freezeLexicon` and the `MysqlLexicon` and `MysqlNames` types. The root entry point is unchanged.

**Decisions.**

- The token guard of `lexeme` rejects `"`, `@`, `$`, a non-BMP character, `N'`, `X'`, `B'`, `_word'` and the rejected operators at any token start, so each is a committed error in every position.
- A digit-leading word in a name position runs the number scanner: a valid number fails uncommitted, so alternatives can read it as a number; `1abc`, `1e` and `0x1F` give the number scanner's committed error.
- `0x` and `0b` get their own message only in lower case, as MySQL reads them; `0X1` is a digit-leading name.
- `_utf8mb4 'x'` with a space before the string is not detected as an introducer: the name is read and the next rule fails on the string.
- `callee` reports trivia between the name and `(` as a committed error at the end of the name.
- No grammar position needs a per-position exclusion set yet; `mysqlNames` excludes the reserved set from `identifier` and nothing from `memberIdentifier`. DIA-10-5 adds sets where its rules become ambiguous.
- The keyword arrays were written from the MySQL 8.4 manual without access to a server or the page in this session: 8.4's additions (`QUALIFY` and `TABLESAMPLE` reserved; `AUTO`, `BERNOULLI`, `GTIDS`, `LOG`, `MANUAL`, `PARALLEL`, `PARSE_TREE`, `S3`) are included, and 8.4's removed `MASTER_*` options are excluded, including `MASTER_BIND` and `MASTER_SSL_VERIFY_SERVER_CERT`. DIA-10-7's native test against `INFORMATION_SCHEMA.KEYWORDS` is the check.

**Tests.** `tests/lexical.test.ts`, 31 tests; the package has 64, all passing.

**Type cost.** Same command as DIA-10-2.

| Project      | Instantiations | Types | Check time |
| ------------ | -------------: | ----: | ---------: |
| `libs/mysql` |          8,647 | 5,632 |     0.16 s |

### DIA-10-4: type names and charsets

**Files.** `src/codecs/type-name.ts` (`typeName()`, the AST `TypeName`), `src/model/data-type.ts` (`toDataType`, `fromDataType`, `DataType`) and `src/model/charsets.ts` implement ADR 0009 Decision 4 (Types) and the static part of Decision 5. Nothing is exported from the package entry points yet; DIA-10-5 assembles the grammar.

**AST and model.** The AST holds the canonical name and only the declared parameters (`precision`, `scale`, `length`, `fsp`, `values`, `unsigned`, and lower-cased `charset`/`collation`), so the formatter writes one spelling: `INT UNSIGNED`, `DECIMAL(8, 2)`, `VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`, `ENUM('a', 'b')`; `SIGNED` is dropped. `toDataType` fills the defaults and checks ranges; `fromDataType` writes every parameter except `fsp` 0.

**Decisions.**

- `float(p)` is resolved in the codec: `FLOAT` for p 0–24, `DOUBLE` for 25–53, a committed error above 53.
- `SIGNED` is accepted on `decimal`, `float` and `double` too, as MySQL does; it has no meaning there.
- `CHARACTER SET`/`CHARSET` and `COLLATE` are parsed after every type; on a type without a charset they are a `toDataType` diagnostic. Charset and collation names may be words, backticked names or strings.
- Range diagnostics in the model: `decimal` precision 1–65 and scale 0–30 ≤ precision, `fsp` 0–6, `char`/`binary` ≤ 255, `varchar`/`varbinary` ≤ 65,535 (the charset- and row-size-dependent limits are left to the server), `enum` 1–65,535 values and `set` 1–64.
- Besides the forms the ADR lists, `INT1`–`INT8`, `MIDDLEINT`, `FLOAT4`, `FLOAT8`, `VARCHARACTER` and the `BYTE` attribute are named committed errors. A repeated `SIGNED`/`UNSIGNED` is one too.
- `resolveCharsetPair` canonicalizes names (lower case, `utf8` → `utf8mb3`, `utf8_…` → `utf8mb3_…`), implies the charset from a collation and the default collation from a charset, and reports `binary`, unknown names and mismatches. Inheritance is DIA-10-8.
- The collation table was written from the MySQL 8.4 manual without a server: 2 `ascii`, 8 `latin1`, 28 `utf8mb3` and 89 `utf8mb4` collations. DIA-10-7's native test against `INFORMATION_SCHEMA.COLLATIONS` is the check.

**Tests.** `tests/type-name.test.ts` (9 tests) and `tests/charsets.test.ts` (5); the package has 78, all passing.

**Type cost.** Same command as DIA-10-2. The increase comes from the `Effect.gen` decoders of the type name.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         23,292 | 13,137 |     0.45 s |

### DIA-10-5: expressions and the first assembly

**Files.** `src/codecs/expression/` holds the precedence table (`precedence.ts`), the member machinery (`members.ts`, `expression-family.ts`), the AST (`types.ts`), the cast types (`cast-type.ts`) and the members (`mysql-members.ts`). `src/grammar.ts` assembles `mysqlGrammar()`. The root entry point exports `grammar`, `expression` and the AST types; `mysqlGrammar` stays internal, and there is no `dialect` export.

**Machinery.** Same shape as PostgreSQL's (ADR 0003 Decision 4), reimplemented: a frozen member record keyed by node tag, one codec per level through `memoizeByPrecedence`, and an encoder that parenthesizes a node whose level is looser than its position. Levels are the manual's numbers (1 tightest, 16 loosest, primaries 0), including the out-of-scope levels 1, 3, 5, 8, 9 and 10. There is no restricted mode: MySQL's `DEFAULT (expr)` is parenthesized. The assembly copies the lexicon, builds names, type name and cast type once, ties the expression with `lazy` once and freezes the member records. It returns `{ castType, expression, lexicon, typeName }`, frozen.

**Decisions.**

- MySQL's grammar (`sql_yacc.yy`) is stricter than its precedence table at levels 11–12: `IN`, `LIKE` and `BETWEEN` take a `bit_expr` on their left, comparisons take a predicate on their right, and `IS TRUE|FALSE|UNKNOWN` applies to a whole `expr`. Each infix step therefore declares the loosest left operand it accepts; a looser one is a committed "parentheses" error, never a regrouping. So `a = b IN (1)`, `a = b BETWEEN 1 AND 2`, `a IN (1) IN (2)`, `a BETWEEN 1 AND 2 = b`, `a BETWEEN 1 AND 2 IS NULL` and `a IS TRUE = 1` need parentheses, while `a = b = c`, `a = b IS NULL` and `a IN (1) = b` read left to right as MySQL does.
- The encoder writes both operands of level-11 operators and the operands of `IS`, `IN`, `LIKE` and `BETWEEN` at level 10, so `a = b = c` is written `(a = b) = c`. `LIKE` patterns and escapes are `simple_expr`s: read and written at level 4, so `a LIKE b + c` is an error and `a LIKE (b + c)` keeps its parentheses.
- `CASE` carries level 12 as the task and the table say, so the encoder writes `(CASE … END) + 1`; decoding reads it as a primary anywhere.
- Prefix `NOT`, `-` and `+` are read in any operand position (`a = NOT b`), which MySQL rejects for `NOT`; the encoder parenthesizes them, so output stays valid.
- Synonyms are normalized: `!=` → `<>`, `MOD` → `%`, `SIGNED INTEGER` → `SIGNED`, `NAME()` → `NAME` for keyword functions. `CURRENT_TIME`, `CURRENT_TIMESTAMP`, `LOCALTIME`, `LOCALTIMESTAMP`, `UTC_TIME` and `UTC_TIMESTAMP` also take `(fsp)`.
- Function names keep their spelling and are written bare when they are plain words, since a backticked built-in name is a stored-function call. A backticked keyword before `(` (`` `date`(x) ``) is therefore a committed error. Reserved words start a call only for `CHAR`, `DATABASE`, `IF`, `INSERT`, `LEFT`, `MOD`, `REPEAT`, `REPLACE`, `RIGHT` and `SCHEMA`. `*` is read only in `COUNT(*)`. `CAST(` and every call require `(` directly after the name (`callee`).
- Rejections: `EXISTS` and query starts (`SELECT`, `WITH`, `VALUES`, `TABLE`) come from the subquery record (`rejectedSubqueries`), which also covers `(SELECT …)` and `IN (SELECT …)`. `INTERVAL`, `BINARY`, `CONVERT`, `MATCH`, and `EXTRACT(`, `POSITION(`, `ROW(` and the reserved window functions are rejected at a primary position; `FROM`/`USING` after call arguments (`TRIM`, `SUBSTRING`, `CHAR`) and `OVER` after a call are rejected by the call; `REGEXP`/`RLIKE`, `SOUNDS LIKE` and `MEMBER OF` by continuations; JSON operators and variables by the lexer guard. `CONVERT(…, type)` is rejected with `CONVERT … USING`.
- Collation names after `COLLATE` are words, backticked names or strings, folded to lower case.

**Tests.** `tests/expression.test.ts` (14 tests) and `tests/grammar.test.ts` (3, including the instrumented round trip of PostgreSQL's grammar test: one call per factory at assembly, no factory call and no operand request while reading or writing); `tests/package.test.ts` now expects the new root exports. The package has 95 tests, all passing.

**Type cost.** Same command as DIA-10-2.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         30,788 | 17,970 |     0.42 s |

### DIA-10-6: CREATE DATABASE, CREATE TABLE and the schema document

**Files.** `src/codecs/create-database.ts`, `src/codecs/create-table/` (`clauses.ts`, `types.ts`, `column-attributes.ts`, `table-elements.ts`, `table-options.ts`, `create-table.ts`) and `src/codecs/schema.ts` implement ADR 0009 Decision 4's CREATE DATABASE, CREATE TABLE, column definition, table constraint and index forms. The assembly adds `columnAttribute(s)`, `columnDefinition`, `tableElement(s)`, `tableOption(s)`, `createDatabase`, `createTable`, `statement(s)` and `schema`; the three member records are built once and frozen. The root entry point adds `createDatabase`, `createTable`, `schema` and the AST types. `charsetName` is now exported from `type-name.ts` for the option values.

**Decisions.**

- AST: `CONSTRAINT symbol` is `constraint`; `name` is the index name (`UNIQUE`, `INDEX`, `FOREIGN KEY`). A bare `CONSTRAINT` names nothing and is dropped. `CreateDatabase.keyword` keeps `DATABASE`/`SCHEMA`; the statement record's `DATABASE` member lists both as `keywords`.
- `DEFAULT` has three shapes under one tag: `{ literal }` (a signed number keeps its text without `+`), `{ now }` and `{ expression }`. `now` and `ON UPDATE` hold only the precision: `CURRENT_TIMESTAMP`, `LOCALTIME`, `LOCALTIMESTAMP` with optional `([fsp])` and `NOW([fsp])` are written `CURRENT_TIMESTAMP[(fsp)]`. Typed-literal defaults (`DATE '…'`), which MySQL accepts, are named errors.
- A generated column's `AS (…)` must directly follow the type, as `field_def` in MySQL's grammar requires; elsewhere it is a committed error.
- Canonical output: `UNIQUE [KEY]` → `UNIQUE`, `KEY` → `PRIMARY KEY` (column); `UNIQUE [INDEX|KEY]` → `UNIQUE KEY`, `KEY name` → `INDEX name` (table); options as `ENGINE = InnoDB`, `CHARACTER SET = cs`, `COLLATE = coll`, space-separated; elements one per line. Option names and engine are lower-cased; `ASC` is kept when written.
- Named errors beyond Decision 4's list: an index name after `PRIMARY KEY`, `COLLATE` after other column attributes (MySQL accepts it anywhere), and the table options `AVG_ROW_LENGTH`, `CHECKSUM`, `CONNECTION`, `DELAY_KEY_WRITE`, `MAX_ROWS`, `MIN_ROWS`, `PACK_KEYS`, `PASSWORD`, `STORAGE`. `SET DEFAULT` is a named error and its fixture is in `rejected/invalid`, as InnoDB rejects the table.
- `CREATE INDEX` and `CREATE VIEW` still fail with the statement dispatcher's "other statements are not supported"; DIA-10-9 and DIA-10-10 add members.

**Fixtures.** `tests/fixtures/schema/`: 10 valid, 10 `rejected/invalid` and 19 `rejected/out-of-scope` files, written for native MySQL 8.4 and not yet run against a server (DIA-10-7 is the check). Every rejected file fails; out-of-scope ones fail with a message naming the form.

**Tests.** `tests/conformance.test.ts` (grammar conformance over 30 rules, isolation snapshot, `assertIndependent` over three instances), `tests/create-table.test.ts` (14), `tests/create-database.test.ts` (5) and `tests/types.typecheck.ts`. There is no `./conformance` export or `modelConformance` yet: both need the model (DIA-10-8). The package has 178 tests, all passing.

**Type cost.** Same command as DIA-10-2.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         38,981 | 22,860 |     0.52 s |

### DIA-10-7: native harness

**Files.** `libs/mysql/tests/native/download.ts` (pinned archive, SHA-256 check, cache), `tests/native/server.ts` (environment rules, embedded and external servers), `tests/native/catalog.ts` (`INFORMATION_SCHEMA` snapshot) and `tests/native.test.ts` (native checks and unit tests of the configuration and downloader). `mysql2` 3.24.6 is a test-only devDependency; `src/` imports no MySQL client. The package export `./native-testing` points at `tests/native/server.ts`.

**Measurements** (macOS 26, arm64):

- Archive: 165,361,031 bytes, SHA-256 checked before extraction (its MD5 matches the published value).
- Cache: `$TMPDIR/uncutsql-mysql/8.4.13.1-darwin-arm64`, reused without network access on later runs.
- Embedded startup (`startupMs`, download, extraction, `--initialize-insecure` and first connection): 8,868 ms on the first run with an empty cache, 1,989 to 2,038 ms with the cached tree.
- `@@lower_case_table_names`: 2.
- TCP listener and X plugin: off (`skip_networking` = 1, no active `mysqlx` plugin).
- Native suite (`node --test tests/native.test.ts` from `libs/mysql`, cached tree): 69 tests in 6.4 s. It took 36 s before `stop()` cancelled its 30 s kill timer, which kept the process alive after a prompt exit.

**Native items.** Item 1 asserts `VERSION()` = `serverVersion` ('8.4.13') and the Decision 1 settings. Item 2 compares `INFORMATION_SCHEMA.KEYWORDS` with both keyword arrays. Item 3 compares `CHARACTER_SETS` and `COLLATIONS`, restricted to `ascii`, `latin1`, `utf8mb3` and `utf8mb4`, with `defaultCollations` and `collationCharsets`, and checks that the `utf8` alias and every `utf8_…` collation name resolve as `canonicalCharset`/`canonicalCollation` do. Item 4 runs every fixture: valid and out-of-scope files execute, `rejected/invalid` files fail, and out-of-scope files stay rejected by the parser. Item 5 compares the snapshot of each valid fixture with that of its formatted form, each on a fresh database. Model fidelity (item 6) waits for the model (DIA-10-8).

**Catalog snapshot.** `catalogSnapshot(client, databases)` reads `SCHEMATA`, `TABLES`, `COLUMNS`, `STATISTICS`, `TABLE_CONSTRAINTS`, `KEY_COLUMN_USAGE`, `REFERENTIAL_CONSTRAINTS`, `CHECK_CONSTRAINTS` and `VIEWS` for the per-check database and the databases the fixture created. Every occurrence of the per-check database name in a value becomes `<default>`, and rows are sorted by their JSON text. A test checks that the snapshot is stable across runs and changes with each compared part.

**Corrections from the server.**

- `keywords.ts`: `OJ` and `SOURCE_CONNECTION_AUTO_FAILOVER` added as non-reserved. The reserved list matched.
- `charsets.ts`: none; the 127 collations, their charsets and the four default collations match.
- `valid/empty-statements.sql`: MySQL rejects an empty statement before or between statements (`;` first: "Query was empty"; `;;` mid-document: ER_PARSE_ERROR) and accepts trailing ones. The fixture keeps only trailing empty statements; the parser still accepts the other positions (`tests/create-table.test.ts`).
- `rejected/invalid/set-default.sql` moved to `rejected/out-of-scope/`: InnoDB 8.4.13 accepts `ON DELETE SET DEFAULT` and stores it (`DELETE_RULE = 'SET DEFAULT'`, no warning), contrary to the manual and ADR 0009 Decision 4. The parser's named error still says "InnoDB rejects it"; correcting that message and the ADR is left to a later slice.

Fixtures are now 10 valid, 10 `rejected/invalid` and 22 `rejected/out-of-scope` files.

**Type cost.** Same command as DIA-10-2.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         45,150 | 26,632 |     0.65 s |

### DIA-10-8: model, databases, tables, constraints and charsets

**Files.** `libs/mysql/src/database.ts` (`toDatabaseSchema`, `fromDatabaseSchema`), `src/model/identity.ts`, `names.ts`, `namespaces.ts`, `tables.ts`, `constraints.ts`, and the option-level resolution in `src/model/charsets.ts`. `tests/conformance/corpus.ts` is exported in development as `@uncutsql/mysql/conformance`. Tests: `tests/database.test.ts`, `modelConformance` in `tests/conformance.test.ts` with a test-local, unexported dialect record, and native item 6 in `tests/native.test.ts`.

**Model shape.**

- Namespace: `{ identity: { name }, name, options }`; options are `mysql:charset` and `mysql:collation`, both or neither. Tables in the connection's database have no `schema`.
- Column constraints, in a fixed order whatever the attribute order: `Generated { expression, storage }`, `NotNull`, `Default { literal | now | expression }`, `OnUpdate { now }`, `AutoIncrement`, `Check { name?, expression }`. Explicit `NULL` is the default and not modeled.
- Table constraints: `PrimaryKey { parts }` (column `PRIMARY KEY` and the element give one model; its `CONSTRAINT` name is dropped, since MySQL always names it `PRIMARY`), then `ForeignKey { name?, index?, columns, database?, referencedColumns, table, onDelete?, onUpdate? }` and `Check` in source order. A foreign key's `database` is its qualifier or else the child table's database, as MySQL resolves it. Referential actions keep their spelling, since `REFERENTIAL_CONSTRAINTS` reports `NO ACTION` and `RESTRICT` apart.
- Key parts: `{ column, length?, order? }` or `{ expression, order? }`; `ASC` is omitted, column names folded.

**Indexes modeled in this slice.** Native item 6 compares `STATISTICS`, so the model must carry the fixtures' `UNIQUE` and `INDEX`/`KEY` elements to restore an equal catalog. They map to `DatabaseIndex` keyed by folded name. An unnamed `UNIQUE` takes the `CONSTRAINT` symbol, or else the first key part's column (`functional_index` for an expression), then `_2`, `_3`, … until free in the table. DIA-10-9 keeps `CREATE INDEX` and the native checks of that derivation beyond the current fixtures.

**Diagnostics.** `UndeclaredNamespace`, `SystemDatabase`, `DuplicateNamespace`, `IgnoredIfNotExists`, `RelationNameCollision`, `CaseCollision` (databases, or tables of one database), `CaseMismatch` (qualifiers and foreign-key targets), `InvalidCharset`, `InvalidDataType`, `MultiplePrimaryKeys`, `NullablePrimaryKey`, `UnknownColumn`, `MultipleAutoIncrement`, `AutoIncrementNotKey`, `DuplicateAttribute`, `ConflictingAttribute`, `DuplicateConstraintName`; `DuplicateColumn` and `DuplicateIndex` come from core's `validateDatabase` over folded keys.

**Native item 6.** For each valid fixture, `fromDatabaseSchema(JSON round trip of toDatabaseSchema(ast))` is formatted and executed; its catalog snapshot equals the original's, and every resolved column pair equals `COLUMNS.CHARACTER_SET_NAME`/`COLLATION_NAME`. An extra check covers inheritance from a declared `latin1` database, table `COLLATE` only, a column `CHARACTER SET` only, `utf8` and enum/set (8 resolved columns). All 12 pass against 8.4.13.1.

**Type cost.** Same command as DIA-10-2.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         48,345 | 29,008 |     0.99 s |

### DIA-10-9: indexes

**Files.** `libs/mysql/src/codecs/create-index.ts` (statement member `INDEX`, with `UNIQUE`, `FULLTEXT` and `SPATIAL` as dispatch modifiers), `src/model/indexes.ts` (naming moved from `tables.ts`, plus `withIndex`), the `CreateIndex` case of `toDatabaseSchema`. Tests: `tests/create-index.test.ts`, `tests/database.test.ts`, corpus rules `createIndex` and `statements.INDEX.codec`, fixtures `valid/indexes.sql`, `valid/create-index.sql` and four `out-of-scope/create-index-*.sql`.

**AST.** `{ _tag: "CreateIndex", database?, keyParts, name, table, unique }`. Key parts are the CREATE TABLE codec (`keyPartList`). The name is required; MySQL 8.4 has no `CREATE INDEX IF NOT EXISTS`.

**Model.** A `CREATE INDEX` appends its index to its table's model, so it equals the table-level declaration placed last. `fromDatabaseSchema` writes every index inside its `CREATE TABLE`.

**Derived names, checked against 8.4.13.1.** The server names keys in declaration order: an unnamed `UNIQUE` takes the first key part's column _as the column definition spells it_ (`UNIQUE (A)` on column `a` gives `a_5`), then `_2`, `_3`, … skipping only names of earlier keys. A later declared name equal to an earlier derived one fails with `ER_DUP_KEYNAME` (`UNIQUE (b), UNIQUE (b), INDEX b_2 (b)`). DIA-10-8 reserved every declared name first and used the key part's spelling; both are corrected. A native test compares the model's index names and uniqueness with `STATISTICS` for every valid fixture and a derivation table (`a`, `a_2`, `a_3`, `A_4`, `a_5`, `functional_index`, `functional_index_2`).

**Diagnostics.** `UnknownTable` (no earlier `CREATE TABLE`), `CaseMismatch` (target spelled differently only by case), `UndeclaredNamespace`, `UnknownColumn`, `DuplicateIndex` (now reported by the dialect, first occurrence kept) and `ReservedIndexName` (`PRIMARY`).

**Type cost.** Same command as DIA-10-2.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         49,024 | 29,591 |     0.70 s |

### DIA-10-10: views

**Files.** `libs/mysql/src/codecs/query/` (`types.ts`, `result-columns.ts`, `from.ts`, `select-core.ts`, `compound.ts`, `order-limit.ts`, `query.ts`), `src/codecs/create-view.ts` (statement member `VIEW`), `src/model/views.ts` and the `CreateView` case of `toDatabaseSchema`. `queryRule` is a factory of `mysqlGrammarRules`, built once in the assembly over the expression. Tests: `tests/query.test.ts` (7), `tests/create-view.test.ts` (6), corpus rules `query`, `createView` and `statements.VIEW.codec`, fixtures `valid/views.sql`, `invalid/view-column-count.sql` and four `out-of-scope/view-*.sql`.

**AST.** As PostgreSQL's (`libs/postgresql/src/codecs/query/`), with `database` for `schema`, `alias` for a result column's label, no `NULLS` order and join kinds `CROSS`, `INNER`, `LEFT`, `RIGHT`. `DISTINCT` after a set operator and `ALL` after SELECT are defaults and not kept. `LIMIT m, n` and `LIMIT n OFFSET m` give `{ limit: n, offset: m }`.

**Decisions beyond ADR 0009.**

- `INNER` and `CROSS` are synonyms in MySQL: both take `ON`, `USING` or neither, and the spelling is kept. A join after one without a condition is a committed error: MySQL's grammar nests it into the right operand (`a JOIN (b JOIN c ON …)`), which a left-associative AST cannot express.
- A result column other than a column reference needs `AS alias`: MySQL names it after its source text (`a+1`) and stores that name in `VIEW_DEFINITION`, so formatting would change the view. The rule applies to every SELECT core, since each core's names appear in the definition.
- A view column list must have as many names as the leftmost core has columns, when no `*` makes the count unknown (`ER_VIEW_WRONG_LIST`).
- `ALGORITHM`, `DEFINER` and `SQL` are dispatch keywords of the `VIEW` member, so `CREATE ALGORITHM = …` reaches the codec's named error; `OR REPLACE` are modifiers.
- Other committed errors: `DISTINCTROW`, `FROM DUAL`, `JSON_TABLE`, `PARTITION` selection, string aliases, `db.table.*`, a comma-separated FROM list.

**Model.** `{ identity, name, columns?, query }` with the query AST as written. An unqualified FROM table is in the target database, even in a qualified view, as in MySQL. A view and a table of one database collide (`RelationNameCollision`); a FROM table must be declared earlier (`UnknownTable`, `CaseMismatch`, `UndeclaredNamespace`); views and tables share case collision checks; `CREATE INDEX` on a view is `UnknownTable`. `fromDatabaseSchema` writes views after tables, sorted by their FROM dependencies (a cycle is an `EncodeError`), and compares restored views by identity.

**Native.** All 100 native checks pass on 8.4.13.1. A new check compares `INFORMATION_SCHEMA.VIEWS.VIEW_DEFINITION` of each valid fixture with that of its formatted form and of its JSON-restored model (5 views); the existing catalog checks also compare the views' `COLUMNS` and `TABLES` rows.

**Type cost.** Same command as DIA-10-2.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         53,077 | 32,557 |     0.78 s |

### DIA-10-11: closure of the schema subset

**Scope.** Documentation and checks only: no code changed, so the type cost is that of DIA-10-10. [ADR 0009](adr/0009-mysql-schema-subset.md) Decision 10 is complete; `docs/roadmaps/dialects.md` keeps DIA-10 in progress.

**Native suite.** `tests/native.test.ts` on the cached MySQL 8.4.13.1 server: 100 pass, 0 fail, 0 skipped. Wall time 8.6 s (test duration 8.5 s), with the archive already in the cache (the first run downloads about 165 MB).

**Greps** (case-insensitive, run at the start of this slice):

| Check                                                                         | Result                                                          |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `libs/core/src`: `mysql`, `charset` or `collation`                            | no matches                                                      |
| `libs/mysql`: `mariadb`                                                       | no matches                                                      |
| `libs/mysql/src`: imports of `mysql2`, `mysql-memory-server` or other clients | no matches; every import is `@uncutsql/*`, `effect` or relative |

**Follow-up.** Lowering with implicit DDL commits, the driver, semantic resolution and the language service each need a follow-up ADR. DIA-10 stays in progress until they are decided.

## DIA-10: MySQL migrations and driver

Slices of [ADR 0010](adr/0010-mysql-migrations-and-driver.md) Decision 10.

### DIA-10-14: derived names, supporting indexes and the canonical form

**Files.** `libs/mysql/src/migration/names.ts`, `src/migration/canonical.ts` and their exports in `src/index.ts` (no `dialect` export). The foreign-key key computation lives in `src/model/indexes.ts`, used by `tables.ts` and `src/database.ts`; `names.ts` re-exports `supportIndexes`. Tests: `tests/names.test.ts` (8), `tests/canonical.test.ts` (7), 3 new tests in `tests/database.test.ts`, and 26 native checks in `tests/native.test.ts` with their cases in `tests/native/migrations.ts`.

**API.**

- `constraintNames(table)`: the `CHECK`s and foreign keys in model order (column checks, then table constraints), each with its declared or positional name (`<table>_chk_<n>`, `<table>_ibfk_<n>`) and a `derived` flag.
- `renamedConstraintName(name, from, to)`: the post-`RENAME TABLE` rule for the `<from>_chk_` and `<from>_ibfk_` prefixes. The prefix match is case-sensitive.
- `supportIndexes(table)`: the rule of ADR 0010. A foreign key survives unless the primary key, a model index, a foreign key with more columns or a later one with the same columns covers it. Survivors are named in foreign-key order after every model index. A `DESC` or prefix-length term is not usable.
- `longDerivedNames(model)` and `derivedNameCollisions(model)`: derived names over 64 characters, and derived names equal (ASCII-folded) to another `CHECK` or foreign-key name of the same database.
- `physicalTable(table)`: `PrimaryKey` named `PRIMARY`, `ForeignKey` with resolved names and `NO ACTION` for absent actions (its `index` property is dropped), `Check` with its expression, and `indexes ∪ supportIndexes`, both sorted by name.
- `canonicalDatabaseSchema(model, defaults)` is a plain function, not an Effect. It does not validate its input, which is a result of `toDatabaseSchema`. Unqualified tables and views sort first. Column constraints keep model order: `Generated` (storage), `NotNull`, `Default` (`{ literal: null }`, `{ now }` or `{ expression: null }`), `OnUpdate`, `AutoIncrement`. Expression index terms keep their `order`.
- `fromDatabaseSchema` refuses canonical models through their reduced forms, as PostgreSQL's does: checks without expressions, default forms, named primary keys, `{ expression: null }` terms and `query: null`. A canonical model that has none of these is still a valid model, and it is accepted.

**Model.** `toDatabaseSchema` walks each `CREATE TABLE`'s keys and foreign keys' generated keys in source order, as ADR 0010 "Supporting foreign-key indexes are explicit" steps 1–5 specify. Derived `UNIQUE` names therefore skip the names of surviving generated keys (`FOREIGN KEY (a, b), UNIQUE (a)` gives `a_2`). A foreign key's constraint name or `index_name` that an earlier key holds gives `DuplicateIndex`, and `primary` gives `ReservedIndexName`. `CREATE INDEX` drops the generated keys it covers before checking its name, and a table whose server names would depend on statement form gives `FormDependentIndexName`.

**Native.** On MySQL 8.4.13.1, all 26 checks pass:

- for every valid fixture (13), the `CHECK`, foreign-key and implicit-index names of a fresh database built from `format(parse(fixture))` equal `names.ts`'s;
- 7 naming cases: mixed named and unnamed checks; constraint name over index name; `_2` suffixes; primary-key, `DESC` and prefix coverage; and the resolved divergences below;
- 6 refusal cases: each `DuplicateIndex` and `ReservedIndexName` schema fails with `ER_DUP_KEYNAME` or `ER_WRONG_NAME_FOR_INDEX`, and the `FormDependentIndexName` schema builds names other than `supportIndexes`, which the equal `CREATE TABLE`-only schema gets.

**Divergences, resolved.** The divergences DIA-10-14 found against the first rule now follow the server, after the ADR 0010 and ADR 0009 revisions of DIA-10-14-a:

| Schema (child table)                                       | Model and `supportIndexes`, as the server   |
| ---------------------------------------------------------- | ------------------------------------------- |
| `CONSTRAINT fa FOREIGN KEY ia (a) …, FOREIGN KEY ib (a) …` | `ib (a)`                                    |
| `FOREIGN KEY (d) …, FOREIGN KEY (d, e) …` (either order)   | `d (d, e)`                                  |
| `INDEX a (b), CONSTRAINT a FOREIGN KEY (a) …`              | `DuplicateIndex` (server: `ER_DUP_KEYNAME`) |
| `FOREIGN KEY (a, b) …, UNIQUE (a)`                         | `UNIQUE` `a_2`, supporting index `a (a, b)` |
| `INDEX x (a DESC), FOREIGN KEY (a) …`                      | `a (a)`: `DESC` is not usable, `ASC` is     |

**Type cost.** Same command as DIA-10-2.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         58,198 | 37,265 |     0.81 s |

### DIA-10-15: plan, encoder and whole-object lowering

**Files.** `libs/mysql/src/migration/plan.ts`, `lower.ts` and `encode.ts`, exported from `src/index.ts` with the plan, diagnostic and warning types (no `dialect` export). `src/grammar.ts` adds `identifier` to the grammar record (with its corpus entry in `tests/conformance.test.ts`) and publishes `columnDefinition`, `columnAttribute` and `tableElement`. Tests: `tests/migration.test.ts` (30), 12 `unsupported/<case>` fixtures and 2 pair cases under `tests/fixtures/migrations/`, and 16 native checks in `tests/native.test.ts`. The workflow helpers (case models, decisions, scripts) live in `tests/native/migrations.ts`.

**Lowering.**

- Phases exercised: 2 (`CREATE DATABASE`, `ALTER DATABASE`), 3 (affected views, one `DROP VIEW`, dependents first, closed over readers of dropped tables and of dropped or replaced views), 4 (foreign keys that close a cycle among dropped tables), 5 (one `DROP TABLE`, children first, one `TableDataLoss` each), 8 (`CREATE TABLE` in foreign-key order, referenced tables first), 9 (foreign keys that close a cycle among new tables), 10 (views, dependencies first) and 11 (`DROP DATABASE`).
- `CREATE TABLE` comes from `tableSyntax`, then: column `CHECK`s become table-level, every `CHECK` and foreign key gets its `constraintNames` name, each `supportIndexes` entry is a plain `INDEX`, and a foreign key's own index name is dropped because the index carries it.
- Diagnostics: `UnsupportedNamespace`, `UnresolvedCharset` (`AlterNamespace` without a pair), `UnsupportedTableOption`, `UnsupportedTrigger`, `ReservedName`, `RetainedForeignKey`, `ViewReferencesMissingRelation` and `ViewCycle` come first; then `fromDatabaseSchema` on both models; then `DerivedNameTooLong` and `DerivedNameCollision` over the whole `after` model. `AlterTable`, `RenameTable` and drop guards give the temporary `UnsupportedAlteration`.

**Encoding.** Every statement is one line. `CREATE TABLE` is written element by element with `tableElement` and `tableOption` on one line, since the `createTable` codec lays elements out one per line for `format`. A non-unique index is written `INDEX name (…)`, the `Index` member's spelling of `KEY`. `RENAME TABLE` qualifies the target with the source's database. A statement that would span lines fails with `EncodeError`. The encoder also writes guards and every `AlterAction`, for the later slices.

**Native.** On MySQL 8.4.13.1, all 16 checks pass:

- for every valid fixture (13), empty → fixture → empty, one statement at a time: the migrated catalog snapshot equals the fresh one, and the emptied one equals an empty database's;
- a foreign-key cycle created through phase 9 and dropped through phase 4, with the server's names equal to `names.ts`'s;
- the pair cases `create-objects` and `drop-objects`: the golden up script turns the seeded `before` database into the fresh `after` snapshot, and `check.sql` confirms the rows survived. Down scripts wait for drop guards (slice 4), since core guards every table a down migration drops.

**Type cost.** Same command as DIA-10-2.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         61,854 | 39,531 |     0.91 s |

### DIA-10-16: table renames, column changes and index changes

**Files.** New `libs/mysql/src/migration/alter.ts`; `lower.ts` adds phases 6 and 7 and the column part of the view closure; `plan.ts` and `encode.ts` add `ChangeColumn`. Tests: `tests/migration.test.ts` (51), 14 `unsupported/<case>` fixtures and 9 pair cases (7 new: `rename-table`, `rename-column`, `add-column`, `drop-column`, `change-column`, `reorder-columns`, `index-changes`), 4 with a golden `down.sql`. `tests/native/migrations.ts` adds `downScript`, and the native pair check runs `down.sql` after the up script.

**Lowering.**

- Phase 6: one `RENAME TABLE` for every renamed table. Phase 7: one `ALTER TABLE` per altered table in `after` model order, with actions sorted by `alterStatement` in the ADR order (`RenameIndex` right after `DropIndex`; equal ranks keep their order).
- Columns: dropped in `before` order with `ColumnDataLoss`; renamed; added in `after` order with `FIRST` or `AFTER` the `after` predecessor; then, in `after` order, a `ModifyColumn` with the full definition for each changed column and for each column whose predecessor still differs once drops, renames and additions apply (simulated, so a column already in place does not move). Only a literal or expression default change is `SetDefault`/`DropDefault`; `CURRENT_TIMESTAMP` is not accepted by `ALTER COLUMN … SET DEFAULT` (probed), so it is a `ModifyColumn`.
- `ChangeColumn` (`CHANGE COLUMN old definition [position]`, in the modify slot): probed on 8.4.13, `RENAME COLUMN a TO c, MODIFY COLUMN c …` fails with "Unknown column 'c'", and so does `MODIFY COLUMN a`. A renamed column that also changes or moves is therefore one `CHANGE COLUMN`; `ADD … AFTER c` and `MODIFY g … AS (c + 1)` in the same statement work.
- Warnings: `TypeConversion` unless the type widens (larger integer, text or blob of the same sign, longer string, wider decimal, finer time, enum or set members appended, `FLOAT` → `DOUBLE`), `RowsMayFail` for a new `NOT NULL`, `AutoIncrementValues`.
- Indexes: the physical sets of `physicalTable` (supporting indexes included), with `before` key-part columns mapped through column renames. A name in both with a different definition is dropped and added; an unmatched drop and add with equal definitions is a `RenameIndex`. A functional key part over a renamed column is dropped and re-added, since the server refuses to rename the column otherwise (probed).
- View closure: renamed tables and tables with any column added, removed, renamed or changed join dropped tables as phase-3 triggers.
- Diagnostics, per altered table, before `fromDatabaseSchema`: `UnsupportedAlteration` for `TableOptionsChanged`, a column charset or collation change, a retyped foreign-key column on either side, and any difference between the `after` physical constraints and the `before` ones as the server holds them after the renames (renamed key columns, renamed referenced tables and columns, `RENAME TABLE`'s constraint-name rewrite); `UnsupportedGeneratedChange` for `VIRTUAL` ↔ `STORED`, plain → `VIRTUAL` and `VIRTUAL` → plain; `DanglingColumnReference` for a `CHECK`, generated column or key part of the `after` table that reads a column it lacks.

**Native.** On MySQL 8.4.13.1, the 9 pair checks pass: each golden up script turns the seeded `before` database into the fresh `after` snapshot and `check.sql` confirms the data; for `rename-table`, `rename-column`, `reorder-columns` and `index-changes`, `down.sql` then restores the fresh `before` snapshot. The other new cases have no down: core refuses to reverse a removal or a type change, and added columns need drop guards (slice 4).

**Type cost.** Same command as DIA-10-2.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         63,724 | 40,749 |     0.92 s |

### DIA-10-17: charset and collation changes

**Files.** `libs/mysql/src/migration/alter.ts` (diagnostics, `DefaultCharset`, charset-aware `widens`); comment-only changes in `lower.ts`. `encode.ts` already wrote `DefaultCharset` as `DEFAULT CHARACTER SET = x COLLATE = y`. Tests: `tests/migration.test.ts` (58), the `unresolved-charset` fixture renamed `unresolved-charset-database` plus new `unresolved-charset-column` and `unresolved-charset-table`, and 3 new pair cases (`table-charset`, `column-collation`, `database-charset`).

**Lowering.**

- A column charset or collation change is a `ModifyColumn`: `columnSyntax` writes both `CHARACTER SET` and `COLLATE` from the resolved model.
- `TableOptionsChanged` with a changed or added pair is a `DefaultCharset`, last in the phase-7 statement. Inheriting columns arrive as `ColumnChanged` and are modified explicitly; a column that declares its own charset does not change. `CONVERT TO CHARACTER SET` is never written.
- `AlterNamespace` was already lowered in slice 2 (`ALTER DATABASE`, `UnresolvedCharset` on a removed pair); the tables and columns of the database follow through `AlterTable`.
- Diagnostics: `UnresolvedCharset` for a string column whose resolved pair disappears and for a table whose pair is removed; `UnsupportedTableOption` for any other key of an altered table's options. `UnsupportedAlteration` remains only for constraint changes and retyped foreign-key columns (DIA-10-18).
- Warnings: a charset change is a `TypeConversion` unless every character fits (from `ascii`, or to `utf8mb4`); a collation-only change is not.

**Down.** Core's `planDownMigration` refuses to reverse a `dataType` change, so charset cases have no `down.sql`. Each has a golden `reverse.sql`, the lowering of the reversed pair (`after` → `before`); `migration.test.ts` checks it and that no down plan exists, and the native pair check runs it in place of `down.sql`.

**Native.** On MySQL 8.4.13.1 the 12 pair checks pass. For the 3 charset cases, the up script gives the fresh `after` snapshot, `check.sql` confirms the seeded non-ASCII values (and case-insensitive comparison after the collation change), and `reverse.sql` restores the fresh `before` snapshot.

**Type cost.** Same command as DIA-10-2.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         63,625 | 40,692 |     1.11 s |

### DIA-10-18: constraints, drop guards and the dialect record

**Files.** `libs/mysql/src/migration/alter.ts` (`liveConstraints`, `constraintDiff`, `keysDroppedBy`, primary-key and `CHECK` actions, supporting-index rebuilds), `lower.ts` (phase 1 guards, phases 4 and 9 for every foreign key, `IncompatibleForeignKey`), `plan.ts` (`UnsupportedAlteration` removed), new `src/dialect.ts`, exported from `src/index.ts`; `libs/core/src/dialect.ts` (the `supportsDropGuards` comment only). Tests: `migration.test.ts`, `conformance.test.ts` (the exported record), `package.test.ts` (the record's members), `native.test.ts` (guards, `down-refused.txt`), 7 new pair cases (`primary-key`, `check-changes`, `column-checks`, `foreign-keys`, `foreign-key-types`, `renumbering`, `rename-derived`), and `unsupported/incompatible-foreign-key` replacing `unsupported-alteration` and `unsupported-rename`.

**Lowering.**

- Per altered or renamed table, the `before` physical constraints are mapped through the renames: key and foreign-key columns, referenced tables and columns, `CHECK` column references (to the `after` spelling), and names starting with `<old>_chk_` or `<old>_ibfk_`. They are matched to the `after` set by folded name. An equal pair is kept, except a `CHECK` that reads a renamed column, which MySQL refuses to rename under it. Any other pair, and every unmatched entry, is dropped or added. An added `CHECK` or foreign key with a dropped one's definition under another name gets `ConstraintRecreated`: renumbered derived names, and names `RENAME TABLE` rewrote that `after` spells otherwise.
- The primary key and `CHECK`s are dropped and added in the phase-7 statement. Dropping a key column out of the primary key arrives as a `ColumnChanged` (the model's implied `NOT NULL`), so the column becomes nullable in the same statement.
- Phase 4 drops, under their `before` names and table, the foreign keys of surviving tables that are removed, changed or recreated, that use a column whose `dataType` changes on either side, or that reference columns leading a key phase 7 drops (an index or the primary key). It also drops the foreign keys of dropped tables in a cycle. Phase 9 adds the changed, recreated and temporarily dropped ones after the new tables' deferred ones, one statement per table.
- Supporting indexes follow `indexes ∪ supportIndexes`: one a foreign key no longer needs is dropped in phase 7.
- **Supporting-index rebuild.** The server keeps an implicitly generated foreign-key index when the foreign key is dropped. It replaces that index with one named after the constraint when phase 9 adds the foreign key back, as a probe on 8.4.13.1 showed (`p_id` → `c_ibfk_1`). An explicitly created index is reused. Phase 7 therefore drops and re-adds, in one statement, every unchanged supporting index of a foreign key phase 9 adds to a surviving table. This holds whatever form created the live index.
- `IncompatibleForeignKey` covers every `after` foreign key. It is reported when one side is an integer or decimal and the types differ in name, sign, precision or scale, or when both are strings with resolved charsets that differ in charset or collation. String lengths may differ.
- Guards: each `DropGuard` is a leading `ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_<n> CHECK (FALSE)` (table) or `CHECK (col IS NULL)` (column), numbered from 1 per script. They need no cleanup.

**Down.** A down migration of an added column or table now lowers with guards. `add-column/down.sql` exists, and its `down-refused.txt` makes the native check expect the first guard to fail on the migrated rows (`created` holds its implicit 0) with nothing applied. `create-objects/down.sql` runs, because its new tables are empty.

**Native.** On MySQL 8.4.13.1 all 19 pair checks pass, including `down.sql` or `reverse.sql` for each of the 7 new cases. Guards on an empty table and an all-NULL column let the drops proceed with no guard left. On a nonempty table and on a non-NULL column they fail with `Check constraint '__uncutsql_guard_<n>' is violated.` and the catalog stays unchanged once the added guards are dropped. Dropping and adding a `CHECK` under one name in one `ALTER TABLE` succeeds.

**Type cost.** Same command as DIA-10-2.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         66,357 | 41,968 |     1.38 s |

### DIA-10-24: driver scaffold, connection and script protocol

**Files.** New package `libs/mysql-driver` (manifest, tsconfig and tsdown config mirroring `libs/postgresql-driver`, `README.md`), `src/error.ts`, `src/connection.ts`, `src/script.ts`, `src/index.ts`, and `tests/{script,connection,package,native}.test.ts`; `libs/mysql/tests/native/server.ts` (`target`, `withTarget`, re-exported `serverVersion`); `scripts/check-codegen-boundaries.ts` (the `mysql-driver` edge); `pnpm-lock.yaml`.

**Exports.** `MysqlExecutionError` (`message`, `migrationId`, `appliedIds`, `statementNumber`, `statementCount`), `parseTarget`, `redactTarget`, `redactMessage`, `passwordVariable`, `sessionSqlMode`, `sessionStatements`, `checkServerVersion`, `checkNameCase`, `lowerCaseNamesMessage`, `splitScript` and `checkScript`. `openConnection`, `setUpSession`, `verifyServerVersion` and `readLowerCaseTableNames` stay internal to `src/connection.ts` for the executor slice.

**Decisions within the ADR.**

- `parseTarget(target, env)` takes the environment for `UNCUTSQL_MYSQL_PASSWORD`; a URL password wins. A repeated `socket` or `ssl`, an empty `socket` and `ssl` other than `true` are refused like unknown parameters.
- Session setup reads `lock_wait_timeout` first, runs the statements, then reads back `sql_mode`, the three utf8mb4 charset variables, `collation_connection`, `foreign_key_checks` and, when it was the default, `lock_wait_timeout = 5`. A mismatch fails with every wrong value.
- `checkNameCase(setting, names)` takes the names to check; collecting database, table and view names from the desired model is left to the executor slice. An upper-case letter is `\p{Lu}`.
- `checkScript` returns each statement with `guard: { table, constraint }` (as written) for the guard forms, which the executor needs to drop added guards. `CREATE TABLE` is refused when `LIKE`, `TABLE`, `VALUES` or `WITH` appears at parenthesis depth 0, `LIKE` or `SELECT` opens the element list, or `SELECT` appears anywhere. `CREATE VIEW` must be exactly those leading words, so `OR REPLACE` and `ALGORITHM` are refused. Reserved names compare case-insensitively.

**Native.** On MySQL 8.4.13: the driver's `VERSION()` check passes; with the global `sql_mode` extended by `ANSI_QUOTES,NO_BACKSLASH_ESCAPES` the new session inherits them, and after setup it holds the Decision 7 mode, utf8mb4 / `utf8mb4_0900_ai_ci`, `foreign_key_checks = 1`, `lock_wait_timeout = 5`, and `'a\'b'` reads `a'b`; a global `lock_wait_timeout = 50` is kept. The globals are restored afterwards. `lower_case_table_names` matches `@@lower_case_table_names`, and `checkNameCase` follows it.

**Commands.** `pnpm --filter @uncutsql/mysql-driver check` (25 tests; 4 native, skipped under `UNCUTSQL_MYSQL=off`), `node scripts/check-codegen-boundaries.ts`.

**Type cost.** Command as in DIA-10-2, from each package. `libs/mysql` source is unchanged; its count moves with the harness.

| Project             | Instantiations |  Types | Check time |
| ------------------- | -------------: | -----: | ---------: |
| `libs/mysql`        |         68,966 | 45,081 |     0.95 s |
| `libs/mysql-driver` |         15,928 |  9,880 |     0.24 s |

### DIA-10-25: live introspection and fingerprint

**Files.** `libs/mysql-driver/src/inspect.ts`, `src/catalog.ts`, `src/index.ts`, `tests/native.test.ts`, `tests/package.test.ts`, `README.md`.

**Decisions within the ADR.**

- `inspectDatabase` reads `CHECK` names from `TABLE_CONSTRAINTS` and view identities from `TABLES`; `CHECK_CONSTRAINTS` and `VIEWS` are read by `catalogFingerprint` only. Triggers, routines and events are one `UNION ALL` statement; `FOREIGN KEY`s join `KEY_COLUMN_USAGE` with `REFERENTIAL_CONSTRAINTS`.
- `STATISTICS` is checked before `COLUMNS`, so a `SPATIAL` index is reported as such and not through its `point` column.
- The history tables are excluded in the connection's database only, where they live.
- A `Default` is `now` when `COLUMN_DEFAULT` is `CURRENT_TIMESTAMP[(n)]` on `datetime`/`timestamp`, `expression` when `EXTRA` has `DEFAULT_GENERATED`, `literal` otherwise; a `NULL` `COLUMN_DEFAULT` is no default.

**Explicit `DEFAULT NULL`.** The catalog reports `seen_at DATETIME DEFAULT NULL` (`columns.sql`) as `COLUMN_DEFAULT` NULL with empty `EXTRA`, like a nullable column without `DEFAULT`. DIA-10-25-a made `canonicalDatabaseSchema` drop it, so no fixture case is `todo`.

**Native.** On MySQL 8.4.13: 13 of 13 valid fixtures equal; a type case covering every closed-list type and `ENUM('it''s', 'b\\c', 'x,y', ')')` equal; 13 refusal cases (MyISAM, partitioned, trigger, procedure, function, event, `FULLTEXT`, `SPATIAL`, invisible column and index, `NOT ENFORCED`, `bit(1)`, `int(11) unsigned zerofill`); an unrelated MyISAM database ignored unless named; history tables absent from the model and the fingerprint; fingerprints equal across two reads and two connection databases, with no connection database name.

**Inspection time** on `views.sql` (the largest fixture: 2 databases, 2 tables, 5 views), median of 20 runs per statement, embedded server, darwin-arm64:

| Statement                                                          | `inspectDatabase` | `catalogFingerprint` |
| ------------------------------------------------------------------ | ----------------: | -------------------: |
| `DATABASE()` and defaults                                          |           0.07 ms |              0.06 ms |
| `TRIGGERS ∪ ROUTINES ∪ EVENTS`                                     |           0.55 ms |                      |
| `SCHEMATA`                                                         |           0.14 ms |                      |
| `TABLES`                                                           |           0.55 ms |                      |
| `COLUMNS`                                                          |           0.62 ms |              0.52 ms |
| `STATISTICS`                                                       |           0.45 ms |              0.41 ms |
| `TABLE_CONSTRAINTS` (with `CHECK_CONSTRAINTS` for the fingerprint) |           0.39 ms |              0.30 ms |
| `KEY_COLUMN_USAGE ⋈ REFERENTIAL_CONSTRAINTS`                       |           0.39 ms |                      |
| `VIEWS`                                                            |                   |              0.29 ms |

**Commands.** `pnpm --filter @uncutsql/mysql-driver check`; the timings are the diagnostics of the native test "per-statement inspection time".

**Type cost.** Command as in DIA-10-2. `libs/mysql` includes DIA-10-25-a's `DEFAULT NULL` change. The driver count grows because its native test now imports the dialect's sources.

| Project             | Instantiations |  Types | Check time |
| ------------------- | -------------: | -----: | ---------: |
| `libs/mysql`        |         69,313 | 45,474 |     0.96 s |
| `libs/mysql-driver` |         59,631 | 32,676 |     0.81 s |

### DIA-10-26: execution

**Files.** `libs/mysql-driver/src/history.ts` (new), `src/index.ts`, `tests/native.test.ts`, `tests/package.test.ts`, `README.md`; `libs/mysql/src/migration/lower.ts` and `tests/migration.test.ts`.

**Dialect fix.** `lowerMigration` refused core's default baseline `{ tables: [] }` (no `namespaces`) through `fromDatabaseSchema`, so the conformance harness and the CLI's first migration could not be lowered, contrary to Decision 6. Lowering now reads a model without namespaces, tables or views as the empty model; a model with tables and no namespaces is still refused.

**Decisions within the ADR.**

- Each loop iteration reads the history, rechecks the tip with `continuesRun`, then refuses a progress row ("Migration n has an unfinished up run (statement c of t done); resumption is not implemented"), as Decision 3 orders them. DIA-10-27 replaced the refusal with resumption.
- On a run without history, tables or views in the connection's database give the "Refusing to apply to a nonempty database…" message, and a declared database that exists or equals the connection's database gives "uncutsql creates the databases it declares; d already exists".
- Both tables are created (`IF NOT EXISTS`, then validated) just before the first file executes. Validation checks `TABLE_TYPE`, and per column the name, `COLUMN_TYPE`, nullability, no default, `EXTRA` or generation, `PRI` on `id` only and `utf8mb4_bin` text. `readHistory` validates the progress table too.
- A statement error records `last_error` in the progress row and fails with "Migration n stopped at statement k of t (excerpt): cause", `statementNumber` and `statementCount`; a verification failure after the last statement records it too. The full Decision 3 message comes with resumption.
- A server version change reads ". The server changed from MySQL a to b: a server upgrade can change catalog text without a schema change".
- Rollback verifies against the previous history snapshot and fingerprint, as PostgreSQL does. `checkNameCase` runs on the desired database, table and view names.
- History and progress values are inlined with `quoteString`, as the session has backslash escapes on; JSON text contains no control characters.

**Native.** On MySQL 8.4.13, 60 native tests pass, including 14 `migrationConformance` tests (13 fixtures, up, teardown, re-apply and rollback) at 90–215 ms each. The `GET_LOCK` test waits 5.08 s against a held lock.

**Run time.** `node --test tests/native.test.ts` in `libs/mysql-driver`: 11.5 s wall time, embedded server, darwin-arm64, of which about 1.8 s server start and 5.1 s the lock timeout.

**Commands.** `pnpm --filter @uncutsql/mysql-driver check` (81 tests); `pnpm --filter @uncutsql/mysql exec node --test tests/migration.test.ts`.

**Type cost.** Command as in DIA-10-2.

| Project             | Instantiations |  Types | Check time |
| ------------------- | -------------: | -----: | ---------: |
| `libs/mysql`        |         69,330 | 45,497 |     0.93 s |
| `libs/mysql-driver` |         63,639 | 34,336 |     0.81 s |

### DIA-10-27: partial failure and resumption

**Files.** `libs/mysql-driver/src/progress.ts` and `src/hook.ts` (new), `src/index.ts`, `src/history.ts`, `src/script.ts`, `tests/progress.test.ts` (new), `tests/native.test.ts`, `README.md`. Core types are unchanged.

**Decisions within the ADR.**

- `resumption(recorded, live, targets)` compares tables, views and databases by owner with key-order-independent JSON, plus `fingerprintDifferences`. A table outside the targets is covered when it differs only in `ForeignKey` constraints that reference a target. Without a next statement (`statements_done = statements_total`), only `equal` or `differs` result.
- `statementTargets` (`src/script.ts`, internal) also counts the table of `CREATE TABLE` and the `RENAME TO` target of an `ALTER TABLE`, which Decision 3's list omits; a lost update after either is otherwise case 3.
- The test hook is a `Context.Reference` (`StatementHook` in `src/hook.ts`), provided by tests with `Effect.provideService`; returning true closes the connection before or after statement `k`. It adds nothing to `R` and is not exported from the package entry.
- Order under the lock: history and `continuesRun`, then the progress row's direction and `id = tip + 1`, then inspection, then the file's presence and checksum, then the progress rule. A resumed run skips the tip verification and the empty-database check.
- Messages outside the ADR's wording: "Migration n is partly applied (…), but the applied history ends at migration m; restore the database from a backup", "…; supply its file to apply to complete it", and for a down row on a `down` run "…; resuming a rollback is not implemented yet" (part 2). The suffix of earlier committed files is now a sentence ("Migration 2 was committed before this failure.") for every failure.

**Native.** Partial-failure tests 1–5 pass; test 3 covers both hook points on statement 1 (`CREATE TABLE`) and statement 2 (`ALTER TABLE`). The DIA-10-26 failing-statement test now resumes instead of expecting the refusal.

**Commands.** `pnpm --filter @uncutsql/mysql-driver check` (94 tests).

**Type cost.** Command as in DIA-10-2. `libs/mysql` is unchanged.

| Project             | Instantiations |  Types | Check time |
| ------------------- | -------------: | -----: | ---------: |
| `libs/mysql-driver` |         66,194 | 36,146 |     0.83 s |

### DIA-10-28: down resumption, guards and lock wait

**Files.** `libs/mysql-driver/src/index.ts`, `src/history.ts` (`deleteProgress`), `src/progress.ts` (`differsMessage` takes `down`), `src/hook.ts`, `tests/native.test.ts`, `README.md`. ADR 0010 slice 8 is complete.

**Decisions within the ADR.**

- A down progress row is resumed by `rollback` only when its `id` is the history tip; otherwise "The rollback of migration n stopped at statement k of t, but the applied history ends at migration m; restore the database from a backup". Without the file in the run: "The rollback of migration n is unfinished (…); supply its file to down to complete it". The "differs" refusal of a down reads "The rollback of migration n stopped after … then run down again."
- At `statements_done = statements_total` of a verified file (a down, or the run's last up file), the state comparison is skipped and verification runs again on the live state, so a fixed drift lets the next run record the file. An unverified intermediate up file at its last statement still goes through `resumption` (`equal` or `differs`).
- The guard prefix is recognized when the failing statement has a recognized guard form, its error is `ER_CHECK_CONSTRAINT_VIOLATED` (3819), and every earlier statement is a guard. Other guard failures (lost connection, missing table) keep the ordinary stop and resumption. The message names the guard's table with its backticks removed.
- The test hook may return a promise; the driver waits for it, so tests change the database at a hook point (test 7 drifts after the last statement, test 8 inserts between guard and drop).

**Native.** Partial-failure tests 6–9 pass. Test 6 also refuses `down` after a partial up; test 8 uses a table guard then a column guard, and the successful run sees both inserts refused with "Check constraint '__uncutsql_guard_i' is violated."; test 9 holds the lock on the harness client through `DO SLEEP(2)` and checks that `apply` finishes after the release.

**Commands.** `pnpm --filter @uncutsql/mysql-driver check` (98 tests).

**Type cost.** Command as in DIA-10-2. `libs/mysql` is unchanged.

| Project             | Instantiations |  Types | Check time |
| ------------------- | -------------: | -----: | ---------: |
| `libs/mysql-driver` |         67,019 | 36,543 |     1.02 s |

### DIA-10-29: CLI and end-to-end

**Files.** `libs/cli/src/official-plugins.json` (MySQL dialect and driver, third entry), `libs/cli/tests/plugins.test.ts` (init offers them; the CLI package has no `@uncutsql/mysql`, `@uncutsql/mysql-driver` or `mysql2` dependency), `apps/demo/package.json` (`@uncutsql/mysql-driver` dev dependency), `apps/demo/tests/mysql.test.ts`, `apps/demo/tests/coexistence.test.ts`. No CLI code, core, SQLite or PostgreSQL change.

**End-to-end.** `mysql.test.ts` runs the PostgreSQL sequence through the CLI binary with the MySQL dialect and driver: generate, apply, an alteration, apply, a no-op apply, drift refused with "last applied snapshot", apply, down and up. A fourth migration adds a table and a `UNIQUE` key over seeded duplicates; `apply` exits 1 with "Migration 4 stopped at statement k of n (…): Duplicate entry 'x' …" and history `[1, 2, 3]`; after the data is fixed, `apply` prints "Applied 000004.sql." `adopt`, `compact` and `extract` print their "Driver does not support" messages. `UNCUTSQL_MYSQL=off` skips the native test; a second test checks that `@uncutsql/cli/package.json` names no MySQL package.

**Coexistence.** MySQL joins the interleaved byte-identical checks in both orders, and `mysql.grammar` is checked independent of the PostgreSQL and SQLite grammars on `createTable` (the MySQL grammar has no `columnConstraint` field).

**Commands.** `node --test tests/mysql.test.ts tests/coexistence.test.ts` from `apps/demo` (10 tests), `node --test tests/plugins.test.ts` from `libs/cli` (18 tests).

**Type cost.** `npx tsc --noEmit -p apps/demo/tsconfig.json --extendedDiagnostics`. `libs/mysql` and `libs/mysql-driver` are unchanged.

| Project     | Instantiations |  Types | Check time |
| ----------- | -------------: | -----: | ---------: |
| `apps/demo` |        168,310 | 74,456 |     2.13 s |

### DIA-10-30: closure

**Files.** Documentation only: `docs/roadmaps/dialects.md`, `docs/architecture.md`, `libs/mysql/README.md`, `docs/dialects-poc.md`. No source, test or package file changed. Core and the CLI are unchanged apart from the `supportsDropGuards` doc comment (DIA-10-18).

**Greps (ADR 0010 slice 10).** All four are empty:

- `rg -i "mysql|charset|collation" libs/core/src`
- `rg -n "mysql2" libs/mysql/src`
- `rg -i "mariadb" libs/mysql`
- `rg -n "@uncutsql/mysql|@uncutsql/mysql-driver|mysql2" libs/cli/package.json`

**Native timings.** Run with `UNCUTSQL_MYSQL` unset (the embedded MySQL 8.4.13.1 server), from the repository root:

| Suite                                      | Tests | Wall time |
| ------------------------------------------ | ----: | --------: |
| `libs/mysql` `tests/native.test.ts`        |   175 |    11.6 s |
| `libs/mysql-driver` `tests/native.test.ts` |    73 |    15.5 s |
| `apps/demo` `tests/mysql.test.ts`          |     2 |    10.0 s |

Each runs as `pnpm --dir <package> exec node --test --test-reporter=../../scripts/test-reporter.ts <file>` (`apps/demo` uses `../../scripts/…` likewise).

**Commands.** `npx tsc --noEmit -p libs/mysql/tsconfig.json --extendedDiagnostics` (type cost below).

**Type cost.**

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         69,330 | 45,497 |     0.96 s |

## DIA-10: MySQL semantic resolution

### DIA-10-19: semantic column types

**Files.** `libs/mysql/src/semantic/column-type.ts` (`columnTypeMappings`, `resolveColumnType`), `tests/semantic-column-type.test.ts`, `tests/types.typecheck.ts` (the table is total over `TypeNameKey`), `tests/native.test.ts` (section 9, probes 1 to 5) and `tests/native/semantic.ts`. `src/index.ts` does not export the resolver yet: slice 3 adds `resolveSemanticSchema`.

**Mapping.** ADR 0011, Decision 1, one table entry per type name. `decimal` bounds are `10^(p−s) − 10^−s` as exact strings, computed from `(p, s)`. `boolean` is advisory with the signed `tinyint` domain as possible values. `time` is `opaque` with one `mysql.type.opaque` warning. Invalid, missing or `null` types give `mysql.type.invalid` with all three facts unknown.

**Native.** On MySQL 8.4.13.1 (cached archive, darwin-arm64) probes 1 to 5 pass; `native.test.ts` runs 167 tests with none failing. A quoted `'0'` stored in a `YEAR` column reads back as `2000`. Probe 5 therefore stores the numeric `0`, which reads back as `0000`. Both are inside the domain `0` to `2155`.

**Commands.** `pnpm --filter @uncutsql/mysql check:types`; `pnpm --filter @uncutsql/mysql exec node --test tests/semantic-column-type.test.ts tests/native.test.ts`.

**Type cost.** Command as in DIA-10-2: `tsc --noEmit -p libs/mysql/tsconfig.json --extendedDiagnostics`.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         67,028 | 42,735 |     0.97 s |

### DIA-10-20: column facts

**Files.** `libs/mysql/src/semantic/columns.ts` (`resolveTableColumns`, `nonNullKeywordDefaults`, `nonNullFunctionDefaults`), `tests/semantic-columns.test.ts`, `tests/native.test.ts` (section 10, probes 6 to 13) and `tests/native/semantic.ts`. The resolver is not exported yet.

**Rules.** ADR 0011 Decision 2 as amended: `AUTO_INCREMENT` gives `readNullable` `known(false)` and update `explicitNull` `rejected`, whatever the declaration. The fact is derived by the resolver; `toDatabaseSchema` and the model are unchanged.

**Native.** On MySQL 8.4.13.1 probes 6 to 13 pass; `semantic-columns.test.ts` and `native.test.ts` run 190 tests with none failing. Probe 6 records where each non-fitting counterpart fails: at `CREATE TABLE`, except `tinyint DEFAULT (300)`, which fails at insert. Probe 10 first contradicted the original Decision 2: an `AUTO_INCREMENT` column declared without NOT NULL (or with `NULL`) has `IS_NULLABLE` `NO`, and updating it to NULL fails. ADR 0011 was amended accordingly.

**Commands.** `pnpm --filter @uncutsql/mysql check:types`; `pnpm --filter @uncutsql/mysql exec node --test tests/semantic-columns.test.ts tests/native.test.ts`.

**Type cost.** Command as in DIA-10-2: `tsc --noEmit -p libs/mysql/tsconfig.json --extendedDiagnostics`.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         68,285 | 44,165 |     0.94 s |

### DIA-10-21: keys, foreign keys, views and the semantic schema

**Files.** `libs/mysql/src/semantic/keys.ts` (`resolveTableKeys`), `src/semantic/schema.ts` (`resolveSemanticSchema`, exported from `.`), `tests/semantic-schema.test.ts`, `tests/package.test.ts`, `tests/native.test.ts` (section 11, probe 14) and `tests/native/semantic.ts`. The `dialect` record is unchanged; ADR 0011 slice 4 adds the member.

**Rules.** ADR 0011 Decisions 3 and 4. A unique index with a prefix part is a key but not a foreign-key target; the primary key is always a target. A foreign key whose local list repeats a column is an `invalid-declaration`, like one naming an undeclared column. A foreign key without a `table` (or with a non-string `database`) gives the diagnostic only, with no target, as in PostgreSQL.

**Native.** On MySQL 8.4.13.1 probe 14 agrees with the resolver on all seven cases: a permuted reference to a composite primary key, a non-unique index, a prefix unique index and a view fail at `CREATE TABLE`; the primary key, a unique key and a table in another database succeed. `toDatabaseSchema` refuses a foreign key to a view, so the probe retargets the decoded model's foreign key to the view instead. All 13 semantic probes pass.

**Commands.** `pnpm --filter @uncutsql/mysql check:types`; `pnpm --filter @uncutsql/mysql exec node --test tests/semantic-schema.test.ts tests/package.test.ts`; `pnpm --filter @uncutsql/mysql exec node --test --test-name-pattern="semantic probe" tests/native.test.ts`.

**Type cost.** Command as in DIA-10-2.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         68,938 | 45,047 |     0.95 s |

### DIA-10-22: dialect wiring

**Files.** `libs/mysql/src/dialect.ts` (imports `resolveSemanticSchema`, adds it as a required member), `libs/mysql/tests/package.test.ts` (asserts the member and its identity with the root export), `libs/cli/tests/codegen.test.ts` (a MySQL test mirroring the PostgreSQL one). `libs/cli/package.json` is unchanged: the CLI loads `libs/mysql/src/index.ts` by path. `emptyDatabaseSchema` stays absent.

**Native.** None. No resolver or lowering code changed.

**Commands.** `pnpm --filter @uncutsql/mysql exec node --test tests/package.test.ts`; `pnpm --filter @uncutsql/cli exec node --test --test-name-pattern="loads the" tests/codegen.test.ts`.

**Type cost.** Command as in DIA-10-2.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         68,993 | 45,067 |     0.97 s |

### DIA-10-23: codegen demo and closure

**Files.** `apps/demo/examples/codegen-mysql/` (config, the Decision 6 schema in `schema/accounts.uncut.sql` and `schema/orders.uncut.sql`, checked-in `generated/database.ts` and `generated/models.ts`, type-only `queries.ts` and `effect-sql.ts`), `apps/demo/tests/codegen-mysql.test.ts`, `apps/demo/package.json` (`@uncutsql/mysql` dev dependency) and `pnpm-lock.yaml`, the `## MySQL` section of `docs/codegen.md`.

**Outputs.** They match the Decision 6 outline with no resolver deviation. Canonical ids are `["column",null,null,null,"accounts","id"]` and `["column",null,null,null,"orders","id"]`. `Accounts.id` and `Orders.id` are `Schema.optionalKey` of their brand on insert, `display_name` is `Schema.optionalKey(Schema.Never)` on insert and update, `active` is `Schema.Number`, and `total` is `Schema.String`. Codegen warns `mysql.view.unsupported` for `` `order_totals` `` and omits it. `queries.ts` uses no `RETURNING`, which MySQL lacks.

**Proofs of invariant 9.** The DIA-10-13 commit is `62758ac` (ADR 0011).

1. `git diff --stat 62758ac..HEAD -- libs/core/src/semantic.ts libs/typescript libs/generator-kysely libs/generator-effect` is empty, as is the working-tree diff of those paths.
2. `node scripts/check-codegen-boundaries.ts` exits 0 with no output.
3. `rg -il 'mysql|mariadb|auto_increment|tinyint|mediumint|unsigned|utf8mb' libs/typescript/src libs/generator-kysely/src libs/generator-effect/src` finds nothing.
4. `git diff --stat 62758ac..HEAD -- apps/demo/examples/codegen/generated apps/demo/examples/codegen-postgresql/generated` is empty, and `tests/codegen.test.ts`, `tests/codegen-postgresql.test.ts` and `tests/codegen-mysql.test.ts` in `apps/demo` pass, each running `codegen --check`.

**Commands.** `pnpm --filter @uncutsql/demo exec node --test tests/codegen-mysql.test.ts tests/codegen-postgresql.test.ts tests/codegen.test.ts`.

**Type cost.** Command as in DIA-10-2. No `libs/mysql` source changed.

| Project      | Instantiations |  Types | Check time |
| ------------ | -------------: | -----: | ---------: |
| `libs/mysql` |         68,993 | 45,067 |     0.91 s |

## DIA-11: MariaDB

### DIA-11-2: native harness and package scaffold

**Files.** `libs/mysql/tests/native/download.ts` and `server.ts` (the distribution record), `libs/mariadb/` (package files, empty `src/index.ts`, `tests/native/server.ts`, `tests/native.test.ts`), `libs/mysql-driver/tests/connection.test.ts` (a neutral foreign version string), `scripts/check-codegen-boundaries.ts` and `pnpm-lock.yaml`.

**Harness.** `download.ts` exports `Distribution` (display name, version, `VERSION()`, per-platform archives with base URL, SHA-256 and an optional `build` step, cache name, server binary, init and start commands, env variable names, URL scheme, remedy) and `downloader(distribution)`. `server.ts` exports `nativeTesting(distribution)`. The bare exports of both files are bound to the `mysql` record, which keeps every previous path, command, variable and message; the MySQL suites pass unchanged. The socket, pid and log files are named after the server binary (`mysqld.*`, `mariadbd.*`).

**Prerequisites measured on darwin-arm64** (macOS 26.6.2, 10 cores):

- Xcode with Apple clang 21.0.0, and CMake 3.26.4. The build needs CMake 3.15 or later for multi-target `--build`.
- No bison: the source tarball ships `sql/yy_mariadb.cc` and `yy_oracle.cc`. `/usr/bin/bison` 2.3 is below the required 2.4, so CMake uses the shipped files.
- No Homebrew, MacPorts or `/usr/local` library. `CMAKE_IGNORE_PREFIX_PATH` excludes those prefixes, and `PKG_CONFIG_EXECUTABLE=/usr/bin/false` stops pkg-config from bringing them back. `bin/mariadbd` links only `CoreServices`, `libc++` and `libSystem`.
- During the build, CMake downloads the bundled PCRE2 10.49 and fmt sources from GitHub, pinned by MD5 in MariaDB's own CMake files.

**Build shape.** With `WITH_SSL=bundled` (wolfSSL), Connector/C, which CMake always configures, asks for GnuTLS on every non-Windows platform. `CONC_WITH_SSL=OPENSSL` lets configuration pass without OpenSSL, but Connector/C 12.3.4 does not compile without a TLS library. The harness therefore builds only `mariadbd`, `my_print_defaults`, `resolveip` and `GenError`. It then assembles the binary tarball's layout:

- `bin/`;
- `scripts/mariadb-install-db`;
- `share/`: `english/errmsg.sys`, `charsets/` and the bootstrap SQL;
- an empty `lib/plugin/`.

Static plugins are in the server. Client tools and dynamic plugins are absent; the tests use neither. Optional engines and plugins with external dependencies are off (`buildOptions` in `libs/mariadb/tests/native/server.ts`).

**Sizes and times.**

| Measure                                                                        | Value               |
| ------------------------------------------------------------------------------ | ------------------- |
| Source tarball (darwin-arm64)                                                  | 231,906,229 bytes   |
| Binary tarball (linux-x64)                                                     | 456,123,358 bytes   |
| Cached server tree                                                             | 40 MB               |
| Build scratch directory (deleted afterwards)                                   | up to 1.8 GB        |
| Extract / configure / build `mariadbd` (measured by hand)                      | 10 s / 50 s / 107 s |
| First run: download, build, `mariadb-install-db` and start, from the test file | 200.7 s             |
| Cached startup (`mariadb-install-db` about 7 s, then start)                    | 8.9 s               |

The cached startup's initialization does not depend on name resolution: `--skip-name-resolve` saves 0.3 s. linux-x64 was not run on this machine.

**Probe P1.** `VERSION()` is `12.3.4-MariaDB`, and `@@version_comment` is `Source distribution` for the darwin build. `lower_case_table_names` is 2 on darwin-arm64 (recorded, not asserted). The Decision 1 defaults hold:

- `sql_mode` is `STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_AUTO_CREATE_USER,NO_ENGINE_SUBSTITUTION`, globally and in the session;
- `character_set_server` is `utf8mb4`, and `collation_server` is `utf8mb4_uca1400_ai_ci`;
- `character_set_collations` is `utf8mb3=utf8mb3_uca1400_ai_ci,ucs2=ucs2_uca1400_ai_ci,utf8mb4=utf8mb4_uca1400_ai_ci,utf16=utf16_uca1400_ai_ci,utf32=utf32_uca1400_ai_ci`;
- `default_storage_engine` is `InnoDB`, and `explicit_defaults_for_timestamp` is `ON`.

**Boundaries.** `check-codegen-boundaries.ts` has the `mariadb` edge and `mariadb` as a driver-ban owner. It fails when any file under `libs/mysql/{src,tests}` or `libs/mysql-driver/{src,tests}` contains `mariadb`, case-insensitively. A probe file confirmed the gate.

**Commands.** `pnpm --filter @uncutsql/mysql --filter @uncutsql/mysql-driver --filter @uncutsql/mariadb run check:test`: 568, 98 and 14 tests pass. `node scripts/check-codegen-boundaries.ts` passes.

**Type cost.** Command as in DIA-10-2, from each package.

| Project        | Instantiations |  Types | Check time |
| -------------- | -------------: | -----: | ---------: |
| `libs/mysql`   |         69,326 | 45,585 |     0.92 s |
| `libs/mariadb` |          6,801 |  5,263 |     0.14 s |

### DIA-11-3: native probes P2–P20

**Files.** `libs/mariadb/tests/native/probes.ts` (one function per probe, with its expected observation) and `libs/mariadb/tests/native.test.ts` (one native check per probe, each in a fresh database). The decisions are in [ADR 0012's amendment](adr/0012-mariadb-target.md#probe-results-dia-11-3-2026-12-01). No `src` file changed.

**Method.** Server: the cached 12.3.4 darwin-arm64 build, with the default `sql_mode` and the session from Decision 1 only where P2 sets it.

- Each case records a single string: the first column of the first row as text, `ok`, or `error <name>`. mysql2 names errors below 1900, where MariaDB and MySQL share the numbers. Above that, the case records `errno N`, because mysql2's MySQL names would mislead (4025 is MariaDB's `ER_CONSTRAINT_FAILED`).
- P13's SQL is `namingCases` and `refusalCases` of `libs/mysql/tests/native/migrations.ts`, plus the other listed examples of ADR 0010 fact 5, copied as strings. The MySQL names come from `toDatabaseSchema`, `constraintNames` and `supportIndexes`, exported by `@uncutsql/mysql`.
- P20's SQL is that of `libs/mysql/tests/native/semantic.ts`. Values that depend on the clock or are random are recorded as `a value`.

**Raw observations.** The full values are the `expected…` constants of `probes.ts`. Notable values:

- **P3.** `SELECT 1 /*M!120304 + 1 */` → 2, `/*M!120305` → 1, `/*m! + 1 */` → 1, `/*!50700 + 1 */` → 1, `/*! + 1 */` → 2, `SELECT 1 /* a /* b */ + 1 */` → `ER_PARSE_ERROR`.
- **P4.** 686 name-like words, 247 reserved.
  - Reserved only in MariaDB: `CONVERSION CURRENT_PATH CURRENT_ROLE DELETE_DOMAIN_ID DO_DOMAIN_IDS IGNORE_DOMAIN_IDS MASTER_DEMOTE_TO_REPLICA MASTER_DEMOTE_TO_SLAVE OFFSET PAGE_CHECKSUM PARSE_VCOL_EXPR PORTION REF_SYSTEM_ID RETURNING SQL_AFTER_GTIDS SQL_BEFORE_GTIDS STATS_AUTO_RECALC STATS_PERSISTENT STATS_SAMPLE_PAGES VECTOR`.
  - Reserved only in MySQL 8.4 (`libs/mysql/src/lexer/keywords.ts`): `ACCESSIBLE CUBE CUME_DIST DATABASE DENSE_RANK EMPTY FIRST_VALUE FUNCTION GENERATED GET GROUPING GROUPS IO_AFTER_GTIDS IO_BEFORE_GTIDS JSON_TABLE LAG LAST_VALUE LATERAL LEAD NTH_VALUE NTILE OF OPTIMIZER_COSTS OPTION PERCENT_RANK QUALIFY RANK ROW ROW_NUMBER SCHEMA STORED SYSTEM TABLESAMPLE VIRTUAL WINDOW`.
- **P6.** `tinyint(4)`, `tinyint(3) unsigned`, `smallint(6)`, `smallint(5) unsigned`, `mediumint(9)`, `mediumint(8) unsigned`, `int(11)`, `int(10) unsigned`, `bigint(20)`, `bigint(20) unsigned`, `boolean` → `tinyint(1)`, `year(4)`, `decimal` → `decimal(10,0)`, `json` → `longtext`.
- **P9.** `COLLATIONS` rows: ascii 4, latin1 10, utf8mb3 35, utf8mb4 78. Names containing `0900`: 44. Ids: `utf8mb4_0900_ai_ci` 255, `utf8mb4_0900_bin` 309, `utf8mb4_uca1400_ai_ci` 2304 (the default), `utf8mb4_uca1400_nopad_ai_ci` 2308.
- **P12.** `CREATE TABLE ck (a INT CHECK (a > 0), b INT CHECK (b > 0), CHECK (a < b), CONSTRAINT other CHECK (a <> 5), CHECK (a <> 7))` → `a`, `b`, `CONSTRAINT_1`, `CONSTRAINT_2`, `other`. After dropping `CONSTRAINT_1` of four, `ADD CHECK` takes `CONSTRAINT_1` again. After `CONSTRAINT_9` is declared beside `_1` and `_2`, it takes `CONSTRAINT_3`.
- **P13.** The foreign keys of the first naming case are `1`–`4`, `fa` and `ie`; MySQL's are `c_ibfk_1`–`c_ibfk_5` and `fa`. Its indexes equal MySQL's minus `c.c`. In table `f4`, unnamed, named, unnamed and unnamed foreign keys get `1`, `named`, `2` and `3`. Then `ADD` gives `4`, and after `DROP FOREIGN KEY 1`, `ADD` gives `5`.
- **P15.** `VIEW_DEFINITION` of `SELECT a + 1 AS b, 'x' AS s, CAST(a AS CHAR) AS c, _utf8mb4'y' AS y FROM t WHERE a > 0 AND b COLLATE utf8mb4_bin = 'x'` is ``select <db>.`t`.`a` + 1 AS `b`,'x' AS `s`,cast(<db>.`t`.`a` as char charset utf8mb4) AS `c`,'y' AS `y` from <db>.`t` where <db>.`t`.`a` > 0 and <db>.`t`.`b` collate utf8mb4_bin = 'x'``. `COLUMN_DEFAULT`, for example: `DEFAULT (1 + 1)` → `(1 + 1)`, `DECIMAL(5, 2) DEFAULT 1.5` → `1.50`, `BOOLEAN DEFAULT TRUE` → `1`, a generated column → `NULL`.
- **P20.** `restrict_fk_on_non_standard_key` does not exist. `explicit_defaults_for_timestamp` is `ON`. Integer bounds, `boolean`, `decimal(5, 2)`, `float`, `double`, `TIME` and `YEAR` match MySQL.

**Commands.** `pnpm -C libs/mariadb check:test`: 34 tests pass. With the cached server, the native file takes 40 s, including the 9 s startup. P20 takes 8.5 s, P13 5.5 s, and every other probe under 3 s. P4 takes 0.1 s with `CREATE TEMPORARY TABLE`, which uses the same grammar; with plain tables it took 27 s.

**Type cost.** The test imports of `@uncutsql/mysql` and `@uncutsql/codec` (P13's MySQL names) raise `libs/mariadb`. `libs/mysql` is unchanged.

| Project        | Instantiations |  Types | Check time |
| -------------- | -------------: | -----: | ---------: |
| `libs/mysql`   |         69,326 | 45,585 |     0.92 s |
| `libs/mariadb` |         55,392 | 31,567 |     0.91 s |

### DIA-11-4: per-assembly trivia and tokens

**Files.** `libs/mysql/src/lexer/trivia.ts` (the `MysqlTrivia` data and its codec and skipper builders), `src/codecs/lexical.ts` (`mysqlTokens`), the new `src/codecs/syntax.ts` (`mysqlSyntax`: tokens plus the clauses built from them), every token-using factory under `src/codecs/`, `src/grammar.ts` (the `trivia` hook), `src/tokens.ts` and `src/index.ts` (additions only), and `tests/trivia-hook.test.ts`. The hook and the internal signature changes are in [libs/mysql/DEVELOPMENT.md](../libs/mysql/DEVELOPMENT.md#grammar-hooks).

**Shape.** The comment rules are data: `{ rejected: { prefix, message }[] }`, with `/*!` and `/*+` for MySQL. `mysqlGrammar({ trivia: (base) => replacement })` copies the replacement, builds one token record and one syntax record from it, and passes the syntax record to every factory. The 22 module-level token constants are now built inside the factories, once per assembly. The default exports (`grammar`, the published codecs, `./tokens`) are the instances built from `mysqlTrivia`.

**Propagation test.** A neutral derivation adds a rejected `/*X!` opening. 23 sources put `/*X! a */` where a token is read: the schema document (before, between and after statements), the statement dispatch, between keywords, names and punctuation, the expression (its start, operators, operands, call arguments, `CAST`), cast and type names, a column definition and a view query. Each is a committed error at the opening with the derivation's message. The default grammar and an underived `mysqlGrammar()` read the same sources with `/*X!` as a comment, and both grammars write the same text. `captureIsolation` and `assertIndependent` confirm independence and unchanged shared state.

Inside a multi-word phrase (`IF /*X!*/ NOT EXISTS`), a failure is uncommitted by design, as it already was for `/*!`. The text is still rejected, but the error is reported at the phrase.

**Commands.** `pnpm --filter @uncutsql/mysql --filter @uncutsql/mysql-driver --filter @uncutsql/mariadb run check:test`: 575 (568 plus 7 new), 98 and 34 tests pass. `node scripts/check-codegen-boundaries.ts` passes. `pnpm bench:dialects` does not cover MySQL, so no parse benchmark was run.

**Type cost.** The command is the one of DIA-10-2, run from each package. Check times are single runs; the pre-change `libs/mysql` run of this session took 1.05 s.

| Project        | Before | After (source only) |  After | Change          |  Types | Check time |
| -------------- | -----: | ------------------: | -----: | --------------- | -----: | ---------: |
| `libs/mysql`   | 69,326 |              69,827 | 70,391 | +1,065 (+1.5 %) | 46,225 |     0.95 s |
| `libs/mariadb` | 55,392 |                   — | 55,889 | +497 (+0.9 %)   | 31,801 |     0.87 s |

The source changes account for +501 instantiations, and the new tests and compile-only checks for +564. The `libs/mariadb` figure rises through its test imports of `@uncutsql/mysql`. No "excessively deep" or "possibly infinite" error was reported.

### DIA-11-5: grammar hooks and neutral messages

**Files.** `libs/mysql/src/grammar.ts` (the `lexicon`, `typeNames`, `castTypes` and `keyParts` hooks), `src/codecs/type-name.ts` (the type-name member record), `src/codecs/expression/cast-type.ts` (optional cast-type keys), `src/codecs/create-table/table-elements.ts` (the key-part members and `rejectingMember`), the reworded messages under `src/lexer` and `src/codecs`, `src/index.ts` (additions only), and `tests/grammar-hooks.test.ts`. The hook shapes, internal signature changes and the before/after message table are in [libs/mysql/DEVELOPMENT.md](../libs/mysql/DEVELOPMENT.md#grammar-hooks).

**Hooks kept.** The amendment keeps all four. `lexicon` serves row 4 (P4), `typeNames` rows 8 and 9 (P6), `castTypes` row 11 (P7: without `json`, `real` and `year`, and a bare `float`), and `keyParts` row 17 (no probe; M14). Each hook is plain data or a member record, never a flag.

**Shape.**

- The type names became a record keyed by first word, with `Type` members (the canonical name) and `Rejected` members (a committed message). The 24 out-of-scope words became `Rejected` members.
- A form that reads as a name absent from the record is a committed error, so decoding and encoding agree: `FLOAT(30)` reads as `double`, and `CHAR VARYING` as `varchar`.
- One key-part list is built from the `keyParts` result and is shared by table elements and `CREATE INDEX`.

**Propagation test.** There is one neutral derivation per hook: a reserved `WIDGET`, type names without `json` plus a rejected `gadget`, cast types without `json` and with a bare `FLOAT`, and key parts whose `Expression` member is `rejectingMember(…)`. 28 sources reach the hooks through these fields:

- `createTable`: elements, `CHECK`, `DEFAULT`, generated columns;
- `createIndex`, `createView`, `expression`, `castType`, `typeName`, `columnDefinition`, `tableElement`, `identifier` and the `schema` document.

Each source is refused by its derivation and read by the default grammar and by an underived `mysqlGrammar()`. Rejections are committed at the word or the key part's `(`, and each derived grammar refuses to encode what it refuses to read. `captureIsolation` and `assertIndependent` cover the four derived grammars, one grammar with all four hooks, the default grammar and a plain one.

**Commands.** `pnpm --filter @uncutsql/mysql --filter @uncutsql/mysql-driver --filter @uncutsql/mariadb run check:test`: 584 (575 plus 9 new), 98 and 34 tests pass. `tsc --noEmit` passes in `libs/mysql-driver` and `libs/mariadb`. `node scripts/check-codegen-boundaries.ts` passes, and `libs/mysql` contains no `mariadb`.

**Type cost.** The command is the one of DIA-10-2, run from each package; check times are single runs.

| Project        | Before |  After | Change          |  Types | Check time |
| -------------- | -----: | -----: | --------------- | -----: | ---------: |
| `libs/mysql`   | 70,391 | 72,534 | +2,143 (+3.0 %) | 47,301 |     0.92 s |
| `libs/mariadb` | 55,889 | 57,290 | +1,401 (+2.5 %) | 32,372 |     0.75 s |

The figures include the new test file and the compile-only checks of the derived grammar. The `libs/mariadb` figure rises through its test imports of `@uncutsql/mysql`. No "excessively deep" or "possibly infinite" error was reported.

### DIA-11-6: column-attribute hooks

**Files.** `libs/mysql/src/grammar.ts` (the `columnAttributes` and `columnCombinations` hooks), `src/codecs/create-table/column-attributes.ts` (the `ConstraintCheck` member and the combination rules), `src/index.ts` (type additions), `tests/grammar-hooks.test.ts`, `tests/types.typecheck.ts`, and the `columnAttributes.ConstraintCheck` corpus entry in `tests/conformance.test.ts`. Hook shapes and internal signature changes are in [libs/mysql/DEVELOPMENT.md](../libs/mysql/DEVELOPMENT.md#grammar-hooks).

**Shape.** This is ADR 0012's "Column attributes (new)" row (P11, P12), which slice 4 left out.

- `CONSTRAINT [symbol] CHECK` moved from the attribute rule into a `ConstraintCheck` member, which also writes every check that has a `constraint`. `rejectingMember` can therefore refuse the prefix on decode and on encode.
- The rule "`GENERATED ALWAYS AS` directly after the type" became the only entry of a data list of combination rules, `(preceding, next) => message | undefined`. Column definitions apply every rule on decode (a committed error at the attribute) and on encode (`Expected <message>`).
- Neither hook is a flag.

**Propagation test.** There are three neutral derivations:

- `ConstraintCheck` refused;
- a rule that refuses `NULL`, `NOT NULL` and `PRIMARY KEY` after `Generated`;
- a rule that refuses a second `Check`.

Their 12 sources go through `createTable`, `columnDefinition`, `columnAttribute`, `tableElement` and `schema`. Each is refused with a committed error at the offending attribute, while the default and a plain grammar read it. Each derivation refuses to encode what it refuses to read. Mutating a hook's result after assembly changes nothing. `assertIndependent` and `captureIsolation` cover the new grammars and one grammar with every hook.

**Commands.** `pnpm --filter @uncutsql/mysql --filter @uncutsql/mysql-driver --filter @uncutsql/mariadb run check:test`: 592 (584 plus 6 new and 2 conformance cases), 98 and 34 tests pass. `check:types` passes in all three packages. `node scripts/check-codegen-boundaries.ts` passes.

**Type cost.** The command is the one of DIA-10-2, run from each package; check times are single runs.

| Project        | Before |  After | Change        |  Types | Check time |
| -------------- | -----: | -----: | ------------- | -----: | ---------: |
| `libs/mysql`   | 72,534 | 73,523 | +989 (+1.4 %) | 47,959 |     1.08 s |
| `libs/mariadb` | 57,290 | 57,540 | +250 (+0.4 %) | 32,506 |     0.90 s |

The `libs/mariadb` "before" is DIA-11-5's figure, since neither package has changed since then. No "excessively deep" or "possibly infinite" error was reported.

### DIA-11-7: MariaDB lexical data and grammar assembly

**Files.** `libs/mariadb/src/lexer/keywords.ts`, `src/lexer/trivia.ts`, `src/grammar.ts`, `src/tokens.ts`, `src/index.ts`, `package.json` and `tsdown.config.ts` (the `./tokens` entry), and `tests/trivia.test.ts`, `tests/grammar.test.ts`, `tests/package.test.ts`, `tests/types.typecheck.ts` and native item 2 in `tests/native.test.ts`. `libs/mysql` is unchanged. The hooks used are listed in [libs/mariadb/DEVELOPMENT.md](../libs/mariadb/DEVELOPMENT.md#grammar).

**Shape.** `mariadbGrammar()` calls `mysqlGrammar` with seven hooks and copies no MySQL rule. Each hook either returns MariaDB's data or wraps a base member with `rejectingMember`:

- `trivia`: MySQL's rejections plus `/*M!` (case-sensitive);
- `lexicon`: 686 words, 247 of them reserved;
- `typeNames`: `json` with row 9's message, plus `uuid`, `inet4` and `inet6`;
- `castTypes`: without `json`, `real` and `year`, with a bare `float`;
- `keyParts`: `Expression` refused;
- `columnAttributes`: `ConstraintCheck` refused;
- `columnCombinations`: MySQL's rule, plus two rules that refuse `NULL`, `NOT NULL` and `PRIMARY KEY` after `AS (…)` and a second column `CHECK`.

**Word lists.** `INFORMATION_SCHEMA.KEYWORDS` has 696 rows: 686 name-like words and 10 operators (`&& <= <> != >= << >> <=> => ||`). The reserved subset is P4's. Native item 2 checks both: the name-like `WORD` set equals `grammar.lexicon.keywords`, and the words for which `CREATE TEMPORARY TABLE t (<word> INT)` fails equal `grammar.lexicon.reserved`.

**Commands.** `pnpm -C libs/mariadb check:test`: 55 tests pass (34 plus 21 new, native included). `check:types`, `oxlint` and `node scripts/check-codegen-boundaries.ts` pass.

**Type cost.** The command is the one of DIA-10-2, run from each package; check times are single runs.

| Project        | Before |  After | Change          |  Types | Check time |
| -------------- | -----: | -----: | --------------- | -----: | ---------: |
| `libs/mysql`   | 73,523 | 73,523 | 0               | 47,959 |     0.98 s |
| `libs/mariadb` | 57,540 | 61,182 | +3,642 (+6.3 %) | 34,683 |     0.89 s |

The increase comes from the new source and its tests, which build the grammar through `mysqlGrammar`'s hook types. No "excessively deep" or "possibly infinite" error was reported.

### DIA-11-8: MariaDB fixtures, corpus and native items 4–5

**Files.** `libs/mariadb/tests/fixtures/schema/` (6 valid, 6 invalid and 6 out-of-scope files), `tests/conformance/corpus.ts` (the `./conformance` dev export), `tests/conformance.test.ts`, `tests/native/catalog.ts` and native items 4 and 5 in `tests/native.test.ts`. `libs/mysql` is unchanged. The fixture list and the snapshot's columns are in [libs/mariadb/DEVELOPMENT.md](../libs/mariadb/DEVELOPMENT.md#fixtures-and-corpus).

**Corpus.** 8 of MySQL's 13 valid fixtures are accepted and execute on MariaDB. The other 5 are excluded with their reasons: a named column CHECK (`checks.sql`), `JSON` (`defaults.sql`), generated `NOT NULL` (`generated.sql`) and functional key parts (`indexes.sql`, `keys.sql`). With MariaDB's 6, the corpus has 14 files.

**Directories moved by the probes.** The task placed generated `NOT NULL`, `CONSTRAINT name` on a column CHECK and functional key parts in `out-of-scope/`. P11, P12 and row 17 show that the server refuses them, and the native oracle confirms it, so they are in `rejected/invalid/`. The parser is unchanged.

**Conformance.** `columnAttributes.ConstraintCheck` refuses every input, so `grammarConformance`, which needs an accepted input per rule, runs on `grammar` without that member. A separate test checks the member's committed error and its encode refusal.

**Server fact found.** A foreign key with `ON DELETE SET NULL` (or `ON UPDATE SET NULL`) on a column that has a column CHECK fails: "Function or expression 'd' cannot be used in the CHECK clause of `d`" (errno 1901). The snapshot test uses `RESTRICT` instead. The model slice should decide whether to diagnose this case.

**Commands.** `pnpm -C libs/mariadb check:test`: 176 tests pass. `tests/conformance.test.ts` has 79. `tests/native.test.ts` has 78 and takes about 53 s with a cached darwin-arm64 server, of which startup is 10.5 s. `check:types`, `oxlint` and `node scripts/check-codegen-boundaries.ts` pass.

**Type cost.** The command is the one of DIA-10-2; check times are single runs.

| Project        | Before |  After | Change          |  Types | Check time |
| -------------- | -----: | -----: | --------------- | -----: | ---------: |
| `libs/mysql`   | 73,523 | 73,523 | 0               | 47,959 |          — |
| `libs/mariadb` | 61,182 | 62,407 | +1,225 (+2.0 %) | 35,925 |     0.96 s |

### DIA-11-9: model profile

**Files.** `libs/mysql/src/database.ts` (`mysqlModel`), `src/model/profile.ts` (new), `src/model/charsets.ts` (`CharsetTable`, `charsetRules`), `src/model/indexes.ts`, `tables.ts`, `namespaces.ts`, `data-type.ts`, `constraints.ts` and `views.ts`, `src/index.ts`, and `tests/model-hooks.test.ts` (new), with two reworded messages in `tests/database.test.ts` and the export list in `tests/package.test.ts`. The fields, internal signatures and changed messages are in [libs/mysql/DEVELOPMENT.md](../libs/mysql/DEVELOPMENT.md#model-profile).

**Shape.** This is the `libs/mysql` half of ADR 0012 slice 6 (rows 14, 15, 23 and 24 after P9, P12 and P13). `mysqlModel(profile?)` merges the given fields over `mysqlModelProfile`, builds the charset rules once, and returns closures over module-level `toSchema` and `fromSchema`. The exported functions are `mysqlModel()`'s.

- `charsets` is data: a collation → charset map and a charset → default map. Charset lists in messages come from it, so MySQL's messages keep their wording.
- `constraintNameScope` is `{ names(table), scope(identity), within }` rather than a flag: a per-table scope that counts a foreign key's `index` name is a five-line function.
- `usableKeyPart` is the only parameterized predicate of `model/indexes.ts`; survival, naming order and refusals are shared.

**Propagation test.** `tests/model-hooks.test.ts` has five tests: `mysqlModel()` and `mysqlModel(mysqlModelProfile)` give the exports' results; a made-up table with `koi8r`, another `utf8mb4` default and an alias kept as written changes resolution, defaults, messages and `fromDatabaseSchema`; a per-table scope accepts equal `CHECK` names in two tables and refuses a `CHECK` named like a foreign key's `index`; a `DESC`-covering rule removes MySQL's `DuplicateIndex` and changes `supportIndexes`; derived and default models alternate with stable results.

**Commands.** `pnpm -C libs/mysql check:test`: 432 tests pass (427 plus 5 new) and 165 native ones are skipped with `UNCUTSQL_MYSQL=off`. `check:types` passes in `libs/mysql`, `libs/mysql-driver` and `libs/mariadb`; `libs/mariadb`'s tests (110, native skipped), `oxlint` and `node scripts/check-codegen-boundaries.ts` pass. `libs/mysql/src` and `tests` contain no `mariadb`.

**Type cost.** The command is the one of DIA-10-2; check times are single runs.

| Project        | Before |  After | Change        |  Types | Check time |
| -------------- | -----: | -----: | ------------- | -----: | ---------: |
| `libs/mysql`   | 73,523 | 73,703 | +180 (+0.2 %) | 48,159 |     0.98 s |
| `libs/mariadb` | 62,407 | 62,488 | +81 (+0.1 %)  |      — |          — |

`libs/mariadb` is unchanged; its increase comes from `@uncutsql/mysql`'s new exported types. No "excessively deep" or "possibly infinite" error was reported.

### DIA-11-10: MariaDB model

**Files.** `libs/mariadb/src/charsets.ts`, `src/model.ts` and `src/index.ts`; `tests/database.test.ts` (new), `tests/conformance.test.ts`, `tests/native.test.ts` and `tests/package.test.ts`. `libs/mysql` is unchanged; no bug was found in it.

**Shape.** This is the `libs/mariadb` half of ADR 0012 slice 6. `src/model.ts` calls `mysqlModel(mariadbModelProfile)` once; the profile is:

- `charsets`: the `FULL_COLLATION_NAME`s of `COLLATION_CHARACTER_SET_APPLICABILITY` for ascii, latin1, utf8mb3 and utf8mb4 (4, 10, 219 and 262 rows). `COLLATIONS` alone (4, 10, 35, 78 rows, P9) lacks the 184 `uca1400` collations per utf8 charset, the defaults `utf8mb3_uca1400_ai_ci` and `utf8mb4_uca1400_ai_ci` among them, so it cannot be the table. The 44 `0900` aliases are collations of their own, with no canonicalization. `utf8` and `utf8_…` map to `utf8mb3` through MySQL's charset rules;
- `constraintNameScope`: per table (`tableKey`), `CHECK` names and each foreign key's constraint name, else its `index_name`;
- `usableKeyPart`: a key part without a prefix length, so `DESC` parts cover a foreign key.

**Tests.** `tests/database.test.ts` (7 tests): table counts and defaults, P9's eight declarations resolved as the server does, aliases (`utf8`, `utf8_general_ci`, upper-case `0900`, `uca1400` full names), rejections (unknown charset and collation, MySQL-only `utf8mb4_ja_0900_as_cs`, `binary`, a mismatched pair, an unknown pair on write-back), equal names in two tables, duplicates within a table (index names included), and `DESC` versus prefix coverage. `modelConformance("MariaDB", …)` runs over the 14 corpus files with a test-local dialect record whose lowering fails with `MariaDB lowering is not implemented`. Native item 3 compares the applicability view, `COLLATIONS` (127 rows, all in the table), `CHARACTER_SETS` defaults and the `utf8_` aliases with `src/charsets.ts`. Native item 6 executes each corpus file and `fromDatabaseSchema` of its JSON-restored model and compares the catalog snapshots and resolved column charsets; one more case checks 11 columns covering P9's declarations, `0900` and `uca1400` names.

**Commands.** `UNCUTSQL_MARIADB=off pnpm -C libs/mariadb check`: 147 tests pass, 82 native ones skipped. The native file passes in full (94 tests) against the embedded 12.3.4 server. `oxlint` and `oxfmt` are clean on the changed files.

**Type cost.** Same command as DIA-11-9.

| Project        | Before |  After | Change        |  Types | Check time |
| -------------- | -----: | -----: | ------------- | -----: | ---------: |
| `libs/mariadb` | 62,488 | 63,198 | +710 (+1.1 %) | 36,465 |     0.84 s |

### DIA-11-11: lowering profile

**Files.** `libs/mysql/src/migration/profile.ts` and `lowering.ts` (new), `names.ts`, `canonical.ts`, `alter.ts`, `lower.ts`, `encode.ts`, `src/index.ts`; `tests/lowering-hooks.test.ts` (new), with reworded messages in `tests/migration.test.ts` and four fixture scripts (`renumbering` up and down, `rename-derived`, `change-column`), and the export list in `tests/package.test.ts`. Fields, internal signatures and changed messages are in [libs/mysql/DEVELOPMENT.md](../libs/mysql/DEVELOPMENT.md#lowering-profile).

**Shape.** This is the `libs/mysql` half of ADR 0012 slice 7 (rows 22, 25 and 31 after P12, P14 and P16). `mysqlLowering(profile?)` merges the given fields over `mysqlLoweringProfile` (and `model` over `mysqlModelProfile`), builds the rules once, and returns closures over `lowerMigrationOf`, `encodeMigrationOf` and `canonicalSchemaOf`; the exports are `mysqlLowering()`'s.

- `derivedNames` is two functions of a context (`table`, `constraint`, `column`, `ordinal`, `previous`, `taken`) rather than name templates: P12's "lowest free `CONSTRAINT_<n>`" needs the taken names, and P13's foreign-key rule needs the `index` name.
- `renameRule` is a function of `(name, from, to)`; P14's server is `(name) => name`.
- `dropTables` is the statement form, `"multiTable"` or `"perTable"` (P16), not a server flag.
- `scriptHeader` is a profile field: MySQL's header stays exact, and a derived target names its own server.
- `model` carries the DIA-11-9 profile: lowering's `fromDatabaseSchema` refusals, charset resolution, supporting indexes and the collision scope follow it.

**Propagation test.** `tests/lowering-hooks.test.ts` has seven tests: `mysqlLowering()` and `mysqlLowering(mysqlLoweringProfile)` give the exports' plans, scripts and canonical names on three pairs; a made-up scheme (column name, lowest free `ck<n>`, index name, `fk_<table>_<n>`) changes the plan, script and canonical names, and dropping a column check renumbers nothing; a no-op rename rule removes MySQL's recreation of a declared `p_chk_named` and adds one for a derived `p_chk_1`; `perTable` splits `DROP TABLE c, p` into two statements in the same order; a header field replaces the first line and an empty plan stays `""`; a `DESC`-covering `model.usableKeyPart` removes a supporting index from the canonical model and the `CREATE TABLE`; derived and default instances alternate with stable results.

**Commands.** `UNCUTSQL_MYSQL=off pnpm -C libs/mysql check:test`: 439 tests pass (432 plus 7 new), 165 native skipped. `tsc --noEmit` passes for `libs/mysql`, `libs/mysql-driver` and `libs/mariadb`; `oxlint` and `oxfmt` are clean on the changed files. `rg -i mariadb libs/mysql` is empty (two pre-existing mentions in `DEVELOPMENT.md` were reworded).

**Type cost.** Same command as DIA-11-9; single runs.

| Project        | Before |  After | Change        |  Types | Check time |
| -------------- | -----: | -----: | ------------- | -----: | ---------: |
| `libs/mysql`   | 73,703 | 74,221 | +518 (+0.7 %) | 48,635 |     0.98 s |
| `libs/mariadb` | 63,198 | 63,528 | +330 (+0.5 %) |      — |          — |

`libs/mariadb` is unchanged; its increase comes from `@uncutsql/mysql`'s new exported types. No "excessively deep" or "possibly infinite" error was reported.

### DIA-11-12-b: drop-check form hook

**Files.** `libs/mysql/src/migration/profile.ts` (`DropCheckForm`, the `dropCheck` field), `encode.ts` (`encodeStatement` and `encodeAction` take the rules), `src/index.ts` (the type export), `tests/lowering-hooks.test.ts` (a neutral test; the alternating-instances test lists the field) and [libs/mysql/DEVELOPMENT.md](../libs/mysql/DEVELOPMENT.md#lowering-profile). `MysqlLoweringOverrides` takes the field through its existing type.

**Shape.** The revision of ADR 0012 (b): `dropCheck: "dropCheck" | "dropConstraint"`, MySQL's default `"dropCheck"`. Only the encoding of a dropped CHECK changes; `plan.ts` is unchanged, so one plan lowers under either form. No MariaDB name appears in `libs/mysql`.

**Commands.** `UNCUTSQL_MYSQL=off pnpm -C libs/mysql check:test`: 440 tests pass (439 plus the neutral test), 165 native skipped; the existing migration suites pass unchanged. `tsc --noEmit` passes for `libs/mysql` and `libs/mariadb`; `oxfmt` and `oxlint` are clean on the changed files. `rg -i mariadb libs/mysql` is empty.

**Type cost.** Single runs of `tsc --noEmit -p tsconfig.json --extendedDiagnostics`. The "before" column is the DIA-11-11 record; the tree was not reverted to re-measure it.

| Project        | Before |  After | Change        |  Types | Check time |
| -------------- | -----: | -----: | ------------- | -----: | ---------: |
| `libs/mysql`   | 74,221 | 74,258 | +37 (+0.05 %) | 48,659 |     0.94 s |
| `libs/mariadb` | 63,528 | 63,565 | +37 (+0.06 %) |      — |     0.79 s |

The increase is the new exported type and the field's type in `LoweringProfile` and `LoweringRules`; `libs/mariadb` moves by the same amount through `@uncutsql/mysql`.

### DIA-11-12: MariaDB lowering and dialect record

**Files.** `libs/mariadb/src/lowering.ts`, `src/dialect.ts` (new) and `src/index.ts`; `tests/names.test.ts`, `tests/migration.test.ts`, `tests/native/migrations.ts` (new), `tests/native.test.ts` (section 7), `tests/conformance.test.ts` and `tests/package.test.ts`. `libs/mysql` is unchanged by this part; the `dropCheck` hook came from DIA-11-12-b.

**Shape.** This is the `libs/mariadb` half of ADR 0012 slice 7. `mysqlLowering(mariadbLoweringProfile)` is called once; the profile is:

- `derivedNames`: a column `CHECK` is named after its column, a table `CHECK` takes the lowest free `CONSTRAINT_<n>` (P12); a foreign key takes its declared name, else its `index_name`, else `<n>` counting the table's foreign keys with neither (P13);
- `renameRule`: `(name) => name` (P14);
- `dropTables: "perTable"` (P16);
- `dropCheck: "dropConstraint"` (revision (a): `DROP CHECK` is a parse error on 12.3.4);
- `scriptHeader`: a MariaDB header; `model`: `mariadbModelProfile`.

Generated-column conversions use MySQL's shared rule, which matches P11 (revision (d)). `dialect` is named `mariadb`, has drop guards, and has no `resolveSemanticSchema` or `emptyDatabaseSchema`; `modelConformance` now runs on it instead of the test-local record.

**Native results (12.3.4).** Section 7 of `tests/native.test.ts`, statements run one at a time:

- server-assigned CHECK, foreign-key and index names equal the derived ones for the 14 corpus files and the naming cases;
- each of the 14 corpus files migrates empty → fixture → empty; the migrated catalog equals the fresh one, except `CHECK_CONSTRAINTS.LEVEL` (revision (c)), and the emptied catalog equals the initial one;
- row 19: STORED → plain and plain → STORED on a table with a row;
- row 22: removing `CONSTRAINT_1` drops `CONSTRAINT_1` and `CONSTRAINT_2` with `DROP CONSTRAINT` and re-adds the survivor as `CONSTRAINT_1`; added checks and a foreign key take `a`, `CONSTRAINT_2` and `` `2` ``;
- row 25: `RENAME TABLE` alone; row 31: `DROP TABLE c` then `DROP TABLE p`;
- drop guards on an empty table and an all-NULL column.

No other divergence was found.

**Commands.** `pnpm -C libs/mariadb check`: 277 tests pass against the embedded server, 117 of them native. With `UNCUTSQL_MARIADB=off`, 160 pass and 117 are skipped. `oxlint` and `oxfmt` are clean on `libs/mariadb`.

**Type cost.** `npx tsc --noEmit -p libs/mariadb/tsconfig.json --extendedDiagnostics`, single run. The "before" column is the DIA-11-12-b record.

| Project        | Before |  After | Change        |  Types | Check time |
| -------------- | -----: | -----: | ------------- | -----: | ---------: |
| `libs/mariadb` | 63,565 | 64,544 | +979 (+1.5 %) | 37,337 |     0.81 s |

### DIA-11-13: driver profile

**Files.** `libs/mysql-driver/src/profile.ts` (new), `index.ts`, `connection.ts`, `history.ts`, `inspect.ts`, `catalog.ts` and `script.ts`; `tests/profile.test.ts` (new) and the export list in `tests/package.test.ts`. Fields, internal signatures and changed messages are in [libs/mysql-driver/DEVELOPMENT.md](../libs/mysql-driver/DEVELOPMENT.md#driver-profile).

**Shape.** ADR 0012 slice 8. `mysqlExecutor(profile)` takes a whole `MysqlDriverProfile` (no partial merge, unlike `mysqlLowering`), builds its script protocol from `profile.trivia` once, and threads the other fields as parameters; `executor` is `mysqlExecutor(mysqlProfile)`. Each module keeps its MySQL default as a defaulted trailing parameter, so the exported functions keep their behavior and no module imports the profile at run time.

- `dialect` is `{ name, canonicalDatabaseSchema }` rather than the `Dialect` record: the executor needs the lowering's canonical form, which the record does not carry.
- `introspection` adds a `columnDefault` reader to the queries and the `COLUMN_TYPE` parser. P15's quoted `COLUMN_DEFAULT`, its `NULL` text and its `current_timestamp()` expressions cannot be mapped to MySQL's forms in SQL alone. The history and progress tables are validated through the profile's parser and reader, so `int(11)` and a `'NULL'` default on `last_error` can pass.
- Queries take the database list as SQL text (`'shop', 'audit'`), so a derived profile edits MySQL's statements (`mysqlProfile.introspection.queries(list)`). A fingerprint kind may have no statement.
- `systemDatabases` stays a field although P19 found MySQL's four names, because the ADR's hook table lists it.

**Not hooked.** The messages that name MySQL (target refusals, the implicit-commit and server-upgrade messages, "adopt is not available for MySQL"), `UNCUTSQL_MYSQL_PASSWORD`, the guard's `DROP CHECK` and the check-violation errno 3819 stay MySQL's. Slice 10's partial-failure tests 8–9 need the last two.

**Commands.** `pnpm -C libs/mysql-driver check:test`: 107 tests pass against the native MySQL server (98 plus 9 new); with `UNCUTSQL_MYSQL=off`, 38 pass and 69 are skipped. `tsc --noEmit` passes for `libs/mysql-driver` and `apps/demo`. `oxlint` and `oxfmt` are clean on the package, and `rg -i mariadb libs/mysql-driver` is empty.

**Type cost.** `npx tsc --noEmit -p libs/mysql-driver/tsconfig.json --extendedDiagnostics`, single runs, before and after the change.

| Project             | Before |  After | Change          |  Types | Check time |
| ------------------- | -----: | -----: | --------------- | -----: | ---------: |
| `libs/mysql-driver` | 69,605 | 71,235 | +1,630 (+2.3 %) | 39,630 |     0.83 s |

### DIA-11-14-a: omitted-action form hook

**Files.** `libs/mysql/src/migration/profile.ts` (`OmittedActionForm`, the `omittedAction` field), `canonical.ts` (`physicalTableOf` reads the field), `src/index.ts` (the type export), `tests/lowering-hooks.test.ts` (a neutral test), [libs/mysql/DEVELOPMENT.md](../libs/mysql/DEVELOPMENT.md#lowering-profile), and `libs/mariadb/src/lowering.ts`, which sets `"NO ACTION"`, its current behavior, because the field is required (slice 9 sets `"RESTRICT"`).

**Shape.** The revision of ADR 0012 (DIA-11-14). `mysqlLowering({ omittedAction: "RESTRICT" })` gives an omitted foreign-key action the canonical value `RESTRICT`, and lowering a key without actions to the same key with explicit `RESTRICT` writes no `ALTER`. Under the default, that pair still writes a foreign-key re-create.

**Commands.** `UNCUTSQL_MYSQL=off pnpm -C libs/mysql check:test`: 441 tests pass (440 plus the neutral test), 165 native skipped. `UNCUTSQL_MARIADB=off pnpm -C libs/mariadb check:test`: 160 pass, 117 skipped. `tsc --noEmit` passes for `libs/mysql`, `libs/mariadb` and `libs/mysql-driver`. `oxlint` and `oxfmt` are clean on the changed files. `rg -i mariadb libs/mysql/src libs/mysql/tests` is empty.

**Type cost.** Single runs of `tsc --noEmit -p tsconfig.json --extendedDiagnostics`. The "before" column of `libs/mysql` is the DIA-11-12-b record, re-measured on the unchanged tree. The `libs/mariadb` "before" is the DIA-11-12 record, not re-measured.

| Project        | Before |  After | Change        |  Types | Check time |
| -------------- | -----: | -----: | ------------- | -----: | ---------: |
| `libs/mysql`   | 74,258 | 74,290 | +32 (+0.04 %) | 48,683 |     0.95 s |
| `libs/mariadb` | 64,544 | 64,574 | +30 (+0.05 %) |      — |          — |

The increase is the new exported type, the field in `LoweringProfile` and `LoweringRules`, and the physical-set read. Check time is noisy: the same session's "before" run took 1.23 s.

### DIA-11-14: MariaDB driver connection, introspection and fingerprint

**Files.** `libs/mariadb-driver` (new: `src/profile.ts`, `src/index.ts`, four test files), the `mariadb-driver` edge and a gate against importing `mysql2` in `scripts/check-codegen-boundaries.ts`, the workspace-only `./conformance` and `./native-testing` exports of `@uncutsql/mariadb`, `mariadbTrivia` exported from `@uncutsql/mariadb/tokens`, `omittedAction: "RESTRICT"` in `mariadbLoweringProfile`, and a `passwordVariable` profile field in `libs/mysql-driver`. The profile's values are in [libs/mariadb-driver/DEVELOPMENT.md](../libs/mariadb-driver/DEVELOPMENT.md#driver-profile).

**Shape.** ADR 0012 slice 9. `executor` is `mysqlExecutor(mariadbProfile)`; `parseTarget` calls MySQL's parser with the `mariadb` scheme, MySQL's system databases (P19) and `UNCUTSQL_MARIADB_PASSWORD`. `REFERENTIAL_CONSTRAINTS` reports an omitted action as `RESTRICT`, so the lowering's `omittedAction` field (DIA-11-14-a) makes the canonical form match; the driver folds nothing. The target refusal now says "Invalid target" instead of "Invalid MySQL target" ([changed messages](../libs/mysql-driver/DEVELOPMENT.md#driver-profile)).

**Open issue.** MariaDB stores `DEFAULT (1)` as the literal `1`, so a parenthesized constant default reads back as a literal; no fixture declares one, and a native test records it.

**Commands.** `pnpm -C libs/mariadb-driver check:test`: 54 tests pass, 40 of them native against 12.3.4 (17.0 s for the native file, server cached), including live-model equality for all 14 corpus fixtures (`qualified-names.sql` and `name-scope.sql` among them). With `UNCUTSQL_MARIADB=off`, 14 pass and 40 are skipped. `pnpm -C libs/mysql-driver check:test`: 108 pass; `pnpm -C libs/mariadb check:test`: 277 pass. The boundary script passes, `mysql2` appears only in comments of `libs/mariadb-driver/dist`, and `rg -i mariadb libs/mysql-driver libs/mysql/src libs/mysql/tests` is empty.

**Type cost.** Single runs of `tsc --noEmit -p tsconfig.json --extendedDiagnostics`. The `libs/mysql-driver` "before" is the DIA-11-13 record; the change also includes DIA-11-14-a's `libs/mysql` field (71,255 was measured with `passwordVariable` alone, before it).

| Project               | Before |  After | Change        |  Types | Check time |
| --------------------- | -----: | -----: | ------------- | -----: | ---------: |
| `libs/mysql-driver`   | 71,235 | 71,276 | +41 (+0.06 %) | 39,655 |     0.87 s |
| `libs/mariadb-driver` |      — | 68,757 | new           | 37,118 |     0.83 s |

### DIA-11-15: MariaDB driver execution

**Files.** `libs/mariadb-driver/tests/native.test.ts` (an execution section) and [libs/mariadb-driver/DEVELOPMENT.md](../libs/mariadb-driver/DEVELOPMENT.md#execution-and-history). No source changed: `mariadbProfile` needed no new field, and `libs/mysql-driver` is unchanged.

**Shape.** ADR 0012 slice 10, part 1, through `mysqlExecutor(mariadbProfile)`: `migrationConformance("MariaDB", …)` over the 14 corpus fixtures; apply with checkpoint resumption and a no-op re-apply, history rows with `dialect = 'mariadb'` and `server_version = '12.3.4-MariaDB'`; a history row rewritten to `mysql` or `postgresql` refused as "not a matching prefix"; rollback to the empty database; structural drift (`Database schema differs (applied)`) and expression-only drift through the fingerprint (`default <default>.t.a`); P17 (a 41-character `GET_LOCK` held across `CREATE`, `ALTER` and `COMMIT`, seen taken by another session); two concurrent applies recording each file once; and the 5 s lock timeout. Partial-failure tests are left to part 2.

**Open issue.** The implicit-commit, server-upgrade and "adopt is not available for MySQL" messages still name MySQL under MariaDB ([DEVELOPMENT.md](../libs/mariadb-driver/DEVELOPMENT.md#open-issues)); no test asserts them.

**Native timings.** 12.3.4 on darwin-arm64, server cached, one run of `node --test tests/native.test.ts`.

| Check                                    |        Time |
| ---------------------------------------- | ----------: |
| Native file (63 tests)                   |      37.6 s |
| `migrationConformance`, per fixture (14) | 0.63–1.85 s |
| Apply 3 files, resume, no-op             |      0.96 s |
| Rollback of 2 files                      |      1.01 s |
| Drift (structural and fingerprint)       |      0.57 s |
| P17 lock across DDL and `COMMIT`         |      0.15 s |
| Two concurrent applies                   |      0.93 s |
| Lock timeout                             |      5.36 s |

**Commands.** `pnpm -C libs/mariadb-driver check:test`: 77 tests pass (54 plus 23 new), 61 native against 12.3.4; with `UNCUTSQL_MARIADB=off`, 16 pass and 61 are skipped. `tsc --noEmit` passes for `libs/mariadb-driver`; `oxlint` and `oxfmt` are clean on the test file; `rg -i mariadb libs/mysql-driver` is empty.

**Type cost.** `tsc --noEmit -p tsconfig.json --extendedDiagnostics`, single run; "before" is the DIA-11-14 record.

| Project               | Before |  After | Change         |  Types | Check time |
| --------------------- | -----: | -----: | -------------- | -----: | ---------: |
| `libs/mariadb-driver` | 68,757 | 69,393 | +636 (+0.92 %) | 37,455 |     0.84 s |

### DIA-11-16: MariaDB driver partial failure and resumption

**Files.** `libs/mariadb-driver/tests/native.test.ts` (a partial-failure section), `libs/mariadb-driver/src/profile.ts` (`guard`), `libs/mysql-driver/src/{profile,index}.ts` (the `guard` field), `libs/mysql-driver/package.json` (development export `./testing` for `StatementHook`), and the [MariaDB driver notes](../libs/mariadb-driver/DEVELOPMENT.md#partial-failure-and-resumption).

**Shape.** ADR 0012 slice 10, part 2: ADR 0010's partial-failure tests 1–9, ported from `libs/mysql-driver` through `StatementHook` and `mysqlExecutor(mariadbProfile)`. All nine apply; none is omitted. P16 (each DDL commits, atomic `ALTER`/`RENAME`, per-table drops) and P17 (`GET_LOCK` across DDL) need no change to resumption.

**Hook added.** `MysqlDriverProfile.guard: { drop: "dropCheck" | "dropConstraint", violationErrno }`, MySQL's `{ "dropCheck", 3819 }`. MariaDB raises 4025 (`ER_CONSTRAINT_FAILED`) for a guard over data and has no `DROP CHECK`; without the field, test 8 reported the failed guard as an ordinary stopped statement and kept guard 1. The neutral MySQL test runs the guard scenario with `dropConstraint` (guards removed) and with errno 1 (stopped statement, guard kept).

**Expected-text differences.** `Duplicate entry '1' for key 'a'` (MySQL `'t.a'`); `Unknown column 'missing' in 'SELECT'` (MySQL `'field list'`); a guard refusal reads ``CONSTRAINT `__uncutsql_guard_1` failed for `db`.`a` ``; test 4's "differs" list adds `default <default>.z.extra`, because MariaDB's fingerprint has an entry for every column default.

**Commands.** `pnpm --filter @uncutsql/mariadb-driver check:test`: 89 tests pass (73 native against 12.3.4; 16 pass and 73 skip with `UNCUTSQL_MARIADB=off`); native file 52.3 s, of which tests 1–9 take about 22 s (test 1's first connection 11 s). `pnpm --filter @uncutsql/mysql-driver check:test`: 110 pass against MySQL 8.4. `tsc --noEmit` passes for `libs/mysql-driver`, `libs/mariadb-driver` and `libs/cli`; `oxlint` and `oxfmt` are clean on changed files; `libs/mysql-driver` contains no `mariadb`.

**Type cost.** `tsc --noEmit -p tsconfig.json --extendedDiagnostics`, single run.

| Project               | Before |  After | Change         |
| --------------------- | -----: | -----: | -------------- |
| `libs/mysql-driver`   | 71,276 | 71,318 | +42 (+0.06 %)  |
| `libs/mariadb-driver` | 69,393 | 70,177 | +784 (+1.13 %) |

### DIA-11-18: closure

**Status: closed.** The milestone is done.

**Greps** (repository root, after rewording the `dropCheck` note in `libs/mysql/DEVELOPMENT.md` to cite only ADR 0012 revision (a)):

- `rg -i mariadb libs/mysql libs/mysql-driver`: empty.
- `rg -i mariadb libs/core/src`: empty.
- `libs/cli/package.json`: no `mysql` or `mariadb` match; it depends on no MySQL-family package.

**Native suite timings** (darwin-arm64, server cached, `node --test` on each file; the last two overlapped):

| Suite                                      | Tests | Result | Duration |
| ------------------------------------------ | ----: | ------ | -------: |
| `libs/mariadb/tests/native.test.ts`        |   129 | pass   |   82.1 s |
| `libs/mariadb-driver/tests/native.test.ts` |    75 | pass   |   51.3 s |
| `apps/demo/tests/mariadb.test.ts`          |     3 | pass   |   18.8 s |

## DIA-14: DuckDB schema subset

Slices of [ADR 0013](adr/0013-duckdb-schema-subset.md). The type-check cost is measured with `pnpm --filter @uncutsql/duckdb exec tsc --noEmit -p tsconfig.json --extendedDiagnostics`, as in the DIA-10 sections.

### DIA-14-2: package scaffold and trivia

**Package.** `libs/duckdb` mirrors `libs/mysql`'s manifest, tsconfig and tsdown config with the dependencies of ADR 0013 Decision 2 (codec, core and effect; conformance and tsdown as devDependencies) and no `@duckdb/node-api` yet. Its exports are `.` and `./tokens`. `index.ts` exports nothing, so there is no `dialect` record.

**Trivia.** `skipDuckdbTrivia` and `trivia` implement ADR 0013 Decision 3. `#` is not a comment. `/* … */` does not nest: an inner `/*` and an unclosed `/*` are committed errors, reported at the outer opening.

**Boundaries.** `scripts/check-codegen-boundaries.ts` gains the `duckdb` edges, extends the driver ban to `libs/duckdb/src` and bans `@duckdb/*` and `duckdb` in the client pattern.

**Tests.** `tests/trivia.test.ts` and `tests/package.test.ts`: 29 tests, all passing.

**Type cost.**

| Project       | Instantiations | Types | Check time |
| ------------- | -------------: | ----: | ---------: |
| `libs/duckdb` |          6,618 | 4,280 |     0.14 s |

### DIA-14-3: native harness and probes

**Package.** `@duckdb/node-api` `2.0.1-r.1` is an exact devDependency. `pnpm-lock.yaml` pins `@duckdb/node-bindings` and its eight platform packages with integrity hashes. The workspace supply-chain policy accepted it without an exclusion, and there is no `allowBuilds` entry. Installed size on darwin-arm64: node-api 1.7 MB, node-bindings 0.1 MB, and the platform package 63 MB (`libduckdb.dylib` 65.5 MB on disk, `duckdb.node` 0.5 MB). The download was 19.8 MB.

**Harness.** `tests/native/engine.ts` (export `./native-testing`) opens one `:memory:` instance per check with `autoinstall_known_extensions` and `autoload_known_extensions` set to `false`. `UNCUTSQL_DUCKDB=off` skips the checks, any other value throws, and a bindings load failure throws the remedy. The loader can be injected.

**Start time** (darwin-arm64, Node 24): loading the module takes 83 ms. Create, connect, `SELECT 1` and close take 46 ms for the first instance, and a median of 10.7 ms (max 13.2 ms) over the next 19. `tests/native.test.ts` (15 tests) runs in about 0.3 s.

**Probe results.** Each one is asserted in `tests/native/probes.ts`.

| Probe | Observation                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1    | `version()` is `v2.0.1`.                                                                                                                                                                                                                                                                                                                                                                                                         |
| P2    | `preserve_identifier_case` is `preserve_case`. `enable_legacy_parser` is absent, because it belongs to the `legacy_parser` extension. A default instance autoloads that extension and reports `false`.                                                                                                                                                                                                                           |
| P3    | Block comments **nest**: `/* /* */ */` and three nested levels execute. `/* /* */` and `/* x` fail with `Parser Error: unterminated /* comment`. `--` at the end of input is accepted.                                                                                                                                                                                                                                           |
| P4    | `duckdb_keywords()` (`keyword_name`, `keyword_category`) has four categories: `column_name` 55, `reserved` 75, `type_function` 36, `unreserved` 342 (508 in total).                                                                                                                                                                                                                                                              |
| P5    | `'a\b'` is three characters. `'a' 'b'` is a syntax error. `'a'` followed by a newline and `'b'` gives `ab`, also with a `--` comment ending the first line.                                                                                                                                                                                                                                                                      |
| P6    | `` `MyTab` `` creates catalog name `MyTab`. Then `"MyTab"` is a duplicate, and `mytab`, `` `MYTAB` `` and `"MYTAB"` all resolve to it. `"B"` then `` `b` `` is a duplicate: quoted names compare case-insensitively in both forms.                                                                                                                                                                                               |
| P13   | `GENERATED ALWAYS AS IDENTITY` and `GENERATED BY DEFAULT AS IDENTITY` give `Parser Error: syntax error at or near "IDENTITY"`.                                                                                                                                                                                                                                                                                                   |
| P15   | A default instance has both autoload settings `true`, and the harness instance has both `false`. `CREATE TABLE … (x INET)` then fails ("… exists in the inet extension"). `JSON` and `GEOMETRY` columns are accepted: `json` is statically linked, as are `autocomplete`, `core_functions`, `icu` and `parquet`, and `GEOMETRY` is a core type. This contradicts ADR 0013's P15 wording and fact 15 (revision note, 2026-12-01). |

**Tests.** `tests/native.test.ts` holds native item 1, a no-shared-instance check, the eight probes and five configuration tests (default, `off` with its reason, invalid values, failing load with remedy, instance options). With `package.test.ts` and `trivia.test.ts`, there are 45 tests, all passing.

**Type cost.** `libs/duckdb` (src and tests): 7,265 instantiations, 5,024 types, 0.14 s.

### DIA-14-4: lexical layer

**Files.** `src/lexer/keywords.ts`, `lexicon.ts`, `identifier.ts`, `strings.ts`, `numbers.ts`, `operators.ts` and `src/codecs/lexical.ts` implement ADR 0013 Decision 3. Nothing is imported from another dialect. `./tokens` exports the codecs, the name classes, the keyword arrays and the lexicon helpers.

**Keywords.** The four arrays were read from the pinned engine (`duckdb_keywords()`, 508 words). `columns`, `generated`, `map`, `struct`, `try_cast` and `tuple` are both `column_name` and `type_function`. A name class therefore excludes the keywords that are in none of its allowed categories, rather than the union of the other categories: object and column names take unreserved and `column_name` keywords bare, function names take unreserved and `type_function` keywords, and labels (including names after `.`) take any keyword. Native item 2 compares the sorted lists per category.

**Tokens.** The operator scanner matches whole tokens from one table, longest first: the supported tokens and the rejected ones of Decision 3. A rejected operator, `$n`, a dollar quote, `$` or a non-ASCII character, `E'`, `B'` and `X'` are checked at every token start, after trivia, and fail committed with a message naming the form.

**Tests.** `tests/lexical.test.ts` (25 tests) and native item 2. The package has 71 tests, all passing.

**Type cost.** `libs/duckdb` (src and tests): 8,808 instantiations, 6,036 types, 0.48 s.

### DIA-14-5: type names and the first grammar assembly

**Files.** `src/codecs/type-name.ts` (`typeNameRule`), `src/grammar.ts` (`duckdbGrammar`, `grammar`, `typeName`, exported from `.`) and `src/model/data-type.ts` (`DuckdbDataType`, `toDataType`, `fromDataType`, `formatDataType`; not exported yet). `duckdbGrammar()` copies the lexicon, ties the type-name knot with `lazy` and returns a frozen `{ lexical, lexicon, typeName }`.

**Codec.** It reads the closed list of ADR 0013 Decision 4 and writes the `duckdb_columns().data_type` spelling: `DECIMAL(p,s)` without a space, `ENUM('a', 'b')`, `STRUCT(a T, …)`, `MAP(K, V)`, `UNION(t T, …)`, suffixes as written. It also refuses, with committed errors, forms that the ADR's list does not name but the server accepts: `DOUBLE PRECISION`, `CHAR VARYING`, `TIME`/`TIMESTAMP WITHOUT TIME ZONE` ("write …"), parameters on a parameterless type (`TIMESTAMP(3)` is `TIMESTAMP_MS` for DuckDB), quoted and schema-qualified type names, and a trailing comma in `STRUCT`/`UNION`. Server-side bounds are committed errors too: DECIMAL width 1–38 and scale ≤ width, ARRAY length 1–100000, and duplicate ENUM values.

**P8** (inline ENUM, `LIST(T)`, suffix order, canonical text):

| Check                                     | Observation                                                                                                                                                                              |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ENUM('a', 'b')` column                   | Accepted; `data_type` is `ENUM('a', 'b')`. `ENUM()` and duplicate values are rejected, `''` and `ENUM('a', 'A')` are accepted.                                                           |
| `LIST(INTEGER)`, `ARRAY(INTEGER)`         | Rejected (`Expected a constant as type modifier`; `syntax error at or near "ARRAY"`).                                                                                                    |
| `INTEGER[3][]`                            | `typeof(x)` is `INTEGER[3][]` and `typeof(x[1])` is `INTEGER[3]`: a LIST of `INTEGER[3]`.                                                                                                |
| `VARCHAR(10)`, `DECIMAL(18,)`             | Both accepted (`VARCHAR`, `DECIMAL(18,0)`), so the committed errors stand.                                                                                                               |
| `data_type` of 34 types, aliases included | Equal to `format(parse(source))` for each, nested to depth 5. Field names are quoted for every keyword (`"key"`, `"map"`, `"select"`) and otherwise kept bare in their case (`MyField`). |

**P16.** `STRUCT(a INTEGER, A VARCHAR)`, `STRUCT("Ab" …, aB …)` and `UNION(a …, A …)` fail with `Binder Error: Duplicate type parameter … for type "STRUCT"`/`"UNION"`. Nested structs have their own name spaces. The codec rejects these duplicates with a committed error at the second name.

P8 gave an ADR 0013 revision note (2026-12-01): `LIST(T)` is server-invalid, `''` is a valid ENUM value, and field names quote every keyword. Decisions 4 and 5 are unchanged.

**Tests.** `tests/type-name.test.ts` (19 tests) and native P8 and P16. The package has 92 tests, all passing.

**Type cost.**

| Measurement                                                        | Instantiations | Types | Check time |
| ------------------------------------------------------------------ | -------------: | ----: | ---------: |
| `libs/duckdb` (src and tests)                                      |         11,810 | 8,220 |     0.30 s |
| `src/codecs/lexical.ts` alone (with its imports)                   |          6,894 | 4,062 |     0.23 s |
| `src/codecs/type-name.ts` alone (recursive AST, codec and lexical) |          9,222 | 5,025 |     0.22 s |

The recursive AST and its codec add 2,328 instantiations over the lexical layer, and the package grows by 3,002. That is far below the 46,584 threshold (twice MySQL's 23,292 at DIA-10-4). The AST is already stated as interfaces (`TypeName` is a union of eight), so no fallback was needed. The single-file measurements use a temporary tsconfig that extends `tsconfig.node.json` with only that file in `files`.

### DIA-14-6: expressions

**Files.** `src/codecs/expression/` (`precedence.ts`, `types.ts`, `members.ts`, `expression-family.ts`, `syntax.ts`, `primaries.ts`, `operators.ts`, `duckdb-members.ts`) and `src/grammar.ts`. `assembleDuckdbGrammar(duckdbGrammarRules)` ties the type-name and expression knots once with `lazy` and returns a frozen `{ expression, lexical, lexicon, typeName }`; `expression` and the AST types are exported from `.`. The structure mirrors `libs/mysql` (member record keyed by node tag, `memoizeByPrecedence`, `rejectedSubqueries`) without importing it.

**P11.** Each adjacent pair evaluated natively in its two groupings; the unparenthesized source equals the table's grouping in every case, so the ADR 0013 order stands.

| Pair           | Source                       | Table grouping | Other grouping                     |
| -------------- | ---------------------------- | -------------- | ---------------------------------- |
| `[ ]` / `::`   | `[1, 2][1]::VARCHAR`         | `1`            | `[` (cast first)                   |
| `::` / unary - | `-128::TINYINT`              | out of range   | `-128`                             |
| unary - / `*`  | `- 64::TINYINT * 2::TINYINT` | `-128`         | INT8 overflow                      |
| `*` / `+`      | `1 + 2 * 3`                  | `7`            | `9`                                |
| `+` / `\|\|`   | `1 + 2 \|\| 3`               | `33`           | binder error `+(INTEGER, VARCHAR)` |
| `\|\|` / LIKE  | `'a' \|\| 'b' LIKE 'ab'`     | `true`         | `afalse`                           |
| BETWEEN / `=`  | `0 BETWEEN 0 AND 1 = 0`      | `false`        | `true`                             |
| `=` / IS       | `0 = NULL IS NULL`           | `true`         | `false`                            |
| IS / NOT       | `NOT NULL IS NULL`           | `false`        | `true`                             |
| NOT / AND      | `NOT false AND false`        | `false`        | `true`                             |
| AND / OR       | `true OR true AND false`     | `true`         | `false`                            |

Chaining, recorded as `chainingCases` (13 cases):

- `1 = 1 = true` and `1 IS DISTINCT FROM 2 IS DISTINCT FROM true` fail with "Chained comparisons are not supported".
- `1 IN (1) IN (true)` and `1 IN (1) BETWEEN false AND true` are read; `'a' LIKE 'a' LIKE …`, `… BETWEEN … BETWEEN …` and `'a' LIKE 'a' IN (…)` are syntax errors, and so is `1 IN (1) || 'a'`.
- `NOT` starts a comparison operand (`1 = NOT 1 = 1` is `1 = NOT (1 = 1)`), never a `||` operand, a LIKE pattern or a BETWEEN bound.
- `1 IS NULL = false` and `1 IS NULL + 1` are read as `(1 IS NULL) …`.

The codec encodes these as data, not machinery: each infix step has a `left` limit and a `result` level (`inChain` 6.5 for `IN`, `isNullChain` 8.5 for `IS NULL`), and `NOT` has an `admitted` level of 7. It refuses every form DuckDB refuses, and also `IS NULL` followed by a comparison or an arithmetic operator, asking for parentheses instead of guessing. No pair differs from the table; the ADR gained a revision note for the chaining rules.

**Rejected variants.**

- One cast node written always as `CAST(…)`: simpler, but it would drop the `::` level from the encoder. `CastExpression.syntax` keeps the form.
- Detecting `:=` and `->` in a rejection member: the lexer rejects them first, with a message naming the operator, wherever a token is attempted after a name.

**Tests.** `tests/expression.test.ts` (14 tests), `tests/grammar.test.ts` (3) and native P11. The package has 111 tests, all passing.

**Type cost.**

| Measurement                   | Instantiations |  Types | Check time |
| ----------------------------- | -------------: | -----: | ---------: |
| `libs/duckdb` (src and tests) |         18,897 | 12,997 |     0.35 s |

The expression slice adds 7,087 instantiations over DIA-14-5 (11,810).

### DIA-14-7: CREATE SCHEMA, CREATE TABLE and the schema document

**Files.** `src/codecs/create-schema.ts`, `src/codecs/create-table/` (`clauses.ts`, `types.ts`, `column-attributes.ts`, `table-constraints.ts`, `create-table.ts`), `src/codecs/schema.ts`, `src/grammar.ts` and `src/index.ts`. `assembleDuckdbGrammar` builds the clause syntax once and three frozen member records (`columnAttributes`, `tableConstraints`, `statements`) from `duckdbGrammarRules`. The grammar gains `columnAttribute`, `columnDefinition`, `tableElement`, `createSchema`, `createTable`, `statement` and `schema`; `.` exports `schema`, `statement`, `createSchema`, `createTable` and the AST types. The structure mirrors `libs/mysql` without importing it.

**Decisions within the ADR.**

- `DEFAULT` reads the whole expression but writes only literals, calls, casts, constructors, `CASE`, unary and binary operators bare, because DuckDB refuses `DEFAULT NOT TRUE` and `DEFAULT NULL IS NULL`. DuckDB does not keep the parentheses (`column_default` is the same).
- Forms DuckDB refuses are committed errors that say what is wrong: a generated column with another attribute, a second `DEFAULT` or `PRIMARY KEY` on one column, `STORED`, and the deferral keywords.
- A trailing comma in the element list is accepted by DuckDB and refused by the parser, like the trailing comma in `STRUCT`.

**P7** (declared constraint names, placement):

| Check                                                                  | Observation                                                                                                                                                            |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONSTRAINT name` on CHECK, PRIMARY KEY, NOT NULL, FOREIGN KEY, UNIQUE | Accepted everywhere, and the name is dropped: `duckdb_constraints()` holds `<table>_<columns>_check`, `_pkey`, `_key`, `_not_null` and `_<columns>_<referenced>_fkey`. |
| The same table with column-level and with table-level constraints      | Equal rows apart from `constraint_index`. `duckdb_tables().sql` keeps the placement, so the native snapshot compares it and the formatter keeps placement.             |

**P9** (foreign keys):

| Check                                                        | Observation                                                                                   |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `ON DELETE`/`ON UPDATE` `RESTRICT`, `NO ACTION`              | Accepted.                                                                                     |
| `CASCADE`, `SET NULL`, `SET DEFAULT`                         | `Parser Error: FOREIGN KEY constraints cannot use CASCADE, SET NULL or SET DEFAULT`.          |
| Target in another schema, qualified either way               | `Binder Error: Creating foreign keys across different schemas or catalogs is not supported`.  |
| Unqualified target from a table in schema `s`                | Looked up in `s`: `REFERENCES q` finds `s.q`, and `REFERENCES p` fails when `p` is in `main`. |
| Referenced columns that are not a key; no columns and no key | `Binder Error: Failed to create foreign key: …` (both). A unique key is accepted as a target. |
| `DEFERRABLE`, `INITIALLY DEFERRED`, `DEFERRED`, `MATCH FULL` | Syntax errors.                                                                                |

P7 confirms Decisions 4 and 6. P9 gave an ADR 0013 revision note (2026-12-01): the model slice resolves foreign-key targets in the table's schema and reports cross-schema targets. The grammar is unchanged.

**Native items.** Item 3 runs the 8 valid, 11 invalid and 19 out-of-scope fixtures. Item 4 compares `tests/native/catalog.ts` snapshots (`duckdb_schemas`, `duckdb_tables` with `sql`, `duckdb_columns`, `duckdb_constraints`, `duckdb_indexes`, `duckdb_views`; current database, internal objects excluded) of each valid fixture and its formatting on two fresh instances. Item 6 compares `data_type` with `formatDataType(toDataType(type))` for every column of the valid fixtures (73 columns, nested types included). All pass.

**Tests.** `tests/create-schema.test.ts` (6), `tests/create-table.test.ts` (10), `tests/conformance.test.ts` (56: 26 rules with accepted and rejected inputs, fixtures, fixed points, independence) and `tests/types.typecheck.ts`; native items 3, 4 and 6 and probes P7 and P9. The package has 188 tests, all passing.

**Type cost.**

| Measurement                         | Instantiations |  Types | Check time |
| ----------------------------------- | -------------: | -----: | ---------: |
| `libs/duckdb` (src and tests)       |         37,004 | 22,021 |     0.53 s |
| `src/index.ts` alone (with imports) |         19,814 | 10,562 |          – |

The slice adds 18,107 instantiations over DIA-14-6 (18,897); `src` alone accounts for 19,814 of the 37,004. The single-file measurement uses a temporary tsconfig that extends `tsconfig.node.json` with only `src/index.ts` in `files`.

### DIA-14-8: the model

**Files.** `src/database.ts` (`toDatabaseSchema`, `fromDatabaseSchema`) and `src/model/` (`names.ts`, `identity.ts`, `namespaces.ts`, `tables.ts`, `constraints.ts`, with `data-type.ts` now exported); `tests/conformance/corpus.ts` behind the unpublished `./conformance` export. `.` gains `toDatabaseSchema`, `fromDatabaseSchema` and the `DuckdbDataType` types, still with no `dialect`. Core is unchanged.

**Decisions within the ADR.**

- Constraint column lists and foreign-key targets hold folded keys. `fromDatabaseSchema` writes them back with the declared spellings it finds in the model, so a fixture's catalog text does not change.
- A foreign key always carries `referencedColumns` (the target's primary key when none are written) and the table's `schema`, so `REFERENCES p` and `REFERENCES p (id)` give equal models.
- `fromDatabaseSchema` writes every key and check at table level, and no `NOT NULL` on primary-key columns (the key implies it). `duckdb_tables().sql` keeps the placement of single-column keys (P7), so native item 5 compares snapshots without that column.
- Expression name parts (`ColumnReference` paths, `FunctionCall` names) are folded, as Decision 6 says, so they are written in lower case. The valid fixtures already use lower case, so their `column_default` and `CHECK` texts are unchanged.
- Extra diagnostics the ADR does not list: `MultiplePrimaryKeys`, `UnknownColumn` (a key column the table does not declare) and `ForeignKeyArity`.

**P14** (name spaces per schema):

| Check                                                     | Observation                                               |
| --------------------------------------------------------- | --------------------------------------------------------- |
| A view named like a table, or a table named like a view   | `Catalog Error: Table/View with name "…" already exists!` |
| An index named like a table or a view of its schema       | Accepted.                                                 |
| A second index `i` (or `I`) on another table, one schema  | `Catalog Error: Index with name "…" already exists!`      |
| The same table, view or index name in another schema      | Accepted.                                                 |
| Names differing only by case: table, view, schema, column | `… already exists!` for each.                             |

Tables and views share one name space per schema, and indexes have another, as Decision 6 assumes. No revision note.

**Native items.** Item 5 executes each of the 8 valid fixtures and the statements of its JSON-restored model on fresh instances, and their snapshots are equal without `duckdb_tables().sql`. All native checks pass.

**Tests.** `tests/database.test.ts` (13), `modelConformance("DuckDB", …)` over the 8 valid fixtures with a test-local record whose lowering fails with "DuckDB lowering is not implemented" (17 tests, plus one for the record), `tests/package.test.ts` (the `./conformance` export and the root exports), native item 5 and P14. The package has 222 tests, all passing.

**Type cost.**

| Measurement                   | Instantiations |  Types | Check time |
| ----------------------------- | -------------: | -----: | ---------: |
| `libs/duckdb` (src and tests) |         40,350 | 24,391 |     0.59 s |

The slice adds 3,346 instantiations over DIA-14-7 (37,004).

### DIA-14-9: indexes

**Files.** `src/codecs/create-index.ts` (`createIndexRule`, `indexMessages`), the `INDEX` member of `src/codecs/schema.ts` (with `UNIQUE` as a dispatch modifier), `src/model/indexes.ts`, `src/database.ts`, `src/grammar.ts` and `src/index.ts`. The grammar gains `createIndex`; `.` exports `createIndex` and the `CreateIndex`, `IndexTerm`, `ColumnIndexTerm` and `ExpressionIndexTerm` types.

**Decisions within the ADR.**

- A term is `{ column }` or `{ expression }`. In the model, `(a)` is the column term `{ column: "a" }`, because `duckdb_indexes().expressions` stores it as `a`.
- A term followed by anything but `,` or `)` is a committed error. `ASC`/`DESC`/`NULLS` and `COLLATE` have their own messages, and any other token gets the message "write (expression)". This covers `lower(b)`, `a + 1` and `s.x`, which DuckDB accepts unparenthesized.
- Model diagnostics: `UnknownTable`, `UnknownColumn` (column terms only), `SequenceNotSupported` and `DuplicateIndex` (per schema). Nested-type keys and constant terms are left to the server.
- `rejected/invalid/` fixtures that only the server refuses start with `-- server-refused:`. Conformance requires them to parse and map to the model, and the other rejected fixtures still have to fail parsing.
- Model expressions fold column names, and `expressions` keeps the written spelling. The valid fixtures therefore name columns in lower case inside expressions, as DIA-14-8 already does for `CHECK`.

**P10** (keys on nested types and expressions):

| Check                                                                                                                     | Observation                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `PRIMARY KEY` or `UNIQUE` on STRUCT, LIST, ARRAY, MAP, UNION                                                              | `Invalid type Error: Invalid Type [T]: Invalid type for index key.`                                                                             |
| `CREATE INDEX` on those columns, bare or parenthesized                                                                    | The same error.                                                                                                                                 |
| ENUM column as a key or index term                                                                                        | Accepted.                                                                                                                                       |
| `(s.x)`, `(len(l))`, `(l[1])`, `(m['k'])`, `((id + 1), v)` UNIQUE                                                         | Accepted.                                                                                                                                       |
| Unparenthesized `lower(v)`, `id + 1`, `s.y`; `ASC`, `DESC`, `NULLS FIRST`, `USING`, `WITH`, `OR REPLACE`, `IF NOT EXISTS` | Accepted (fixtures in `rejected/out-of-scope/`).                                                                                                |
| `((1))`; `((random()))`                                                                                                   | `CREATE INDEX does not refer to any columns…`; `Index keys cannot contain expressions with side effects.`                                       |
| `WHERE`; `COLLATE`; no name; a qualified index name                                                                       | `Creating partial indexes is not supported currently`; `Index with collation not supported yet!`; `Please provide an index name`; syntax error. |
| Table `UNIQUE ((a + 1))`                                                                                                  | Syntax error: expression keys exist only on indexes.                                                                                            |
| `expressions` of `(v)`, `(V)`, `(id + 1)`                                                                                 | `v`, `V`, `'((id + 1))'`: spelling kept, expressions re-parenthesized.                                                                          |

P10 confirms Decision 4, with no revision note. Nested-type key fixtures and the constant-term fixture go to `rejected/invalid/` as server-refused fixtures. `WHERE` and the qualified index name go there as parser-refused fixtures.

**Native items.** Item 3 runs 9 valid, 17 invalid and 24 out-of-scope fixtures. Items 4, 5 and 6 run over the new `valid/indexes.sql`, with 10 indexes, 7 of them with expression terms and 3 over nested columns, two unique, and names repeated across schemas and tables. All pass.

**Tests.** `tests/create-index.test.ts` (4), index tests in `tests/database.test.ts` (3, plus 8 refusal cases), and `createIndex` and `statements.INDEX.codec` in the conformance corpus. P10 is a native test. The package has 236 tests, all passing.

**Type cost.**

| Measurement                   | Instantiations |  Types | Check time |
| ----------------------------- | -------------: | -----: | ---------: |
| `libs/duckdb` (src and tests) |         41,391 | 25,339 |     0.57 s |

The slice adds 1,041 instantiations over DIA-14-8 (40,350).

### DIA-14-10: views

**Files.** `src/codecs/query/` (`types.ts` with the AST and `queryMessages`, `from.ts`, `result-columns.ts`, `select-core.ts`, `compound.ts`, `query.ts`), `src/codecs/create-view.ts` (`createViewRule`, `viewMessages`), the `VIEW` member of `src/codecs/schema.ts` (with `SECURE` as a dispatch modifier), `src/model/views.ts`, `src/database.ts`, `src/grammar.ts` and `src/index.ts`. The grammar gains `query` (factory `duckdbGrammarRules.query`) and `createView`; `.` exports both codecs and the query AST types.

**Decisions within the ADR.**

- The query takes the expression as a parameter, and the expression's subquery members stay the rejecting record, so no query knot is tied.
- `FROM` is required in every core, as Decision 4 excludes `SELECT` without `FROM`. A comma-separated `FROM` list, parenthesized joins, column aliases after a table alias, `DISTINCT ON`, `OFFSET` without `LIMIT`, and a `LIMIT` that is not an integer constant are also refused by name. DuckDB accepts all of them, and Decision 4 does not list them in scope.
- A view column list may be shorter than the query's columns, as in DuckDB. A longer one is a committed error when the leftmost core has no star.
- **The view's `query` in the model.** Following Decision 6, names that DuckDB resolves case-insensitively fold. Three kinds of spelling name the view's columns, so they are kept: result-column aliases, the column list, and the references inside an unaliased result column other than a reference. Native item 5 therefore compares view columns (names and types) but not `duckdb_views().sql`.
- `toDatabaseSchema` checks that each FROM table is declared earlier. An unqualified table is looked up in the view's schema, then in `main`. It does not check columns. `fromDatabaseSchema` qualifies every view and writes views in dependency order.

**P12** (`duckdb_views().sql`):

| Check                                                       | Observation                                                                                                                                              |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One query in two spellings (`a+1` vs `a + 1`, keyword case) | Equal `sql`: DuckDB renders the parsed query, not the source text.                                                                                       |
| Rendering                                                   | Operators, set operands and joins parenthesized; `count(*)` → `count_star()`, `[…]` → `list_value(…)`, `JOIN` → `INNER JOIN`, function names lower case. |
| Names                                                       | Spelling kept (`T`, `A`, `B AS "B x"`); `main.` dropped from the view name, other schemas kept.                                                          |
| Unaliased columns                                           | A reference takes the catalog column name; an expression is named after its rendering (`(a + 1)`, `upper(b)`).                                           |
| `s.v AS SELECT … FROM only_s`; `v AS SELECT … FROM only_s`  | Accepted (view's schema first); `Table with name only_s does not exist!` (then `main` only).                                                             |
| `a UNION b INTERSECT c`                                     | Rendered `(a) UNION ((b) INTERSECT (c))`: INTERSECT binds tighter.                                                                                       |
| Each valid fixture and its formatting                       | Equal `duckdb_views()` rows (8 views in `valid/views.sql`).                                                                                              |

P12 confirms Decision 7, with no revision note. Other engine results that placed fixtures: DuckDB accepts every out-of-scope form of Decision 4, and also `OR REPLACE`, `TEMP`, `SECURE` and `IF NOT EXISTS` views, `TABLE t`, `LIMIT 1.5` and `LIMIT 10%`. It refuses a column list longer than the query's columns, `JOIN` without a condition, `CROSS JOIN … ON`, `LIMIT 1, 2` and `schema.table.*`; those fixtures are in `rejected/invalid/`.

**Native items.** Item 3 runs 10 valid, 22 invalid and 57 out-of-scope fixtures. Items 4, 5 and 6 run over the new `valid/views.sql`: 8 views across `main` and `sales`, covering every join kind, `USING`, the three set operators, `ORDER BY … NULLS`, `LIMIT … OFFSET`, a column list, mixed-case aliases, unaliased expressions, nested constructors and views reading views. Item 6 skips view columns, which have no declared type. All pass.

**Tests.** `tests/query.test.ts` (7), `tests/create-view.test.ts` (6), and `query`, `createView` and `statements.VIEW.codec` in the conformance corpus. P12 is a native test. The package has 258 tests, all passing.

**Type cost.**

| Measurement                   | Instantiations |  Types | Check time |
| ----------------------------- | -------------: | -----: | ---------: |
| `libs/duckdb` (src and tests) |         46,025 | 28,766 |     0.61 s |

The slice adds 4,634 instantiations over DIA-14-9 (41,391).

### DIA-14-11: closure of the schema subset

No code changed in this slice; it runs the closing checks.

**Greps** (run from the repository root):

| Check                                                              | Result                                                                                                      |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `rg -i duckdb libs/core/src`                                       | Empty: core names no dialect.                                                                               |
| `libs/duckdb` imports of `@uncutsql/postgresql`, `mysql`, `sqlite` | None. The only match is the name list in `tests/package.test.ts`, which asserts that no such import exists. |
| `rg "@duckdb/" libs/duckdb/src`                                    | Empty: `src` imports no DuckDB driver.                                                                      |

**Native suite.** `tests/native.test.ts` alone: 28 tests, all passing, 2.9 s (`duration_ms` 2914.6, with `UNCUTSQL_DUCKDB` unset). The whole package (`pnpm -C libs/duckdb check:test`): 258 tests, all passing. `pnpm -C libs/duckdb check:types` passes.

**Type cost.**

| Measurement                   | Instantiations |  Types | Check time |
| ----------------------------- | -------------: | -----: | ---------: |
| `libs/duckdb` (src and tests) |         46,025 | 28,766 |     0.62 s |

The slice adds no instantiations over DIA-14-10 (46,025).

## DIA-14: DuckDB migrations and driver

### DIA-14-14: migration and driver probes

Probes P17–P32 of [ADR 0014](adr/0014-duckdb-migrations-and-driver.md) (Decision 10, slice 1) in `libs/duckdb/tests/native/probes.ts`, run from `tests/native.test.ts` on `@duckdb/node-api` `2.0.1-r.1`. Four probes corrected facts of the ADR (P22, P29, P30 and P31), and the ADR gained a revision note. No code changed.

| Probe | Result                                                                                                      |
| ----- | ----------------------------------------------------------------------------------------------------------- |
| P17   | Confirmed: one `ALTER` action per statement, and the forms of fact 1                                        |
| P18   | Confirmed: `ADD COLUMN` constraints, `NOT NULL` on empty and nonempty tables                                |
| P19   | Confirmed: key, `CHECK` and foreign-key `ALTER`s, and `DROP CONSTRAINT`                                     |
| P20   | Confirmed: an explicit index blocks alterations of its table                                                |
| P21   | Confirmed: a referencing foreign key blocks alterations and `DROP TABLE`                                    |
| P22   | Corrected: a `CHECK` that reads only the dropped column does not block `DROP COLUMN` (fact 1)               |
| P23   | Confirmed: views block nothing and go stale                                                                 |
| P24   | Confirmed: foreign-key bookkeeping after renames, and a parent rebuilt with its children on a file          |
| P25   | Confirmed: nested-type actions and casts                                                                    |
| P26   | Confirmed: casts are checked against the data                                                               |
| P27   | Confirmed: rollback, the aborted transaction, the silent `COMMIT`, and a process that exits mid-transaction |
| P28   | Confirmed: the `error()` guard and the same-instance insert                                                 |
| P29   | Corrected: the `.wal` file appears at the first write (fact 9)                                              |
| P30   | Corrected: `preserve_identifier_case = false` reads back as `lowercase` (fact 10)                           |
| P31   | Corrected: foreign-key names and `constraint_index` values (fact 11)                                        |
| P32   | Measured: 6.9 ms on the first catalog read and 3.4 ms warm, for 30 tables, indexes and views; bound 1000 ms |

**Native suite.** `tests/native.test.ts`: 44 tests, all passing, 4.5 s (`duration_ms` 4538.999). With `UNCUTSQL_DUCKDB=off`: 5 pass and 39 are skipped with their reason. `tsc --noEmit`, `oxlint` and `oxfmt --check` pass on the changed files.

**Type cost.** `libs/duckdb` (src and tests): 46,763 instantiations, 30,526 types, 0.69 s check time (`tsc --noEmit --extendedDiagnostics`). The probes add 738 instantiations over DIA-14-11 (46,025).

### DIA-14-15: migration plan, encoder, canonical form and whole-object lowering

Slice 2 of [ADR 0014](adr/0014-duckdb-migrations-and-driver.md) (Decision 10) adds `libs/duckdb/src/migration/` (`plan.ts`, `lower.ts`, `encode.ts` and `canonical.ts`). `@uncutsql/duckdb` exports `lowerMigration`, `encodeMigration`, `canonicalDatabaseSchema`, `liveDataType`, `MigrationPlanError` and the plan types, and still no `dialect` record. `src` imports no `@duckdb/` package, and `libs/core`, `libs/codec` and the other dialects are unchanged.

- **Lowered.** Schemas, tables with their constraints inline and their indexes, dropped tables one per statement with children first, and views with the affected-view closure. `AlterTable`, `RenameTable` and drop guards give the temporary `UnsupportedAlteration`.
- **Diagnostics.** Each of the 11 codes has an `unsupported/<case>` fixture. Models that no DuckDB document can express (foreign-key and view cycles, references to missing relations, options, triggers) are written as `after.json`, a document's model with a merged patch.
- **Ordering.** Phases 2, 3, 6, 9, 11, 12 and 13 have ordering assertions. Phases 1, 4, 5, 7, 8 and 10 emit nothing until slices 3 and 4. Lowering refuses the procedures that need them, and the encoder test covers their statements.
- **Findings.**
  - `DROP TABLE` drops the table's explicit indexes. Lowering writes no `DROP INDEX` for them, and the native drop case confirms this.
  - `duckdb_constraints().constraint_column_names` lists a `CHECK` column once per read, so the canonical `Check` keeps a sorted set.
  - `duckdb_indexes().expressions` is text that quotes expression terms and quoted names with `\` escapes.
  - `CREATE TABLE` keeps the codec's multi-line layout in the script, so "one statement per line" means each statement starts on its own line and ends with `;` at a line end. The `libs/duckdb/DEVELOPMENT.md` "Migration script format" section records this.
- **Native.** Each of the 10 valid fixtures migrates empty → fixture → empty, statement by statement in one transaction. The catalog snapshot and the live canonical model equal those of a fresh build, then of an empty database. Three pair cases (`create-objects`, `drop-objects`, `replace-view`) match their golden `expected.sql`, reach the fresh after state from seeded data and pass `check.sql`. The test reads the live canonical model itself, and the driver's `inspect.ts` replaces that reader in slice 6.

**Checks.** `pnpm -C libs/duckdb check:test`: 325 tests, all passing. `tests/native.test.ts` alone: 61 tests, all passing, 5.6 s. `tsc --noEmit`, `oxlint` and `oxfmt` pass on the changed files.

**Type cost.** `libs/duckdb` (src and tests): 50,879 instantiations, 34,017 types, 0.86 s check time (`tsc --noEmit --extendedDiagnostics`). The slice adds 4,116 instantiations over DIA-14-14 (46,763).

### DIA-14-16: in-place alterations for scalar columns, keys, indexes and table renames

Slice 3, part 1, of [ADR 0014](adr/0014-duckdb-migrations-and-driver.md). `libs/duckdb/src/migration/alter.ts` decides each `AlterTable` and `RenameTable` by Decision 1's in-place table and plans phases 4, 7, 8 and 11. Nothing outside `libs/duckdb` changed, and there is still no `dialect` record.

- **In place.** `AddColumn` (then `AddUnique`), `DropColumn`, `RenameColumn`, `SetDataType` for scalar types, `SetDefault`/`DropDefault`, `SetNotNull`/`DropNotNull`, `AddPrimaryKey` and `AddUnique` from the physical set, index additions, removals and changes, and `RenameTable` of a table without a foreign key. Warnings: `ColumnDataLoss`, `TypeConversion` and `RowsMayFail`.
- **Still `UnsupportedAlteration`.** Every change that needs a rebuild (generation, column order, an unmatched non-key entry, a renamed foreign-key column, a renamed table that holds a foreign key, a heavy change or rename of a table that a surviving foreign key references) and nested or `ENUM` type changes, which are part 2. One diagnostic per table lists its reasons.
- **Findings** (DuckDB 2.0.1, probed during this task; ADR 0014 fact 2 needs a revision note):
  - An index dropped earlier in the same transaction still blocks `ADD PRIMARY KEY` and `ADD UNIQUE` with the dependency error, but not `RENAME COLUMN`, `DROP COLUMN`, `SET`/`DROP NOT NULL`, `SET DATA TYPE` or `RENAME TO`. A table with indexes therefore takes new keys only by a rebuild, and lowering refuses it until slice 4. Outside a transaction, `DROP INDEX` then `ADD UNIQUE` succeeds.
  - An index also blocks `ADD COLUMN … NOT NULL`, with or without a default, on an empty or nonempty table, so that form is heavy. P20 probed `ADD COLUMN` only without `NOT NULL`.
  - Core's `ColumnOrderChanged` leaves renamed columns out, so a moved and renamed column is missed. Lowering compares the order itself after renames.
- **Tests.** `tests/migration.test.ts` has an in-place case and a refused case for each row, the phase 8 action order with warnings, the light and heavy index cases, the rebuild closure of a referenced table, and a rename across phases 3, 4, 7, 8 and 11. The `unsupported-alteration` fixture now combines a column order change with the rename of a table that holds a foreign key. Nine native pair cases (`add-column`, `add-keys`, `defaults`, `drop-column`, `indexes`, `not-null`, `rename-column`, `rename-table`, `set-data-type`) have golden scripts, seeds and checks, and most pair a table that has an index with one that has none. The native harness also runs the down of a case when core reverses the up and lowering accepts the down. That covers `defaults`, `indexes`, `not-null`, `rename-column` and `replace-view`, and each down reaches the fresh before state.

**Checks.** `pnpm -C libs/duckdb check:test`: 360 tests, all passing. `tests/native.test.ts` alone: 84 tests, all passing, 6.0 s. `tsc --noEmit`, `oxlint` and `oxfmt` pass on the changed files.

**Type cost.** `libs/duckdb` (src and tests): 52,016 instantiations, 35,021 types, 0.90 s check time (`tsc --noEmit --extendedDiagnostics`). The slice adds 1,137 instantiations over DIA-14-15 (50,879).

### DIA-14-17: nested type changes and UnsupportedTypeChange

Slice 3, part 2, of [ADR 0014](adr/0014-duckdb-migrations-and-driver.md), which closes slice 3. Nothing outside `libs/duckdb` changed.

- **In place.** Every nested type change of fact 5 is one `SetDataType`, never a struct field action, under the scalar conditions (not in a key, foreign key or `CHECK`, not generated or read by a generation): struct field additions, removals, reorders and case-only renames, at any depth; list element and map value types; `ARRAY` → list; list → `ARRAY` and array length changes; `ENUM` value and `UNION` member additions and removals.
- **Warnings.** `ColumnDataLoss` per removed struct field ("values of field b of items.element are dropped"); one `RowsMayFail` for a removed `ENUM` value, a removed or renamed `UNION` member, or a new array length; `TypeConversion` when anything else changes or no other warning applies.
- **`UnsupportedTypeChange`.** A struct change that keeps no field, compared by folded key, at any depth (top level, list element, struct field), refuses the column with the remedy "add a new column, then remove the old one". It takes precedence over the key and `CHECK` conditions, since a rebuild's `INSERT … SELECT` applies the same failing cast. `alterTable` now returns every diagnostic of a table, so one table can give `UnsupportedTypeChange` and `UnsupportedAlteration` together.
- **Tests.** `tests/migration.test.ts` checks the statement and warnings of 15 nested changes and `UnsupportedTypeChange` at three depths; `unsupported/unsupported-type-change` is the code's fixture. Native pair cases `nested-struct`, `nested-collections` and `nested-enum-union` check the values with `check.sql`. Their `fails-*.sql` files (an `ENUM` row that holds the removed value, a row in a table that loses a `UNION` member, a list of the wrong length for `INTEGER[2]`) make the up script fail; after `ROLLBACK` the catalog snapshot is unchanged. Core reverses no type change, so these cases have no down.

**Checks.** `pnpm -C libs/duckdb check:test`: 372 tests, all passing. `tsc --noEmit`, `oxlint` and `oxfmt` pass on the changed files.

**Type cost.** `libs/duckdb` (src and tests): 52,416 instantiations, 35,351 types, 0.75 s check time (`tsc --noEmit --extendedDiagnostics`). The slice adds 400 instantiations over DIA-14-16 (52,016).

### DIA-14-18: table rebuilds and the referencing closure

Slice 4, part 1, of [ADR 0014](adr/0014-duckdb-migrations-and-driver.md). Nothing outside `libs/duckdb` changed.

- **Rebuilds.** A table with any change outside the in-place table of Decision 1 is rebuilt: copied out to `temp."__uncutsql_copy_<n>"` (phase 5), dropped with the dropped tables, children first (phase 6), created under its after name with every key, `CHECK` and foreign key inline, parents first (phase 9), refilled with `INSERT INTO s.t (cols) SELECT c | CAST(c AS type) FROM temp."__uncutsql_copy_<n>"` and its copy dropped (phase 10), its indexes dropped in phase 4 and created in phase 11. The copy holds the surviving before columns without those generated in the after model, so a column generated before and stored after keeps its values (the ADR omits every generated column). A renamed table that holds a foreign key is rebuilt under its new name, never renamed.
- **Closure.** Every surviving table whose foreign key references a rebuilt table or one with a heavy change is rebuilt, transitively, a self-reference included. A referenced table with only a heavy change or a rename stays in place, between its children's drop (phase 6) and their creation (phase 9).
- **Warnings.** `TableRebuilt` names each rebuilt table and its reasons ("it references main.c, which is rebuilt"), followed by its `ColumnDataLoss`, `TypeConversion` and `RowsMayFail` warnings (new `NOT NULL` without a default, `SET NOT NULL`, new keys, `CHECK`s and foreign keys).
- **Engine finding: self-references.** DuckDB 2.0.1 checks a foreign key only against rows written by earlier statements: `INSERT INTO c VALUES (1, NULL), (2, 1)` and `INSERT … SELECT` both fail with "key id: 1 does not exist", and so does an `UPDATE` that sets the link. A rebuilt self-referencing table whose rows reference each other therefore fails the migration, atomically. Lowering warns with `RowsMayFail`; the native `rebuild-closure` case `fails-self-reference.sql` proves the rollback. Refilling level by level would need data-dependent statements outside the allowlist forms of Decision 3; ADR 0014 should record the limit.
- **Diagnostics.** `UnsupportedAlteration` is gone. Drop guards give the temporary `UnsupportedDropGuard` (fixture `unsupported/unsupported-drop-guard`) until part 2 lowers them.
- **Tests.** `tests/migration.test.ts` checks the closure over a child, a grandchild and a self-reference with the full phase order, renamed foreign-key holders and renamed parents, the copy columns and casts, and every former `UnsupportedAlteration` reason as a `TableRebuilt` reason. Native pair cases `rebuild-generation`, `rebuild-column-order`, `rebuild-dropped-constraints`, `rebuild-added-constraints` (with `fails-check.sql` and `fails-foreign-key.sql`), `rebuild-retyped-key`, `rebuild-closure` and `rebuild-renames` check rows and foreign-key links in `check.sql`, then drop every parent after its children (fact 4). Downs now run for rebuilds and restore the before state.

**Checks.** `pnpm -C libs/duckdb check`: 397 tests, all passing. `oxlint` and `oxfmt` pass on `libs/duckdb`.

**Type cost.** `libs/duckdb` (src and tests): 53,545 instantiations, 35,917 types, 0.76 s check time (`tsc --noEmit --extendedDiagnostics`). The slice adds 1,129 instantiations over DIA-14-17 (52,416).

### DIA-14-19: drop guards and the dialect record

Slice 4, part 2, of [ADR 0014](adr/0014-duckdb-migrations-and-driver.md), closing slice 4. Nothing outside `libs/duckdb` changed.

- **Guards.** Each `DropGuard` is a phase 1 `SELECT error('drop_if_empty: <label> contains data') FROM s.t [WHERE c IS NOT NULL] LIMIT 1`, labelled with the before table and column in declared spellings (`App.Account.Note`). A column guard naming a renamed table's after identity resolves to the before table. `UnsupportedDropGuard` and its fixture are gone.
- **Record.** `src/dialect.ts` exports `dialect` with exactly the Decision 6 members and no `resolveSemanticSchema`; `emptyDatabaseSchema` holds only `main` with `duckdb:predefined`. `conformance.test.ts` runs `modelConformance` on it, and `package.test.ts` asserts its members.
- **Native.** A table guard and a column guard abort the transaction with `Invalid Input Error: drop_if_empty: …` on data, leaving the catalog unchanged after `ROLLBACK`, and pass on an empty table or an all-`NULL` column. Downs now carry guards for added columns and created tables; the `add-column` and `rename-table` downs fail on their seeded rows as intended, so guarded downs run without `seed.sql`.

**Checks.** `node --test tests/*.test.ts` in `libs/duckdb`: 405 tests, all passing. `oxlint` and `oxfmt` pass on the changed files.

**Type cost.** `libs/duckdb` (src and tests): 53,679 instantiations, 36,085 types, 0.89 s check time (`tsc --noEmit --extendedDiagnostics`). The slice adds 134 instantiations over DIA-14-18 (53,545).

### DIA-14-20: driver scaffold, target, locking and the script protocol

Slice 5 of [ADR 0014](adr/0014-duckdb-migrations-and-driver.md). `libs/duckdb-driver` exists, with `@duckdb/node-api` `2.0.1-r.1` as a runtime dependency and the `duckdb-driver: [conformance, core, duckdb]` boundary edge. Its entry point exports `parseTarget`, `splitScript`, `checkScript` and `DuckdbExecutionError`; the executor comes with later slices.

- **Target.** `parseTarget` refuses `:memory:`, empty targets and `scheme:` prefixes other than a drive letter, and returns the real path (of the directory for a missing file).
- **Opening.** `DuckDBInstance.create` with the four instance options, read back from `duckdb_settings()` with the `enable_legacy_parser` and `version()` checks. Only a lock conflict is retried (every 50 ms, up to 5 s). A per-path promise queue serializes operations in one process.
- **Script.** The scanner and checks of Decision 3, with errors naming the statement number and an 80-character excerpt.
- **Harness.** `libs/duckdb/tests/native/engine.ts` gains `target(directory)` and `withTarget(body)`.
- **Native.** The settings read back as set and `version()` is `v2.0.1`. A child process's lock fails a 200 ms retry with the ADR message and the engine's PID message, and the default retry succeeds once the child releases the file. A read-only open is refused while another process writes. Two serialized operations on one path run in order, and the second sees the first's table.

**Checks.** `pnpm --filter @uncutsql/duckdb-driver check`: 28 tests passing; 5 skipped under `UNCUTSQL_DUCKDB=off`. The boundary script, `oxlint` and `oxfmt` pass on the changed files, and `tsdown` builds the package.

**Type cost.** `libs/duckdb-driver`: 11,641 instantiations, 7,428 types, 0.22 s check time. `libs/duckdb`: 53,698 instantiations (+19, the harness helpers).

### DIA-14-21: live introspection and catalog fingerprint

Slice 6 of [ADR 0014](adr/0014-duckdb-migrations-and-driver.md), Decision 7. Both modules are internal to the driver. The executor slice uses them for verification.

- **`src/inspect.ts`.** `inspectDatabase(connection)` reads `duckdb_schemas/tables/columns/constraints/indexes/views()` on `current_database()` into the shape of `canonicalDatabaseSchema`, with `liveDataType` for column types. `NOT NULL` comes from `is_nullable`. A generated column, which also reports its expression as `column_default`, is `Generated` only. Index terms come from DuckDB's rendering of the `expressions` list: a parenthesized item is `{ expression: null }`, and any other item is a column.
- **Refusals.** "Unsupported live schema object <kind> <schema.name>" for a `sequence`, `type`, `macro` or `table macro` (`duckdb_functions()` without `internal`). A column whose type `liveDataType` refuses fails as `column <schema.table.column> (data type <text>)`, for example JSON or GEOMETRY. A user `ENUM` type is refused as a `type`. Columns of that type report the inline `ENUM(…)` text.
- **`src/catalog.ts`.** `catalogFingerprint(connection)` runs the query set of `libs/duckdb/tests/native/catalog.ts` with the Decision 7 changes: columns add `is_generated` and `generation_expression`, constraints drop `constraint_index`, indexes add `sql`, and tables drop `sql`. Rows are sorted by their JSON text.
- **Exclusions.** Both read only `database_name = current_database()`, which excludes `temp` and `system`. They also skip `main.__uncutsql_migrations` with its constraints and indexes.
- **Native tests** (`tests/inspect.test.ts`, 19). The live canonical model equals `canonicalDatabaseSchema(toDatabaseSchema(fixture))` for each of the 10 valid fixtures. A database holding only the history table, with a key, a check and an index, plus temp objects (a `JSON` table, a view, a sequence and a macro), has the empty model and fingerprint. Six refusals are checked. The fingerprint is equal after a reopen and for the same schema declared in another order (column vs table constraints, object order), and it changes with a default.

**Inspection time** (`node tests/measure.ts inspect 50`, median of 50 on one connection, Apple Silicon, 10 cores). The largest fixture, `views.sql` (2,225 bytes, 3 tables, 2 schemas, views), inspects in 14.8 ms, and its fingerprint reads in 2.4 ms. Every fixture inspects in 14–16 ms. About 10 ms of that is the `duckdb_functions()` scan of the macro refusal, which materializes every built-in function.

**Rebuild larger than `memory_limit`** (`node tests/measure.ts spill <rows> <memory_limit> [threads]`). The script opens a file with the driver's instance options (`enable_external_access = false`) plus `memory_limit`. It fills `t (id BIGINT PRIMARY KEY, label VARCHAR, payload VARCHAR)` with rows of about 220 bytes. In one transaction, it then creates `"__uncutsql_copy_1"` with an added column, inserts `t` sorted by `payload`, drops `t` and renames the copy. A second connection samples `duckdb_temporary_files()`.

| Rows      | `memory_limit` | Threads | File before | Peak temp | Rebuild | Outcome |
| --------- | -------------- | ------: | ----------: | --------: | ------: | ------- |
| 1,000,000 | 64MB (61 MiB)  |       4 |     45.6 MB |  155.2 MB |   1.5 s | ok      |
| 1,000,000 | 64MB (61 MiB)  |       1 |     45.6 MB |  144.6 MB |   1.5 s | ok      |

With `enable_external_access = false`, temporary data still spills to `<file>.tmp`, so the setting stays as ADR 0014 Decision 7 states and the ADR does not change. Two limits are unrelated to that setting:

- With the default thread count (10 here), the same rebuild fails with "Out of Memory Error: failed to pin block", and the engine suggests fewer threads.
- A second `UNIQUE` index on `label` fails the initial load at commit ("could not allocate block") with external access enabled or not, because ART indexes must fit in memory.

The full configuration is `node tests/measure.ts spill 10000000 256MB 4`; it needs about 1.5 GB of temporary disk.

**Checks.** `pnpm --filter @uncutsql/duckdb-driver check`: 47 tests passing. `oxlint` and `oxfmt` pass on the changed files.

**Type cost.** `libs/duckdb-driver`: 51,538 instantiations, 27,657 types, 0.66 s check time (+39,897). The driver now imports `@uncutsql/duckdb` (`liveDataType` in `src/`, `canonicalDatabaseSchema` and `dialect` in the tests), so it type-checks the dialect's grammar types. The MySQL driver costs about the same (59,631). `libs/duckdb`: 53,698 instantiations (unchanged).

### DIA-14-22: history, apply, checkpoint and rollback

Slice 7 of [ADR 0014](adr/0014-duckdb-migrations-and-driver.md), Decision 7 ("History table" and "Execution loop and executor operations").

- **`src/history.ts`.** The exact DDL of `main."__uncutsql_migrations"`, created in the first migration's transaction. `readHistory` refuses a view under the reserved name, then validates the columns from `duckdb_columns()` (names, types, `NOT NULL`, no default, not generated) and the primary key on `id` from `duckdb_constraints()`. It reads one row for apply and two for rollback, and checks IDs, checksums, `dialect = 'duckdb'` and `format_version = 1`. Rows store `version()` and `now()`.
- **`src/execute.ts`** (internal) holds the loop. It is the PostgreSQL loop with `serialize(path)` and the file open in place of the advisory lock. After each `COMMIT` it reads the tip back. On failure it sends only `ROLLBACK`, and closing the instance releases the file. A script with no statements (an empty plan) executes nothing. After a script, a leftover table in `temp` fails the migration. The fingerprint error names a recorded `engine_version` that differs from `v2.0.1`.
- **`checkpoint`** waits for the path's turn and opens the file read-only. A missing file returns `{ id: 0, sha256: null }` without opening anything.
- **`src/index.ts`** exports `executor` (`apply`, `checkpoint`, `rollback`, `dialect: "duckdb"`), `applyMigrations` and `rollbackMigration`. It does not export `adopt`, `compact` or `extract`.
- **Native tests** (`tests/native.test.ts`). The ADR 0014 Decision 8 driver list. `migrationConformance("DuckDB", …)` passes on all 10 valid fixtures, rollback included. Tests that need them pass `RunOptions` to `runMigrations`: `trace` records the sent statements and proves that only `ROLLBACK` follows a failed statement, and `open.retryFor: 200` shortens the lock test. The default 5-second retry is covered by DIA-14-20's connection test.

**Checks.** `pnpm --filter @uncutsql/duckdb-driver check`: 72 tests passing. `oxlint` and `oxfmt` pass on the changed files.

**Type cost.** `libs/duckdb-driver`: 55,242 instantiations, 29,338 types, 0.68 s check time (+3,704). `libs/duckdb`: 53,698 instantiations (unchanged).

### DIA-14-23: CLI connection, demo end-to-end and coexistence

Slice 8 of [ADR 0014](adr/0014-duckdb-migrations-and-driver.md) (Decisions 8 and 9).

- **CLI.** `libs/cli/src/official-plugins.json` lists `@uncutsql/duckdb` with `@uncutsql/duckdb-driver`, so `init` offers it as choice 5. The CLI has no new code path. `libs/cli/tests/plugins.test.ts` covers the choice and checks that `libs/cli/package.json` has no `@uncutsql/duckdb`, `@uncutsql/duckdb-driver` or `@duckdb/node-api` dependency. `apps/demo/tests/duckdb.test.ts` checks it again through the resolved package.
- **Demo.** `@uncutsql/duckdb` and `@uncutsql/duckdb-driver` are dev dependencies. `apps/demo/tests/duckdb.test.ts` runs the `postgresql.test.ts` sequence on a file target (`app.duckdb` in a temporary project): `generate`, `apply`, a seeded table rebuilt by an added `CHECK` (the generated script carries the rebuild warning and the row survives), `apply`, drift then a failing `apply`, `down`, `up`, and the "does not support" messages of `adopt`, `compact` and `extract`. The test opens and closes its own instance per query, through `bindings` of `@uncutsql/duckdb/native-testing`, so the CLI always finds the file unlocked. `UNCUTSQL_DUCKDB=off` skips it.
- **Coexistence.** `apps/demo/tests/coexistence.test.ts` imports DuckDB last. It takes the outputs of SQLite, MySQL, PostgreSQL and MariaDB before that import, as baselines that must stay byte-identical.

**Checks.** `apps/demo/tests/duckdb.test.ts`: 2 tests pass natively (about 6 s); 1 passes and 1 is skipped under `UNCUTSQL_DUCKDB=off`. `apps/demo/tests/coexistence.test.ts`: 11 tests pass. `libs/cli/tests/plugins.test.ts`: 18 tests pass.

**Type cost.** `apps/demo`: 192,897 instantiations, 87,257 types, 1.76 s check time (`tsc --noEmit --extendedDiagnostics`).

### DIA-14-24: closure of the migrations and driver

Closure of [ADR 0014](adr/0014-duckdb-migrations-and-driver.md) (slice 9). No source changed.

**Greps** (run from the repository root):

| Check                                | Result                                       |
| ------------------------------------ | -------------------------------------------- |
| `rg -i duckdb libs/core/src`         | Empty: core names no dialect.                |
| `rg "@duckdb/" libs/duckdb/src`      | Empty: `src` imports no DuckDB driver.       |
| `rg -i duckdb libs/cli/package.json` | Empty: the CLI depends on no DuckDB package. |

**Native suites.** Wall time from the spec reporter (`duration_ms`):

| Suite                                       | Tests | Result   | Duration |
| ------------------------------------------- | ----: | -------- | -------: |
| `libs/duckdb` `tests/native.test.ts`        |   123 | all pass |    7.1 s |
| `libs/duckdb-driver` `tests/native.test.ts` |    30 | all pass |   12.1 s |
| `apps/demo` `tests/duckdb.test.ts`          |     2 | all pass |    5.8 s |

Whole packages: `libs/duckdb` 405 tests, `libs/duckdb-driver` 72 tests and `apps/demo` `duckdb` plus `coexistence` 13 tests, all passing. Native runs use `UNCUTSQL_DUCKDB` unset.

## DIA-14: DuckDB semantic resolution

### DIA-14-25: nested semantic domains and mapper input

[ADR 0015](adr/0015-duckdb-semantic-resolution.md) slice 1. Dialect-neutral; no dialect or generator changed.

- `@uncutsql/core` exports `SemanticElement`, `SemanticStructField` and the `list`, `struct` and `map` members of `SemanticValueDomain` (Decision 1).
- The TypeScript mapper's input decoder accepts them recursively (`Schema.suspend`). It refuses an empty `fields`, a repeated field name and a `length` that is not a positive integer with `invalid-input`.
- `types.byKind` accepts `list`, `struct` and `map`. An entry replaces the whole value. Without one, a composite domain gives `typescript-unsupported-domain` until slice 3.

**Type cost** (`tsc --noEmit --extendedDiagnostics`, src and tests):

| Package           | Instantiations |  Types | Check time |
| ----------------- | -------------: | -----: | ---------: |
| `libs/core`       |         18,312 | 12,910 |     0.27 s |
| `libs/typescript` |         50,600 | 18,429 |     0.36 s |

### DIA-14-26: TypeScript contract version 2 with array and object atoms

[ADR 0015](adr/0015-duckdb-semantic-resolution.md) slice 2 (Decisions 5 and 7). The mapper does not emit the new atoms yet (slice 3); they are tested with hand-written application schemas.

- `@uncutsql/typescript`: the `array` and `object` atoms and `TypeScriptObjectProperty`; contract version 2. The decoder accepts versions 1 and 2, normalizes the decoded contract to 2 and refuses a repeated property name with `invalid-input`. Breaking change recorded in `libs/typescript/DEVELOPMENT.md`.
- `@uncutsql/generator-kysely`: `readonly E[]` (union elements and nested arrays parenthesized), `{ readonly "p": T; … }` on one line, imports collected through elements and properties. `sameValue` compares composites structurally and in property order, so `Generated` and `ColumnType` are chosen as for scalars; a required composite insert is `required`.
- `@uncutsql/generator-effect`: `Schema.Array(E)` and `Schema.Struct({ ["p"]: T, … })`; an `external` atom inside a composite fails with `effect-opaque-type`.
- No import, helper or reserved name was added. Existing expected outputs are unchanged; the only edited assertions are the contract version (`schema.typecheck.ts`, and the "newer" version in the Kysely generator test, now 3).
- Strict compile tests (`tsc --strict --exactOptionalPropertyTypes`): `libs/generator-kysely/tests/composite-types.test.ts` (Kysely `Selectable`/`Insertable`/`Updateable`, readonly reads, mutable arrays accepted on write) and `libs/generator-effect/tests/composite.test.ts` (runtime decoding and the `Model.Class` types).

**Type cost** (`tsc --noEmit --extendedDiagnostics`, src and tests):

| Package                 | Instantiations |  Types | Check time |
| ----------------------- | -------------: | -----: | ---------: |
| `libs/typescript`       |         53,398 | 19,006 |     0.37 s |
| `libs/generator-kysely` |         53,458 | 19,236 |     0.37 s |
| `libs/generator-effect` |         50,961 | 17,585 |     0.35 s |

`libs/typescript` adds 2,798 instantiations over DIA-14-25 (50,600).

### DIA-14-27: mapper value mapping for composite domains

[ADR 0015](adr/0015-duckdb-semantic-resolution.md) slice 3 (Decision 6), in `libs/typescript/src/value-mapping.ts`. No dialect name in `libs/typescript/src`.

- Every domain goes through one recursive `mapDomain`: a configured kind (`profile.valueType(identity, operation, kind)`) wins at any depth, then the built-in defaults: `list` → `array`, `struct` → `object` in field order, `map` → `array` of `{ key, value }` objects; nested elements add `null` when nullable. Each top-level domain of a kind is mapped and the members deduplicated with `Equal.equals`.
- Unsupported nested kinds are listed as `kind at path` (`[]`, `.name` or `."a b"`, `{key}`, `{value}`), deduplicated in traversal order; top-level kinds stay bare, so a flat column's message is byte-identical.
- Tests: `libs/typescript/tests/value-mapping.test.ts` (defaults at depth, conservative deduplication, per-operation `byKind` inside composites, composite `byKind` and column overrides, nested paths, top-level messages) and `apps/demo/tests/codegen-composite.test.ts` (mapper, Kysely and Effect generators on a hand-written semantic schema; `apps/demo` is the only package depending on all three).

**Type cost** (`tsc --noEmit --extendedDiagnostics`, src and tests):

| Package           | Instantiations |  Types | Check time |
| ----------------- | -------------: | -----: | ---------: |
| `libs/typescript` |         53,926 | 19,554 |     0.36 s |

`libs/typescript` adds 528 instantiations over DIA-14-26 (53,398).

### DIA-14-28: DuckDB column types

[ADR 0015](adr/0015-duckdb-semantic-resolution.md) slice 4 (Decision 2), in `libs/duckdb/src/semantic/column-type.ts`. Not yet exported: slice 6 wires the resolver.

- `resolveColumnType(dataType)` validates the value with `fromDataType`, refuses one that does not equal `toDataType(fromDataType(value))` (keys compared as sets) and `null`, then maps primitives through `primitiveMappings` (`satisfies Record<PrimitiveTypeName, …>`) and recurses into nested types. Every element is `nullable: true`; every column is `known`, `enforced`, with `possibleValues` `[declared]`.
- `duckdb.type.opaque` lists each opaque part as `at <path>: <reason>`, joined by `;` in traversal order, with `formatDataType` text; a top-level `INTERVAL` or `UNION` keeps the bare `: <reason>` form. Example: "Column type MAP(INTERVAL, STRUCT("b c" UNION(n INTEGER), d INTERVAL[2])[]) has no semantic domain at {key}: …; at {value}[]."b c": …; at {value}[].d[]: …".
- No `fromDataType`-accepted value was found that fails the round-trip check; it stays as a guard.

**Probes** (DuckDB 2.0.1, `tests/native/semantic.ts`). All confirm facts 1–4 and 12; no ADR change.

| Probe | Observation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P33   | The ten integer types store and read back the table's bounds; one beyond fails with "Could not convert string '…' to INT8/…/UINT128" (physical names). `DECIMAL(5,2)` rounds `999.994` to `999.99` and refuses `1000` and `-999.995`; `(38,0)` and `(38,38)` hold their bounds (`(38,38)` reads `.999…`, no leading zero). `FLOAT`/`DOUBLE` store `nan`, `inf`, `-inf`.                                                                                                                                                                                                        |
| P34   | `TIME '24:00:00'` stores, `24:00:01` fails; `DATE`, `TIMESTAMP` and `TIMESTAMPTZ` store `±infinity`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| P35   | NULL list and array elements, struct fields and map values read back; NULL and repeated map keys fail; a 3-item list into `INTEGER[2]` fails; missing fields store NULL, extra fields are dropped, `{'ab': 1}` into `STRUCT(Ab INTEGER)` reads `{'Ab': 1}`; struct and list map keys store.                                                                                                                                                                                                                                                                                    |
| P36   | `ENUM('a', 'b')` refuses `'c'` and the case variant `'A'`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| P44   | `getRowObjectsJS()`: integers up to 32 bits, `FLOAT`, `DOUBLE`, `DECIMAL` (`DECIMAL(38,0)` max reads `1e38`) as `number`; 64- and 128-bit as `bigint`; `TIME` as `bigint` microseconds (`24:00:00` → `86400000000n`); dates and timestamps as `Date` (microseconds truncated); `BLOB` as a `Buffer`; `INTERVAL` as `{ months, days, micros }`; `UNION` as `{ tag, value }`; lists and arrays as arrays; structs keyed by declared names; maps as `{ key, value }` arrays in insertion order. An infinite `DATE` fails: "DATE value out of range for JS Date: 2147483647 days". |

**Type cost.** `libs/duckdb` (src and tests): 54,523 instantiations (`tsc --noEmit --extendedDiagnostics`), +825 over DIA-14-24 (53,698).

### DIA-14-29: DuckDB column facts

[ADR 0015](adr/0015-duckdb-semantic-resolution.md) slice 5 (Decision 3), in `libs/duckdb/src/semantic/columns.ts`. Not yet exported: slice 6 wires the resolver.

- `resolveTableColumns(table, keys)` follows PostgreSQL's resolver. A column is NOT NULL with `NotNull` or as a primary-key member (of `keys` or a `PrimaryKey` constraint). `identityGeneration` is always `known("none")`.
- The literal table is checked against the canonical `DuckdbDataType`, recursively for nested constructors. Items of a constructor are `NULL` or literals: functions inside constructors are not usable.
- Readings that make the table sound where it is loose:
  - A numeral is exact (usable for integer and decimal columns) without an exponent, and either without a point or with at most 38 digits. P38 shows that integer numerals beyond `HUGEINT` read as `UHUGEINT` or `BIGNUM`, not `DOUBLE`, so `UHUGEINT`'s maximum is usable. An exponent numeral reads as `DOUBLE` and is usable only for `FLOAT` and `DOUBLE`.
  - Decimal fit rounds half away from zero to the scale, then requires |v| < 10^p (`999.995` fails `DECIMAL(5,2)`, as P33 found).
  - Map keys are distinct by stored value, not by spelling: UUIDs case-insensitively, `TIME` and timestamps without trailing fraction zeros, decimals after rounding, reals as `FLOAT`/`DOUBLE`. P38 confirms `'…a'`/`'…A'` UUID keys, `1.001`/`1.002` in `DECIMAL(5,2)`, `1`/`+1` and `'00:00:00'`/`'00:00:00.000'` fail with "Map keys must be unique.".
- `usableDefaultFunctions` holds the function list of Decision 3 unchanged: P39 stores a non-NULL value for all 14 pairs.
- `duckdb.column.conflicting-generation` (error): "Column "main"."T"."G" combines Generated and NotNull and Default, which DuckDB rejects. Keep the generation expression without a NOT NULL constraint or a default." Only the conflicting kinds present are listed.

**Probes** (DuckDB 2.0.1, `tests/native/semantic.ts`). All confirm facts 5–8; no ADR change.

| Probe | Observation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P37   | Omitting a NOT NULL column without a default fails ("NOT NULL constraint failed: o.a"), and so does an explicit NULL into a NOT NULL column with a default; omitting a nullable column stores NULL, and an explicit NULL over a default stores NULL. Updating a primary-key or NOT NULL column to NULL fails. `DEFAULT VALUES` applies defaults. `is_nullable` is `NO` for primary-key and NOT NULL columns and `YES` for `UNIQUE`, equal to the resolver's `readNullable`.                                                                                                                                                                                                                                        |
| P38   | Every usable row stores its value on omission, including integer bounds, `+0.005` → `0.01` in `DECIMAL(5,2)`, folded struct keys, missing struct fields, `MAP {}` and nested constructors. Every counterpart creates and fails at insert: integer overflow names the literal's type (`INT32`, `INT64`, `INT128`, `UINT128`) or `BIGNUM`. 19 conservative defaults (`INTEGER DEFAULT 1.5` → 2, `'1'`, casts, `'infinity'`, `'24:00:00'`, an extra struct field, a boolean map key…) store a value but stay not usable. `TIMESTAMPTZ` reads back in the session time zone, so the probe sets `TimeZone = 'UTC'`.                                                                                                     |
| P39   | All 14 pairs of the function list store non-NULL values on omission into NOT NULL columns.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| P40   | Explicit values, NULL and `DEFAULT` into a generated column fail ("Cannot insert into a generated column"), and so do updates; a positional insert lists only stored columns. `NOT NULL`, `UNIQUE`, `PRIMARY KEY` and a table primary key fail with "Constraints on generated columns are not supported yet"; `REFERENCES` fails with "Failed to create foreign key: referenced column "g" is a generated column" (fact 8 quoted the other message). `DEFAULT` after the generation fails with "Not allowed to set default on a generated column", and before it with a syntax error. A NULL expression reads NULL, `is_nullable` is `YES`, an out-of-type result fails at insert, and a unique index is enforced. |

**Type cost.** `libs/duckdb` (src and tests): 56,460 instantiations (`tsc --noEmit --extendedDiagnostics`), +1,937 over DIA-14-28 (54,523).

### DIA-14-30: DuckDB keys, foreign keys, relations and views

[ADR 0015](adr/0015-duckdb-semantic-resolution.md) slice 6 (Decisions 4 and 9), in `libs/duckdb/src/semantic/keys.ts` and `schema.ts`. `resolveSemanticSchema` is exported from `@uncutsql/duckdb`; slice 7 adds it to the `dialect` record.

- Keys, in model order: `PrimaryKey` and `Unique` constraints, then unique indexes whose terms are all `{ column }`. Only constraints are foreign-key targets.
- `duckdb.key.unsupported-column` (error, column subject), one per offending column, and the key or foreign key is dropped:
  - nested type (`list`, `array`, `struct`, `map`, `union`) in any key or unique index: "Column "main"."t"."tags" of type VARCHAR[] cannot be part of a DuckDB key or index. Remove it from the key." The ADR's backticks are read as code spans; names are double-quoted as in the other DuckDB messages.
  - generated column in a `PrimaryKey`/`Unique` constraint or as a local foreign-key column: "Generated column "main"."g"."g" cannot be part of a DuckDB primary key, unique constraint or foreign key. Remove it from the key." A primary key over a generated column also gets `duckdb.column.conflicting-generation`, since the model marks it `NotNull`.
- Foreign keys resolve against `{ name: table, schema: child's schema }`. A `schema` property other than the child's, or a missing table name, gives `duckdb.foreign-key.invalid-declaration` with no foreign-key entry (the PostgreSQL behaviour). Checks, in order: child columns (nonempty, distinct, declared once), parent column list, generated child columns, ambiguous or missing target (a view gives `.ineligible-target`), arity, parent columns, in-order key-constraint match, then `schemaValueEqual` on each `dataType` pair. Messages are PostgreSQL's; `.type-mismatch`: "Child column "p" has type INTEGER and parent column "id" has type BIGINT. Declare both columns with the same type."
- `duckdb.relation.search-path` and `duckdb.view.unsupported` (warnings) use the ADR's and MySQL's wording, with `"schema"."table"`.

**Probes** (DuckDB 2.0.1, `tests/native/semantic.ts`). All confirm facts 9–11; no ADR change.

| Probe | Observation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P41   | `UNIQUE` stores two NULLs; a duplicate fails ("PRIMARY KEY or UNIQUE constraint violation: duplicate key "1""), and so does one under a unique index ("Duplicate key "a: 1" violates unique constraint."). A primary key, `UNIQUE`, unique index or plain index over `INTEGER[]`, `STRUCT`, `MAP` or `VARCHAR[3]` fails with "Invalid type for index key".                                                                                                                                                                     |
| P42   | References to a `UNIQUE` constraint, a composite primary key in order and a self-reference succeed, and NULL is stored. A permutation and a unique index alone fail ("does not have a primary key or unique constraint on the columns b,a"), as do a view and an implicit target without a primary key. No distinct type pair is accepted: `INTEGER`/`BIGINT` both ways, `DECIMAL(12,2)`/`DECIMAL(10,2)` and `UUID`/`VARCHAR` fail with "incompatible types". A multi-row insert cannot reference a row of the same statement. |
| P43   | `current_schema()` is `main`, `search_path` is empty, and an unqualified name does not find `analytics.x` ("Table with name x does not exist!").                                                                                                                                                                                                                                                                                                                                                                               |

**Type cost.** `libs/duckdb` (src and tests): 57,169 instantiations (`tsc --noEmit --extendedDiagnostics`), +709 over DIA-14-29 (56,460).

### DIA-14-31: `resolveSemanticSchema` on the dialect record

[ADR 0015](adr/0015-duckdb-semantic-resolution.md) slice 7 (Decisions 9 and 12). `dialect` carries `resolveSemanticSchema` as a required member, typed as in the PostgreSQL record. `libs/cli/tests/codegen.test.ts` loads `libs/duckdb/src/index.ts` by path and runs `CREATE TABLE "child" ("tags" VARCHAR[])` through both profiles to the mappers. No CLI source changed.

**CLI failure case.** The CLI test runs `CREATE TABLE p (a, b, PRIMARY KEY (a, b))` and `CREATE TABLE c (x, y, FOREIGN KEY (x, y) REFERENCES p (b, a))`. `toDatabaseSchema` accepts the permuted list, and the resolver fails it with `duckdb.foreign-key.ineligible-target` before any generator call. The ADR 0015 Decision 12 test now uses this code, not `.missing-target`: from SQL the model refuses a missing target first (`UnknownTable` or `ReferencedColumnsNotKey`), so `.missing-target` is covered only by `tests/semantic-schema.test.ts` on hand-built models.

**Type cost.** `libs/duckdb` (src and tests): 57,223 instantiations, +54 over DIA-14-30 (57,169).

### DIA-14-32: DuckDB codegen demo and unchanged outputs

[ADR 0015](adr/0015-duckdb-semantic-resolution.md) slice 8 (Decision 10). `apps/demo/examples/codegen-duckdb/` holds the ADR's schema, an `application` profile (`date` and `timestamp` → `Date`, `decimal` → `number`) and the `db` and `effect` outputs, which match the ADR outline. `apps/demo/tests/codegen-duckdb.test.ts` checks `codegen --check`, byte-identical regeneration with `duckdb.view.unsupported` for `order_totals`, `tsc --strict` on `queries.ts` and `effect-sql.ts`, and a native round trip: one full row per table read with `getRowObjectsJS()` decodes with `Accounts` and `Orders` (UUID, ENUM, list with a NULL element, struct with a NULL field, map with a NULL value, fixed-length list, decimal, `Date`). `docs/codegen.md` has a `## DuckDB` section. The root `.oxfmtrc.json` and `.oxlintrc.json` ignore the generated directory, as for the other examples.

**Proofs of Decision 10**, against the ADR 0015 commit `db51292`; all pass:

1. `git diff --stat db51292..HEAD -- libs/sqlite libs/mysql libs/mariadb libs/postgresql` is empty.
2. The same diff over `apps/demo/examples/{codegen,codegen-postgresql,codegen-mysql}/generated` is empty, and `codegen.test.ts`, `codegen-postgresql.test.ts` and `codegen-mysql.test.ts` pass with `codegen --check`.
3. In `libs/typescript/tests`, `libs/generator-kysely/tests` and `libs/generator-effect/tests`, the only edited existing lines are the contract-version assertions (`schema.typecheck.ts` 1 → 2, the incompatible version in `generator.test.ts` 2 → 3) and one widened type import in `value-mapping.test.ts`. No expected TypeScript text changed; the rest are added tests.
4. `node scripts/check-codegen-boundaries.ts` passes. Its only change since `db51292` adds the `duckdb-driver` entry (DIA-14-20, ADR 0014); existing entries are unchanged.
5. `rg -il "duckdb|hugeint|uhugeint|node-api"` over `libs/core/src`, `libs/typescript/src`, `libs/generator-kysely/src` and `libs/generator-effect/src` finds nothing.

**Type cost.** `apps/demo` (src and tests): 218,233 instantiations, +25,336 over the last recorded figure (DIA-14-23, 192,897). `libs/duckdb` is unchanged (57,223).

## DIA-12: Cloudflare D1 target

### DIA-12-2: SQLite lowering profile

[ADR 0016](adr/0016-cloudflare-d1-target.md) slice 1 (Decision 2). `libs/sqlite/src/migration.ts` exports `sqliteLowering(profile?)`, `sqliteLoweringProfile` and the `SqliteLowering` and `SqliteLoweringProfile` types; `lowerMigration` and `encodeMigration` are `sqliteLowering()`'s. Fields: `envelope` (`"transaction"` | `"none"`), `scratchSchema` (`"temp"` | `"main"`), `abortStatement` (`"INSERT OR ROLLBACK"` | `"INSERT"`) and `referencedRebuild` (`"disableForeignKeys"` only). `envelope: "none"` throws a `TypeError` until slice 2 adds `referencedRebuild: "closure"`. The script format per value is in `libs/sqlite/DEVELOPMENT.md` (Lowering profile).

**Tests** (`libs/sqlite/tests/lowering.test.ts`, `node:sqlite`). Seven scenarios (`tests/lowering-corpus.ts`: create, add column, drop, drop guard, view drop, rebuild with index, trigger, view and `AUTOINCREMENT`, rebuild with a drop guard) cover each script shape. Their scripts, recorded before the change in `tests/fixtures/migration/default-scripts.json`, equal those of the exported functions, `sqliteLowering()` and an explicit default profile. Each field has a test that derives the expected script from the recorded one and executes it; `abortStatement: "INSERT"` also shows that a failing drop guard leaves the transaction open for the executor, and `envelope: "none"` (through the internal unchecked `loweringOf`) runs inside a caller transaction with foreign keys on.

**Type cost.** `libs/sqlite` (src and tests, `tsc --noEmit -p tsconfig.json --extendedDiagnostics`, one run each): 96,258 instantiations and 48,295 types before, 96,692 and 48,717 after (+434, within the +2,500 slice budget of ADR 0002 Decision 10). Check time 0.99 s before, 0.97 s after.

### DIA-12-3: Closure rebuild

[ADR 0016](adr/0016-cloudflare-d1-target.md) slice 2 (Decision 2, fact D1-17). `referencedRebuild: "closure"` rebuilds each rebuilt table with every existing table that references it, transitively, with foreign keys on. Replacements reference the closure's temporary names (self-references included); all are created and filled parents first, the tables dropped children first, the replacements renamed parents first. Indexes, triggers and views of the closure go through the existing rebuild paths, and a `TableCopy` warning names each copied table. A cycle between distinct tables gives `ForeignKeyCycle`; an uncopyable closure table gives `UnsupportedRowCopy`. `envelope: "none"` is accepted with `"closure"`. Script format and diagnostics: `libs/sqlite/DEVELOPMENT.md` (Closure rebuild); additive API changes under its Breaking changes. The default profile's scripts are unchanged (recorded-script test).

**Tests** (`libs/sqlite/tests/closure-rebuild.test.ts`, `node:sqlite`, foreign keys on, no envelope pragma). Each case runs in the transaction envelope and with `envelope: "none"`, `main` scratch tables and plain `INSERT` inside a caller transaction: a child rebuild; a parent with `CASCADE`, `SET NULL` and `NO ACTION` children holding rows, plus an index, trigger and view on a child; a self-referencing table; a grandchild. Rows, `pragma_foreign_key_list` targets and actions are preserved, `foreign_key_check` is empty and no scratch table remains. A two-table cycle gives `ForeignKeyCycle` for both tables (not for a third table referencing the cycle), and a child whose rowid aliases are all shadowed gives `UnsupportedRowCopy`.

**Type cost.** `libs/sqlite` (same command): 96,692 instantiations and 48,717 types before, 98,191 and 49,633 after (+1,499, within the +2,500 slice budget). Check time 0.99 s before, 0.98 s after.

### DIA-12-4: `@uncutsql/d1`

[ADR 0016](adr/0016-cloudflare-d1-target.md) slice 3 (Decisions 1, 3 and 7). `libs/d1` exports `dialect`, `languageService`, `lowerMigration`, `encodeMigration`, `D1PlanError` and the `D1MigrationDiagnostic` type. The record spreads SQLite's (`parse`, `format`, `combineSchemas`, `toDatabaseSchema`, `resolveSemanticSchema`) with `name: "d1"`, `supportsDropGuards: true` and the lowering of `sqliteLowering({ envelope: "none", scratchSchema: "main", abortStatement: "INSERT", referencedRebuild: "closure" })`. `lowerMigration` then adds `ReservedName` (`_cf_`, any case, on tables, indexes, views and triggers of the after model) and `ColumnLimit` (over 100 columns); `encodeMigration` adds `StatementTooLong` (a statement over 100,000 UTF-8 bytes, found by a driver-free splitter and attributed by encoding each operation alone). `MigrationPlanError` passes through. Details in `libs/d1/DEVELOPMENT.md`.

**Boundaries.** `d1: [codec, conformance, core, sqlite]` and `d1-driver: [conformance, core, d1, sqlite]` (skipped while the package does not exist); `d1/src` may not import a driver, and the driver pattern gains `miniflare` and `wrangler`. The base-name gate now also fails on `/\bd1\b|cloudflare|miniflare|wrangler/i` in any file under `libs/sqlite` and `libs/sqlite-driver` `src/` and `tests/`; it passes.

**Tests** (`libs/d1/tests`, 31). Conformance: SQLite's 27-script migration corpus (each `@uncutsql/sqlite/conformance` fixture created, dropped behind a drop guard, and migrated to the next), captured before `@uncutsql/d1` loads, is byte-identical after the D1 profile is built and used, through the exported functions and a new `sqliteLowering()`; `modelConformance("D1", …)` over the same fixtures; no D1 corpus script has an envelope, `temp` table or `INSERT OR ROLLBACK`. Diagnostics: one test per code at its bound (100 columns pass, 101 fail; exactly 100,000 bytes pass, one more byte through `é` fails), a rebuild and a view attributed to their table, the splitter, and `ForeignKeyCycle` passing through.

**Open point for slice 4.** The D1 scripts' guards still read `temp.sqlite_schema` (to refuse undeclared `temp` triggers and views); the local probes should confirm D1 accepts that read.

**Type cost.** `libs/d1` (`tsc --noEmit -p tsconfig.json --extendedDiagnostics`, src and tests): 69,710 instantiations, 30,180 types, check time 0.63 s. `libs/sqlite` is unchanged.

### DIA-12-5: `@uncutsql/d1-driver` skeleton

[ADR 0016](adr/0016-cloudflare-d1-target.md) slice 4 (Decisions 4 and 6). `libs/d1-driver` exports `parseTarget`, `redactTarget` (identity), `defaultPersistDirectory`, `splitScript` and `D1ExecutionError`; the internal transport is `batch(statements)` over Miniflare's D1 binding, with `miniflare` imported dynamically. Details in `libs/d1-driver/DEVELOPMENT.md`.

**Install.** `miniflare` `4.20260730.0` is an exact devDependency (workerd `1.20260730.1`) and an optional peer (`^4.20260730.0`). Under pnpm 12.4.2, workerd runs from `@cloudflare/workerd-darwin-arm64` without its postinstall script, but pnpm fails the install with `ERR_PNPM_IGNORED_BUILDS` for an unlisted script: `pnpm-workspace.yaml` gets `allowBuilds: workerd: false` (deny, not allow).

**Wrangler's local layout (Decision 4 hypothesis).** Checked in Wrangler 4.169.1's bundle and the Miniflare `5.20261127.1-beta` it bundles. Confirmed with two precisions:

- the state root is `.wrangler/state` beside the Wrangler configuration file (not the working directory), then `v3/d1`; `--persist-to <dir>` gives `<dir>/v3/d1`;
- the local id is `preview_database_id ?? database_id`, so a target must name the preview id when one is set.

Miniflare 4 and 5 both store `<d1>/miniflare-D1DatabaseObject/<Durable Object id>.sqlite`; the native transport test checks that file.

**Splitter.** `node:sqlite` cannot prepare a statement that references a missing table, so the in-memory database mirrors the schema: `splitScript(script, schema)` loads existing `sqlite_schema` SQL and runs schema-changing statements (empty tables), only preparing the others. Two authorizer details: a table-valued pragma is authorized as a read of `pragma_<name>` (refused like the pragma), and `ALTER TABLE … RENAME` writes `sqlite_temp_master` (not a temp object).

**Probes** (`libs/d1-driver/tests/native/probes.test.ts`, 28 checks, about 12 s, 7 of them for the 2,000-statement batch of D1-7). All local facts of D1-1, D1-3 to D1-5, D1-7 to D1-12 and D1-15 to D1-17 hold on the pin, including the D1-16 table (8 cases) and the D1-17 closure (6 cases). One precision on D1-11: `_cf_METADATA` appears once the database has served its first request; a first read of `sqlite_schema` on a fresh database returns no rows. D1-9 also closes DIA-12-4's open point: reading `temp.sqlite_schema` is accepted and empty. `UNCUTSQL_D1=off` skips all 30 native checks.

**Type cost.** `libs/d1-driver` (src and tests, same command): 46,905 instantiations, 21,909 types, check time 0.46 s.

### DIA-12-6: D1 executor

[ADR 0016](adr/0016-cloudflare-d1-target.md) slice 5 (Decision 5, Decision 3's execution-time errors, Decision 7's native conformance). `libs/d1-driver` exports `executor` (`dialect: "d1"`): `apply`, `rollback`, `checkpoint` and `extract`; no `adopt` (closure task) and no `compact`. Protocol details in `libs/d1-driver/DEVELOPMENT.md`.

**Decisions taken in the slice.**

- **Read request.** A batch cannot read a table that may not exist, so the read is a `sqlite_schema` probe, then, when the history exists, one batch of `sqlite_schema`, `pragma_table_xinfo('__uncutsql_migrations')` (D1 authorizes it) and the last history rows. The read-back after a commit is also the next migration's read.
- **History creation.** The write batch of the first migration starts with `CREATE TABLE IF NOT EXISTS` for the history, so a refused run (a nonempty database without history) leaves nothing behind; the tip guard then requires an empty history.
- **Guards.** One `main."__uncutsql_apply_guard"` table with two named `CHECK` constraints, `uncutsql_history_tip_moved` and `uncutsql_foreign_key_violations`, so D1's "CHECK constraint failed: <name>" tells the guards apart.
- **Bound parameters.** The transport accepts `{ sql, params }`; the history insert binds its snapshot JSON, which would otherwise count toward the 100,000-byte statement limit (D1-7).

**Execution-time errors.** `Migration N was not applied: …` with D1's message and a remedy: the tip guard (run again), foreign-key violations, `SQLITE_TOOBIG`/"too big" (2 MB row or 100,000-byte statement: split the migration), timeouts (30-second limit: split), `not authorized`/`SQLITE_AUTH` (replace the function). The local engine does not enforce the 2 MB row limit, and the timeout wording is D1's documented one (`exceeded timeout`); both mappings are unit-tested on messages, and the size mapping natively on a 150,000-byte statement.

**Tests** (`libs/d1-driver`, 77 in total, about 20 s). `tests/native/executor.test.ts` (24): `migrationConformance("D1", …)` over SQLite's 11 fixtures, each on a fresh in-memory local D1; the rebuild acceptance (a child, a parent with `CASCADE`, `SET NULL` and `NO ACTION` children holding rows, a grandchild, a self-reference) keeps every row and link, and the links still act afterward; a two-table cycle fails with `ForeignKeyCycle`; two appliers released together after reading the same tip, exactly one failing on the tip guard; history, checkpoint, extract and rollback; drift; a nonempty database without history; a read-back divergence (an injected table) naming the object; replay and foreign-key-guard refusals leaving the database unchanged; the exported executor on a `d1-local://` directory and the `d1://` refusal. `tests/executor.test.ts` (7): the error messages.

**Type cost.** `libs/d1-driver` (src and tests, same command): 75,026 instantiations, 34,520 types, check time 0.74 s (the conformance and `@uncutsql/d1` imports of the tests).

### DIA-12-7: D1 REST transport and remote suite

[ADR 0016](adr/0016-cloudflare-d1-target.md) slice 6 (Decision 4's remote transport, Decision 6's remote checks). `d1://<account_id>/<database_id>` targets run through `src/remote.ts`: one `POST …/d1/database/<id>/query` per batch, with a `{ batch: [{ sql, params }] }` body, through the global `fetch`, and `CLOUDFLARE_API_TOKEN` as the bearer token. No dependency is added. The request format and error table are in `libs/d1-driver/DEVELOPMENT.md`.

**Decisions taken in the slice.**

- **Unknown outcome.** A timeout (90 s, above D1's 30 s), an unreachable API or a 5xx without API messages may follow a commit. The executor then reports `Migration N may have been applied` and tells the user to run again: the next read finds the history row if the batch committed.
- **Token.** Read when a target is opened, never part of a target. Every message has it replaced by `[CLOUDFLARE_API_TOKEN]` (tested with a fake echoing it).
- **Parameters** are sent as JSON values (`null`, numbers, text). The tip guard binds `null` for an empty history; the remote suite checks that the types survive.

**Tests** (`libs/d1-driver`, 104 passing and 14 skipped, about 20 s). `tests/remote.test.ts` (26) runs against `tests/fake-d1.ts`, a recorded fake `fetch` that executes each batch as one `node:sqlite` transaction: the request shape; HTTP 401, 403, 404, 413, 429, 500 and 502; timeout; unreachable API; malformed answers; the missing token; `migrationConformance` (9 fixtures); apply, checkpoint, extract and a refused migration through the executor. `tests/remote/remote.test.ts` (5 probes and `migrationConformance`) is skipped unless `UNCUTSQL_D1_REMOTE` and `CLOUDFLARE_API_TOKEN` are set.

**Remote run: pending.** This session had no Cloudflare account. The **(H)** facts (REST batch atomicity, the 30-second limit, a statement-count limit, the function allowlist, remote SQLite version and authorizer equal to local) stay hypotheses. ADR 0016 Decision 6 has the dated note and the command.

**Type cost.** `libs/d1-driver` (src and tests, same command): 76,235 instantiations, 35,606 types, check time 0.87 s.

### DIA-12-8: CLI, demo and closure

[ADR 0016](adr/0016-cloudflare-d1-target.md) slice 7.

- **CLI.** `libs/cli/src/official-plugins.json` lists `@uncutsql/d1` with `@uncutsql/d1-driver` (6th entry); `plugins.test.ts` covers both prompts and that the CLI depends on no D1 package or `miniflare`. The CLI gains no code path.
- **`adopt` is implemented**: it fits Decision 5. The prefix is replayed on `node:sqlite` (foreign keys on), one read verifies the live model against the replayed tip, and one batch creates the history (no `IF NOT EXISTS`, so a concurrent creation fails it), checks a fingerprint of the `main` objects read (new `uncutsql_schema_changed` guard column) and writes every history row; a read-back checks tip and schema. Details in `libs/d1-driver/DEVELOPMENT.md#adoption`. `compact` stays unsupported (Decision 4).
- **Demo.** `apps/demo/tests/d1.test.ts` (devDependencies `@uncutsql/d1`, `@uncutsql/d1-driver`, `miniflare` 4.20260730.0; skipped under `UNCUTSQL_D1=off`), on `d1-local://` targets in a temporary directory: `generate`, `apply`, the rebuild of `parent` (referenced by `child`, which holds rows) with rows and the cascading link kept and no foreign-key violation, two `down` and an `up`, `adopt` (the untracked refusal's hint, a mismatch, success, a repeat refused, then `apply` continuing), the `compact` refusal, and `codegen` with `--check`. About 20 s.
- **Closure greps** (2026-12-01):
  - `rg -il '\bd1\b|cloudflare|miniflare|wrangler' libs/sqlite libs/sqlite-driver --glob '!node_modules'`: empty, after dropping a "fact D1-17" mention from `libs/sqlite/DEVELOPMENT.md` (the boundary gate covers only `src/` and `tests/`).
  - `rg -iw 'd1|cloudflare' libs/core/src`: empty.
  - `grep -iE 'd1|miniflare|cloudflare|wrangler' libs/cli/package.json`: empty.
- **Pending.** The remote run of Decision 6; until it happens the (H) facts stay hypotheses.

**Tests.** `libs/d1-driver`: 107 passing, 14 skipped (the remote suite); 3 new adoption tests in `tests/native/executor.test.ts`. `libs/cli/tests/plugins.test.ts`: 18 passing.

**Type cost.** `libs/d1-driver` (src and tests, same command): 77,129 instantiations, 35,974 types, check time 1.29 s.

## DIA-13: libSQL engine target

### DIA-13-2: table options hook

[ADR 0017](adr/0017-libsql-target.md) slice 1, part 1 (Decision 3).

- `table-options.ts` exports `tableOptionsRule(words)` and the frozen `sqliteTableOptions`; `createTableStatementBodyRule` receives the codec as `tableOptions`. `sqliteGrammar({ tableOptions })` passes `sqliteTableOptions` to the hook, copies and freezes its result into `grammar.tableOptions`, and builds the codec once per assembly. A missing hook defaults to an identity function, so assembly stays one call (ADR 0002 Decision 10).
- `Option extends string` is the last type parameter of `CreateTable`, `CreateTableStatement`, the CREATE TABLE rule factories and the grammar types, inferred from the hook and defaulting to `TableOption`. API changes are listed in `libs/sqlite/DEVELOPMENT.md` (Breaking changes).
- Tests use the made-up option `FOO BAR` (`tests/table-options-override.test.ts`): `createTable`, `createTableStatement` and `schema` read and write it; the default grammar and the published codecs reject it on decode and encode; removing an option rejects it; changing the hook's list after assembly changes nothing. `tests/types.typecheck.ts` checks that the option type is inferred through the three codecs, that an identity hook keeps the default grammar type and that an empty list is refused. `tests/conformance.test.ts` lists `tableOptions` as a data field.

**Type cost.** `libs/sqlite`, `npx tsc --noEmit -p tsconfig.json --extendedDiagnostics`. Before is HEAD `c8812c6`, measured from a copy of its `libs/sqlite` in the same session; check times are the medians of five interleaved runs.

| Measurement                              | Before |  After | Change |
| ---------------------------------------- | -----: | -----: | -----: |
| Instantiations, src and tests            | 98,191 | 99,557 | +1,366 |
| Types, src and tests                     | 49,633 | 50,010 |   +377 |
| Check time, src and tests                | 1.02 s | 1.02 s |    0 % |
| Instantiations, src only (temp tsconfig) | 65,089 | 65,431 |   +342 |

Within the slice budget (+2,500 instantiations, +10 % check time). No "excessively deep" or "possibly infinite" error. Of the test cost, about 370 comes from existing tests (each derived grammar infers one more parameter) and about 650 from the new tests.

**Rejected test form.** Asserting `Equal` on whole option arrays (`TableOptionWords<FooOption>`, `CreateTable<TableDefinition, FooOption>`) and on the whole derived grammar type brought the slice to +5,615. Relating two arrays of a new element type structurally instantiates every `ReadonlyArray` method, about 1,800 instantiations for one assertion. The tests compare element types through `OptionOf` instead.

### DIA-13-3: libSQL grammar

[ADR 0017](adr/0017-libsql-target.md) slice 1, part 2 (Decisions 3 and 7).

- `@uncutsql/libsql` exports `libsqlGrammar()` and `grammar`, built by `sqliteGrammar({ columnConstraints, primaryExpressions, tableOptions })`. `tableOptions` appends `RANDOM ROWID`; `primaryExpressions` wraps `NumericLiteral` (no `_`) and `RaiseExpression` (string-literal message only); `columnConstraints` wraps `Default` for bare and signed literals, which do not go through the expression. Each wrapper uses `transformEffect`, built per read to place a committed parse error at the form's start; the encoder refuses the same values. Messages name libSQL 0.9.30 (SQLite 3.45.1).
- SQLite's rule corpus moved, unchanged, from `libs/sqlite/tests/conformance.test.ts` to `tests/conformance/rules.ts`, exported as `sqliteCorpus` and `extend` through `@uncutsql/sqlite/conformance`, so the libSQL corpus extends it instead of copying it.
- `libs/libsql/tests` (131 tests): `grammarConformance("libSQL", …)` over SQLite's corpus plus libSQL inputs for table options, numeric literals, `RAISE` and `DEFAULT`; `captureIsolation` of SQLite's `schema` output over its schema corpus and the libSQL inputs (SQLite still refuses `RANDOM ROWID` and reads `1_000` and `RAISE` expressions); `assertIndependent` over `grammar`, a second `libsqlGrammar()` and SQLite's `grammar`; parser tests of `RANDOM ROWID` and of each refusal (committed, offset, message, encoder).
- `scripts/check-codegen-boundaries.ts`: the `libsql` and `libsql-driver` edges, `libsql` among the driver-free dialect sources with `libsql` and `@libsql/*` in the driver pattern, and a `/libsql|turso/i` gate over `libs/sqlite` and `libs/sqlite-driver` `src/` and `tests/`.

**Type cost.** `libs/libsql`, `npx tsc --noEmit -p tsconfig.json --extendedDiagnostics` (src and tests): 69,844 instantiations, 30,425 types, check time 0.63 s. `libs/sqlite` source is unchanged.

### DIA-13-4: native harness, probes and differential check

[ADR 0017](adr/0017-libsql-target.md) slice 2 (Decision 6).

- **Pin.** `libsql` `0.5.29` is an exact devDependency of `@uncutsql/libsql`. Install-script check under pnpm 12.4.2: the package's scripts are `build`, `prepack` and other maintainer scripts, with no `preinstall`, `install` or `postinstall`; no lockfile entry is `requiresBuild`; `pnpm add` reported no ignored build. No `allowBuilds` entry was added.
- **Harness.** `tests/native/engine.ts` (`@uncutsql/libsql/native-testing`, for the driver): a fresh `:memory:` database or a `mkdtemp` file per check, `UNCUTSQL_LIBSQL=off` skips with its reason, a load failure fails with the `pnpm install` remedy. The native tests run under `pnpm check:test`.
- **Probes** (`tests/native/probes.test.ts`, 18 tests, 16 native): L2 and L4–L11 hold on macOS arm64. Details beyond the ADR text: renaming through `ALTER COLUMN` fails with "UPDATE cannot also rename column"; omitting `COLUMN` is a syntax error and omitting `TO` is "incomplete input"; the authorizer's denial reads "access to b.x is prohibited" (`SQLITE_AUTH`). Under Node 24.22 (node:sqlite 3.54.1), an insert into a libSQL file with a vector index fails with "unknown function: libsql_vector_idx()", where the ADR quotes "no such function"; this concerns node:sqlite, not the pinned engine. L10 uses a script that the SQLite lowering writes for a parent rebuild with an `AUTOINCREMENT` key and an `ON DELETE CASCADE` child.
- **Differential check** (`tests/native/differential.test.ts`). Inputs: the accepted inputs of every `sqliteCorpus` rule, each wrapped into an executable statement by a per-rule wrapper (a rule without one fails the test), the schema corpus, `fixtures/create-table/valid`, the valid expression fixtures and `fixtures/previous/*/{valid,edge}`. Each runs on node:sqlite and libSQL against context tables or, failing that, an empty database.

  | Inputs read by SQLite's grammar | Run on both | Refused by both | Only node:sqlite runs | Not read (`previous/` only) |
  | ------------------------------: | ----------: | --------------: | --------------------: | --------------------------: |
  |                             336 |         307 |              29 |                     0 |                           7 |

  No divergence: no accepted parser input uses a form SQLite added after 3.45.1, so `expectedDivergences` is empty and no Decision 3 refusal was added. The reverse check found an over-refusal: `RAISE(FAIL,"err")` (`previous/raise-function/edge`) runs on libSQL, whose 3.45.1 grammar reads `RAISE(action, nm)` with a string or a name token as the message. The `RaiseExpression` refusal now also accepts a one-part `ColumnReference` and a `KeywordLiteral` (`CURRENT_TIME`, `TRUE`, which libSQL also runs), through the same `primaryExpressions` hook; ADR 0017 Decision 3's "must be a string literal" row is read as "a string or a name". Known limit kept: `RAISE(ABORT, ('x'))` is read (parentheses are not in the AST) though libSQL refuses that text; the formatter writes `RAISE(ABORT, 'x')`.

**Type cost.** `libs/libsql` (src and tests): 71,144 instantiations (+1,300), 31,643 types, check time 0.65 s.

### DIA-13-5: model, lowering, semantics and dialect record

[ADR 0017](adr/0017-libsql-target.md) slice 3 (Decision 4).

- `libs/sqlite`: `sqliteModel(profile?)` with `grammar` and `tableOptions` (option word → model key), replacing the `STRICT`/`WITHOUT ROWID` lists of `database.ts`; `sqliteLowering` takes `model` and `grammar` besides the script fields, replacing the codec imports of `migration.ts` and `rebuild.ts` (`src/profile-codecs.ts`). The lowering reads both models through `model.fromDatabaseSchema`, split by kind. `indexesFromDatabaseSchema`, `viewsFromDatabaseSchema` and `triggersFromDatabaseSchema` take the codec as an optional parameter. The default instances are the exports; the 1,107 existing SQLite tests pass unchanged, and `tests/profiles.test.ts` (6 tests) proves each field with a made-up `FOO BAR` option. D1's isolation tests pass.
- `@uncutsql/libsql`: the model, libSQL diagnostics (9 codes), lowering, semantic wrapper and `dialect` record ([development notes](../libs/libsql/DEVELOPMENT.md#model-lowering-and-semantics)). `modelConformance` passes over SQLite's 12 schemas and 2 libSQL fixtures. The native lowering tests pass on libsql 0.5.29: `RANDOM ROWID` added and removed with explicit rowids preserved, and a vector-indexed table rebuilt with `vector_top_k` answering.
- A probe run found that `libsql_vector_idx()` without arguments crashes the pinned engine (exit 139); `VectorIndexColumn` refuses it statically.

**Type cost** (`tsc --noEmit -p tsconfig.json --extendedDiagnostics`, src and tests, one run each):

| Package       | Instantiations before |   After |  Delta | Types before → after | Check time      |
| ------------- | --------------------: | ------: | -----: | -------------------- | --------------- |
| `libs/sqlite` |                99,557 | 100,662 | +1,105 | 50,010 → 50,414      | 1.02 s → 1.00 s |
| `libs/libsql` |                71,144 |  73,911 | +2,767 | 31,643 → 33,136      | 0.63 s → 0.76 s |

`libs/sqlite` stays within the +2,500 slice budget. `libs/libsql` grows by 2,767, mostly from its five new test files and their imports of `@uncutsql/conformance` and core; a src-only measurement was not taken (a temporary tsconfig outside the package does not resolve `@types/node`).

### DIA-13-6: executor profile seam

[ADR 0017](adr/0017-libsql-target.md) slice 4 (Decision 5).

- `libs/sqlite-driver` exports `sqliteExecutor(profile)`, `nodeSqliteProfile`, `sqliteInternalObjects` and the `SqliteProfile`, `SqliteConnection` and related types; `executor = sqliteExecutor(nodeSqliteProfile)`. No `DatabaseSync` remains in `index.ts` or `compact.ts`; `script.ts` is unchanged and is the default `runScriptBody`. Contract table: [development notes](../libs/sqlite-driver/DEVELOPMENT.md#profile-seam).
- The minimal connection adds `inTransaction` to ADR 0017's `exec`/`all`/`get`/`run`/`close`, so transaction cleanup does not issue `ROLLBACK` after SQLite has already ended the transaction.
- The 30 existing driver tests pass unchanged. `tests/profile.test.ts` (2 tests) runs apply, checkpoint and rollback, and a refused script, through a test-local profile with no authorizer or `sourceSQL` and a renamed dialect, which the default executor then refuses as a history mismatch.

**Type cost** (`libs/sqlite-driver`, `tsc --noEmit -p tsconfig.json --extendedDiagnostics`, src and tests, one run each): 73,954 → 74,263 instantiations (+309), check time 0.70 s → 0.69 s.

### DIA-13-7: libSQL driver

[ADR 0017](adr/0017-libsql-target.md) slice 5 (Decisions 5 and 7).

- `@uncutsql/libsql-driver` exports `executor = sqliteExecutor(libsqlProfile)` (wrapped to refuse remote targets and to report `LibsqlExecutionError`), `applyMigrations`, `rollbackMigration` and `LibsqlExecutionError`. Profile, splitter and rules: [development notes](../libs/libsql-driver/DEVELOPMENT.md#profile).
- The script runner splits with `sqlite3_complete`'s states over `skipSqliteTrivia`, classifies statements by keywords with `script.ts`'s rules and messages, and re-reads the history tip before `COMMIT`. The keyword check has no schema-qualified-name rule; `ATTACH` is refused, so only `main` and `temp` exist.
- Two `libsql` 0.5.29 behaviors shaped the connector: object rows carry an enumerable `_metadata` field (rows are read `raw` and keyed by column), and `close()` keeps a connection with uncollected statements open with its locks (an open transaction is rolled back before closing).
- Tests: 33 (24 native, skipped under `UNCUTSQL_LIBSQL=off`), including `migrationConformance("libSQL", …)` over SQLite's 9 schemas plus RANDOM ROWID and vector fixtures, and the rebuild acceptance on libSQL 0.9.30.

**Type cost** (`libs/libsql-driver`, new package, `tsc --noEmit -p tsconfig.json --extendedDiagnostics`, src and tests, one run): 76,167 instantiations.

### DIA-13-8: CLI, demo and closure

[ADR 0017](adr/0017-libsql-target.md) slice 6.

- **CLI.** `libs/cli/src/official-plugins.json` lists `@uncutsql/libsql` with `@uncutsql/libsql-driver` (7th entry); `plugins.test.ts` covers both prompts and that the CLI depends on no libSQL package or `libsql`. The CLI gains no code path.
- **Coexistence.** `apps/demo/tests/coexistence.test.ts` imports `@uncutsql/libsql` after SQLite's baseline is taken; libSQL's subject is SQLite's 9 schemas plus a `RANDOM ROWID` and a vector fixture. SQLite's outputs stay byte-identical, interleaved with all six dialects in both orders, and the libSQL grammars are independent of SQLite's.
- **Demo.** `apps/demo/tests/libsql.test.ts` (devDependencies `@uncutsql/libsql`, `@uncutsql/libsql-driver`; skipped under `UNCUTSQL_LIBSQL=off`) runs the CLI on a libSQL file in a temporary directory: `generate`, `apply`, the rebuild of `parent` (`NOT NULL` column) and of the vector-indexed `item` (`RANDOM ROWID`) with rows, the vector index and the cascading link kept, two `down` and an `up`, and `codegen` with `--check` (the `F32_BLOB(3)` column is `Uint8Array | null`). About 5 s.
- **Closure greps** (2026-12-01):
  - `rg -il 'libsql|turso' libs/sqlite libs/sqlite-driver --glob '!node_modules'` (covers `src/` and `tests/`): empty.
  - `rg -i libsql libs/core/src`: empty.
  - `rg -i 'libsql|turso' libs/cli/package.json`: empty.

**Tests.** `libs/cli`: 54 passing. `apps/demo`: 74 passing.
