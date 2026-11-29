# Dialect performance baseline (DIA-01)

Reference numbers for the SQLite parser, formatter, semantic lowering and language service, recorded before any grammar refactor (DIA-02 onward). Later dialect milestones re-run the same command and compare against this table.

## Method

Command (from the repository root):

```sh
pnpm bench:dialects
# equivalent to the recorded defaults:
node scripts/bench/dialect-baseline.ts --runs 30 --warmup 5 --tables 200 --synthetic-runs 3 --synthetic-warmup 0
```

The script lives in `scripts/bench/dialect-baseline.ts`. It runs directly on Node 24 and uses only workspace sources and Node built-ins (`node:perf_hooks`). It is not part of `pnpm check`. Progress lines go to stderr. The report (environment plus a markdown table) goes to stdout.

Operations measured on each document:

| Operation                             | Entry point                                                                                                                                                                                                                        |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| parse                                 | `Effect.runSync(schema.decode(source))` (`libs/sqlite/src/schema.ts`)                                                                                                                                                              |
| format (encode)                       | `Effect.runSync(schema.encode(statements))` on the parsed statements                                                                                                                                                               |
| toDatabaseSchema                      | `toDatabaseSchema(statements)` (`libs/sqlite/src/database.ts`), the semantic lowering consumed by diff and codegen                                                                                                                 |
| analyzeSchema (diagnostics + outline) | `analyzeSchema(source)` (`libs/sqlite/src/language-service.ts`). The VS Code extension (`apps/vscode/src/extension.ts`) computes diagnostics and document symbols (Outline) from this single call, so one measurement covers both. |

The synthetic schema is also measured with one invalid statement appended, which exercises the diagnostics failure path.

Before timing, each document passes three correctness checks: formatting is stable (`format(parse(format(x))) === format(x)`), lowering succeeds, and `analyzeSchema` reports no diagnostics (exactly one for the broken variant).

Inputs:

- **Demo schemas**: every `apps/demo/examples/**/*.sql` file (8 files, 145–721 bytes).
- **Synthetic schema**: generated in memory with no randomness, so every choice derives from the table index. For `--tables N`, table `t` has:
  - `id INTEGER PRIMARY KEY AUTOINCREMENT`;
  - `code` with `NOT NULL UNIQUE COLLATE NOCASE CHECK (... BETWEEN ...)`;
  - `status` with `DEFAULT` and `CHECK ... IN (...)`;
  - `created_at` with an expression default;
  - 4–8 attribute columns cycling through `INTEGER, TEXT, REAL, BLOB, NUMERIC, VARCHAR(255), DECIMAL(10, 2), BOOLEAN`, using only strict type names on `STRICT` tables (every 4th table);
  - a column `REFERENCES` to table `t-1` with `ON DELETE CASCADE`;
  - a named table-level `FOREIGN KEY` with actions, a composite `UNIQUE` and a table `CHECK`.

  Each table also gets a unique or plain index and a partial index. Every even table gets a view with column names, a `CASE` expression, a scalar subquery, an `IN (SELECT ...)` subquery, `ORDER BY` and `LIMIT`. Every third table gets an `AFTER UPDATE OF ... FOR EACH ROW WHEN` trigger with `UPDATE` and `DELETE` actions.

  At the default 200 tables this is **766 statements, 257,203 bytes**. The script prints these figures and checks the statement count against the generator.

Iterations: each demo row has 5 warm-up calls and 30 timed calls. Each synthetic row has 3 timed calls and no dedicated warm-up. These counts date from the first baseline, when one parse took over a minute, and are kept so later runs stay comparable. By the time synthetic sampling starts, the demo rows have already warmed the JIT, and the correctness checks have run each synthetic code path at least once. Each sample times one call with `performance.now()`. Median and p95 use the nearest-rank method, so with 3 samples p95 is the slowest sample. Throughput columns are derived from the median.

## Environment

- Commit: `7ff3186` (the last commit before the DIA-02 grammar changes) with the `ParseError` fix from `b87a5a1` applied
- Node: v24.22.3
- OS: darwin 25.6.0 arm64 (macOS)
- CPU: Apple M1 Pro, 10 logical cores
- Date: 2026-11-29

