# Dialect performance baseline (DIA-01)

Reference numbers for the SQLite parser, formatter, semantic lowering and language service, recorded before any grammar refactor. Later dialect milestones re-run the same command and compare against this table.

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

Iterations: each demo row has 5 warm-up calls and 30 timed calls. Each synthetic row has 3 timed calls and no dedicated warm-up, because one parse takes over a minute at baseline. By the time synthetic sampling starts, the demo rows have already warmed the JIT, and the correctness checks have run each synthetic code path at least once. Each sample times one call with `performance.now()`. Median and p95 use the nearest-rank method, so with 3 samples p95 is the slowest sample. Throughput columns are derived from the median.

## Environment

- Commit: `97481a0` plus the uncommitted benchmark files of this task (no library changes)
- Node: v24.22.3
- OS: darwin 25.6.0 arm64 (macOS)
- CPU: Apple M1 Pro, 10 logical cores
- Date: 2026-11-29

## Results

| Document                                       |  Bytes | Stmts | Operation                             | Median ms |     p95 ms | KB/s (median) | Stmts/s (median) |
| ---------------------------------------------- | -----: | ----: | ------------------------------------- | --------: | ---------: | ------------: | ---------------: |
| codegen/schema/accounts.uncut.sql              |    145 |     1 | parse                                 |     2.446 |      9.031 |          59.3 |              409 |
| codegen/schema/accounts.uncut.sql              |    145 |     1 | format (encode)                       |     0.343 |      0.451 |         423.4 |             2920 |
| codegen/schema/accounts.uncut.sql              |    145 |     1 | toDatabaseSchema                      |     0.453 |      1.011 |         320.2 |             2209 |
| codegen/schema/accounts.uncut.sql              |    145 |     1 | analyzeSchema (diagnostics + outline) |     1.921 |      2.623 |          75.5 |              521 |
| codegen/schema/orders.uncut.sql                |    308 |     2 | parse                                 |     3.782 |     14.972 |          81.4 |              529 |
| codegen/schema/orders.uncut.sql                |    308 |     2 | format (encode)                       |     0.423 |      0.842 |         728.5 |             4730 |
| codegen/schema/orders.uncut.sql                |    308 |     2 | toDatabaseSchema                      |     2.289 |      6.624 |         134.6 |              874 |
| codegen/schema/orders.uncut.sql                |    308 |     2 | analyzeSchema (diagnostics + outline) |     3.959 |      4.592 |          77.8 |              505 |
| multipart/schema/blog/posts.uncut.sql          |    168 |     1 | parse                                 |     2.379 |      3.043 |          70.6 |              420 |
| multipart/schema/blog/posts.uncut.sql          |    168 |     1 | format (encode)                       |     0.376 |      0.463 |         446.9 |             2660 |
| multipart/schema/blog/posts.uncut.sql          |    168 |     1 | toDatabaseSchema                      |     0.394 |      0.501 |         426.8 |             2540 |
| multipart/schema/blog/posts.uncut.sql          |    168 |     1 | analyzeSchema (diagnostics + outline) |     2.602 |      3.085 |          64.6 |              384 |
| multipart/schema/users.uncut.sql               |    169 |     1 | parse                                 |     4.496 |      7.889 |          37.6 |              222 |
| multipart/schema/users.uncut.sql               |    169 |     1 | format (encode)                       |     0.335 |      0.737 |         505.0 |             2988 |
| multipart/schema/users.uncut.sql               |    169 |     1 | toDatabaseSchema                      |     0.336 |      0.513 |         503.6 |             2980 |
| multipart/schema/users.uncut.sql               |    169 |     1 | analyzeSchema (diagnostics + outline) |     4.446 |      9.302 |          38.0 |              225 |
| schema-expand.sql                              |    645 |     4 | parse                                 |    12.307 |     18.142 |          52.4 |              325 |
| schema-expand.sql                              |    645 |     4 | format (encode)                       |     0.888 |      1.086 |         726.0 |             4502 |
| schema-expand.sql                              |    645 |     4 | toDatabaseSchema                      |     5.389 |      9.829 |         119.7 |              742 |
| schema-expand.sql                              |    645 |     4 | analyzeSchema (diagnostics + outline) |    12.528 |     19.104 |          51.5 |              319 |
| schema-next.sql                                |    667 |     4 | parse                                 |    14.201 |     21.090 |          47.0 |              282 |
| schema-next.sql                                |    667 |     4 | format (encode)                       |     0.896 |      0.970 |         744.1 |             4462 |
| schema-next.sql                                |    667 |     4 | toDatabaseSchema                      |     5.431 |     12.835 |         122.8 |              736 |
| schema-next.sql                                |    667 |     4 | analyzeSchema (diagnostics + outline) |    14.663 |     21.095 |          45.5 |              273 |
| schema-renamed.sql                             |    721 |     4 | parse                                 |    14.572 |     21.645 |          49.5 |              274 |
| schema-renamed.sql                             |    721 |     4 | format (encode)                       |     0.936 |      1.306 |         770.6 |             4275 |
| schema-renamed.sql                             |    721 |     4 | toDatabaseSchema                      |     5.275 |      9.124 |         136.7 |              758 |
| schema-renamed.sql                             |    721 |     4 | analyzeSchema (diagnostics + outline) |    17.025 |     58.269 |          42.4 |              235 |
| schema.sql                                     |    391 |     2 | parse                                 |     7.221 |     12.720 |          54.1 |              277 |
| schema.sql                                     |    391 |     2 | format (encode)                       |     0.688 |      0.810 |         568.1 |             2906 |
| schema.sql                                     |    391 |     2 | toDatabaseSchema                      |     0.706 |      0.744 |         553.9 |             2833 |
| schema.sql                                     |    391 |     2 | analyzeSchema (diagnostics + outline) |     7.483 |     12.252 |          52.2 |              267 |
| synthetic (200 tables)                         | 257203 |   766 | parse                                 | 93901.056 | 113127.061 |           2.7 |                8 |
| synthetic (200 tables)                         | 257203 |   766 | format (encode)                       |   518.107 |    573.562 |         496.4 |             1478 |
| synthetic (200 tables)                         | 257203 |   766 | toDatabaseSchema                      |  3134.998 |   3261.372 |          82.0 |              244 |
| synthetic (200 tables)                         | 257203 |   766 | analyzeSchema (diagnostics + outline) | 78020.183 |  83067.649 |           3.3 |               10 |
| synthetic (200 tables) + trailing syntax error | 257249 |   767 | analyzeSchema (diagnostics + outline) | 72349.889 |  74275.869 |           3.6 |               11 |

