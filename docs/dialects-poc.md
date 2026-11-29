# DIA-02 rule composition proof of concept — notes

Notes for the DIA-02 change in [ADR 0002](adr-0002-multi-dialect-grammar-composition.md). The go/no-go criteria are in that ADR's "DIA-02 go/no-go criteria" section. This file records the measurements taken before the change so the after-change figures can be compared on the same machine.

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