## Results

| Document                                       |  Bytes | Stmts | Operation                             | Median ms |   p95 ms | KB/s (median) | Stmts/s (median) |
| ---------------------------------------------- | -----: | ----: | ------------------------------------- | --------: | -------: | ------------: | ---------------: |
| codegen/schema/accounts.uncut.sql              |    145 |     1 | parse                                 |     1.082 |    4.283 |         134.1 |              925 |
| codegen/schema/accounts.uncut.sql              |    145 |     1 | format (encode)                       |     0.207 |    0.274 |         699.6 |             4825 |
| codegen/schema/accounts.uncut.sql              |    145 |     1 | toDatabaseSchema                      |     0.218 |    0.291 |         664.9 |             4585 |
| codegen/schema/accounts.uncut.sql              |    145 |     1 | analyzeSchema (diagnostics + outline) |     0.764 |    3.734 |         189.8 |             1309 |
| codegen/schema/orders.uncut.sql                |    308 |     2 | parse                                 |     1.760 |    7.673 |         175.0 |             1136 |
| codegen/schema/orders.uncut.sql                |    308 |     2 | format (encode)                       |     0.253 |    0.488 |        1219.2 |             7917 |
| codegen/schema/orders.uncut.sql                |    308 |     2 | toDatabaseSchema                      |     1.330 |    2.828 |         231.5 |             1504 |
| codegen/schema/orders.uncut.sql                |    308 |     2 | analyzeSchema (diagnostics + outline) |     1.405 |    5.602 |         219.2 |             1423 |
| multipart/schema/blog/posts.uncut.sql          |    168 |     1 | parse                                 |     0.908 |    1.133 |         185.0 |             1101 |
| multipart/schema/blog/posts.uncut.sql          |    168 |     1 | format (encode)                       |     0.162 |    0.208 |        1037.8 |             6178 |
| multipart/schema/blog/posts.uncut.sql          |    168 |     1 | toDatabaseSchema                      |     0.199 |    0.425 |         844.9 |             5029 |
| multipart/schema/blog/posts.uncut.sql          |    168 |     1 | analyzeSchema (diagnostics + outline) |     0.886 |    1.089 |         189.7 |             1129 |
| multipart/schema/users.uncut.sql               |    169 |     1 | parse                                 |     1.767 |    6.086 |          95.6 |              566 |
| multipart/schema/users.uncut.sql               |    169 |     1 | format (encode)                       |     0.161 |    0.186 |        1051.9 |             6224 |
| multipart/schema/users.uncut.sql               |    169 |     1 | toDatabaseSchema                      |     0.178 |    0.201 |         950.1 |             5622 |
| multipart/schema/users.uncut.sql               |    169 |     1 | analyzeSchema (diagnostics + outline) |     1.804 |    6.549 |          93.7 |              554 |
| schema-expand.sql                              |    645 |     4 | parse                                 |     4.647 |   13.467 |         138.8 |              861 |
| schema-expand.sql                              |    645 |     4 | format (encode)                       |     0.406 |    0.617 |        1589.5 |             9857 |
| schema-expand.sql                              |    645 |     4 | toDatabaseSchema                      |     2.434 |    6.506 |         265.0 |             1643 |
| schema-expand.sql                              |    645 |     4 | analyzeSchema (diagnostics + outline) |     4.715 |   15.170 |         136.8 |              848 |
| schema-next.sql                                |    667 |     4 | parse                                 |     5.514 |   15.415 |         121.0 |              725 |
| schema-next.sql                                |    667 |     4 | format (encode)                       |     0.497 |    0.663 |        1340.8 |             8041 |
| schema-next.sql                                |    667 |     4 | toDatabaseSchema                      |     2.699 |    5.955 |         247.2 |             1482 |
| schema-next.sql                                |    667 |     4 | analyzeSchema (diagnostics + outline) |     5.640 |   12.348 |         118.3 |              709 |
| schema-renamed.sql                             |    721 |     4 | parse                                 |     5.610 |   10.337 |         128.5 |              713 |
| schema-renamed.sql                             |    721 |     4 | format (encode)                       |     0.487 |    0.572 |        1480.7 |             8215 |
| schema-renamed.sql                             |    721 |     4 | toDatabaseSchema                      |     2.538 |    7.798 |         284.0 |             1576 |
| schema-renamed.sql                             |    721 |     4 | analyzeSchema (diagnostics + outline) |     5.841 |   14.333 |         123.4 |              685 |
| schema.sql                                     |    391 |     2 | parse                                 |     2.852 |    6.068 |         137.1 |              701 |
| schema.sql                                     |    391 |     2 | format (encode)                       |     0.335 |    0.369 |        1168.6 |             5978 |
| schema.sql                                     |    391 |     2 | toDatabaseSchema                      |     0.351 |    0.401 |        1115.2 |             5704 |
| schema.sql                                     |    391 |     2 | analyzeSchema (diagnostics + outline) |     2.799 |    6.524 |         139.7 |              714 |
| synthetic (200 tables)                         | 257203 |   766 | parse                                 |  2936.923 | 3029.141 |          87.6 |              261 |
| synthetic (200 tables)                         | 257203 |   766 | format (encode)                       |   176.181 |  181.764 |        1459.9 |             4348 |
| synthetic (200 tables)                         | 257203 |   766 | toDatabaseSchema                      |  1124.429 | 1209.598 |         228.7 |              681 |
| synthetic (200 tables)                         | 257203 |   766 | analyzeSchema (diagnostics + outline) |  2961.792 | 2987.879 |          86.8 |              259 |
| synthetic (200 tables) + trailing syntax error | 257249 |   767 | analyzeSchema (diagnostics + outline) |  3058.208 | 3265.263 |          84.1 |              251 |

