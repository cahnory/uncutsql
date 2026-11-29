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

## After DIA-02-2 (types only)

Expression and query AST types made generic in their expression type (`Self`, defaulting to the SQLite `Expression`); codecs unchanged. Same machine and command as the pre-change measurements (`npx tsc --noEmit -p tsconfig.json --extendedDiagnostics` from `libs/sqlite`). The figures include the new compile-only checks in `libs/sqlite/tests/types.typecheck.ts`.

| Metric         | Value  | Change vs. pre-change |
| -------------- | ------ | --------------------- |
| Types          | 33,644 | +786 (+2.4 %)         |
| Instantiations | 63,988 | +1,297 (+2.1 %)       |
| Check time     | 0.75 s | unchanged             |
| Total time     | 1.71 s | +0.02 s               |