The full run took about 20 minutes, almost all of it on the synthetic parse and `analyzeSchema` rows.

### Parse scaling (supplementary, single sample)

Parse time grows superlinearly with document size: each doubling costs about 3–4× more. These rows come from `--tables N --synthetic-runs 1 --synthetic-warmup 0` on the same machine and commit, one sample each:

| Tables |   Bytes | Stmts |             Parse ms | KB/s |
| -----: | ------: | ----: | -------------------: | ---: |
|      4 |   4,396 |    15 |                  136 | 32.3 |
|     10 |  12,137 |    38 |                  481 | 25.3 |
|     25 |  31,527 |    96 |                1,732 | 18.2 |
|     50 |  63,373 |   191 |                5,583 | 11.4 |
|    200 | 257,203 |   766 | 93,901 (median of 3) |  2.7 |

## Observations

- Parsing dominates. Encoding runs at about 0.5–0.8 MB/s, while parsing small documents is roughly 10× slower (40–80 KB/s). Parsing is also superlinear, so large documents get disproportionately slow.
- `analyzeSchema` latency is essentially parse latency. Building symbols and references adds little, and a syntax error near the end of the document saves almost nothing, because the parser still has to read up to the error.
- For the language service, schemas of a few kilobytes stay within interactive latency (under 20 ms median for the demo files). Tens of kilobytes already take seconds.
- These numbers describe the current implementation and are not a target. A grammar refactor should not make them worse, and the superlinear parse is worth investigating separately.