The full run takes about 40 seconds.

### Parse scaling (supplementary)

Parse time grows linearly with document size: throughput stays between about 77 and 88 KB/s from 4 to 200 tables. These rows come from `--runs 5 --warmup 2 --tables N --synthetic-runs 3 --synthetic-warmup 0` on the same machine and tree. The 200-table row is from the full run above.

| Tables |   Bytes | Stmts |            Parse ms | KB/s |
| -----: | ------: | ----: | ------------------: | ---: |
|      4 |   4,396 |    15 |                  57 | 76.5 |
|     10 |  12,086 |    38 |                 142 | 85.3 |
|     25 |  31,527 |    96 |                 391 | 80.6 |
|     50 |  63,373 |   191 |                 761 | 83.3 |
|    100 | 127,700 |   383 |               1,527 | 83.7 |
|    200 | 257,203 |   766 | 2,937 (median of 3) | 87.6 |

## Observations

- Parsing dominates. Encoding runs at about 0.7–1.6 MB/s, while parsing runs at about 80–190 KB/s, so parsing is roughly 10× slower.
- `analyzeSchema` latency is essentially parse latency. Building symbols and references adds little, and a syntax error near the end of the document saves almost nothing, because the parser still has to read up to the error.
- For the language service, the demo files stay under 6 ms median. A 30 KB schema takes about 0.4 s and the 257 KB schema about 3 s.
- These numbers describe the current implementation and are not a target. A grammar refactor should not make them worse.

## History

The first baseline was recorded at `97481a0`. It found that parsing was superlinear, with each doubling of the document costing 3–4× more: the 200-table parse took 93,901 ms (2.7 KB/s) and `analyzeSchema` 78,020 ms. A profile showed two causes in `libs/codec/src/model.ts`, both paid for every error that backtracking creates and discards:

- each `ParseError` computed its line and column by splitting the whole source prefix, which made parsing quadratic;
- each `ParseError` extended Effect's error class, so it captured a stack trace.

`b87a5a1` made `ParseError` a plain class with line, column and `found` computed on first access. The baseline above was re-measured with that fix on the pre-DIA-02 tree, so later milestones compare like for like. Earlier measurements of DIA-02 work in [dialects-poc.md](dialects-poc.md) predate the fix.
