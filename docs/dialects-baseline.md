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

- **Demo schemas**: every `apps/demo/examples/**/*.sql` file outside the `codegen-<dialect>` examples (8 files, 145–721 bytes).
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

## PostgreSQL language service (DIA-09)

Reference numbers for `@uncutsql/postgresql`, recorded when its language service was added (DIA-09-6). Later milestones compare against this table.

The same script measures PostgreSQL rows after the SQLite ones, through the dialect record (`dialect.parse`, `dialect.format`, `dialect.toDatabaseSchema`) and `languageService.analyze` (`libs/postgresql/src/language-service.ts`), with the same correctness checks. They use the demo iteration counts (5 warm-up + 30 samples), and `--tables`/`--synthetic-runs` do not affect them.

Inputs:

- **Fixtures**: every `libs/postgresql/tests/fixtures/schema/valid/*.sql` file. The extension-host fixture is not used: its files reference other files and a missing table, so they do not lower one by one.
- **Synthetic PostgreSQL schema** (`--postgresql-tables N`, default 25), deterministic: `CREATE SCHEMA app`, then for table `t` a table in `public` (even `t`) or `app` (odd `t`), quoted as `"Table_t"` every 5th table, with `id integer PRIMARY KEY`, `code` with `NOT NULL UNIQUE CHECK (... BETWEEN ...)`, `status` with `DEFAULT` and `CHECK ... IN (...)`, a `CURRENT_TIMESTAMP` default, 3–6 attribute columns, a column `REFERENCES` to table `t-1`, a named table `FOREIGN KEY` to table `t/2` and a composite `UNIQUE`; one index per table, and a view with a column list, `CASE`, `ORDER BY` and `LIMIT` every 3rd table. At 25 tables this is **60 statements, 19,709 bytes**. It is also measured with one invalid statement appended.

Command: `node scripts/bench/dialect-baseline.ts --tables 2 --synthetic-runs 1` (the SQLite synthetic rows are reduced so the run takes seconds; the PostgreSQL rows are at their defaults). Environment: commit `9c4a95e` with the DIA-09-6 changes, Node v24.22.3, darwin 25.6.0 arm64, Apple M1 Pro (10 logical cores), 2026-11-30.

| Document                                      | Bytes | Stmts | Operation               | Median ms | p95 ms | KB/s (median) | Stmts/s (median) |
| --------------------------------------------- | ----: | ----: | ----------------------- | --------: | -----: | ------------: | ---------------: |
| column-constraints.sql                        |   886 |     2 | parse                   |     2.367 |  4.742 |         374.3 |              845 |
| column-constraints.sql                        |   886 |     2 | format (encode)         |     0.133 |  0.164 |        6663.7 |            15042 |
| column-constraints.sql                        |   886 |     2 | toDatabaseSchema        |     0.045 |  0.057 |       19743.7 |            44568 |
| column-constraints.sql                        |   886 |     2 | languageService.analyze |     2.158 |  4.075 |         410.6 |              927 |
| columns.sql                                   |   478 |     4 | parse                   |     1.111 |  1.318 |         430.4 |             3601 |
| columns.sql                                   |   478 |     4 | format (encode)         |     0.046 |  0.068 |       10288.9 |            86099 |
| columns.sql                                   |   478 |     4 | toDatabaseSchema        |     0.025 |  0.035 |       19216.1 |           160804 |
| columns.sql                                   |   478 |     4 | languageService.analyze |     1.165 |  1.331 |         410.4 |             3434 |
| create-schema.sql                             |   133 |     3 | parse                   |     0.046 |  0.073 |        2875.7 |            64865 |
| create-schema.sql                             |   133 |     3 | format (encode)         |     0.004 |  0.005 |       32904.5 |           742207 |
| create-schema.sql                             |   133 |     3 | toDatabaseSchema        |     0.004 |  0.007 |       31606.5 |           712928 |
| create-schema.sql                             |   133 |     3 | languageService.analyze |     0.049 |  0.055 |        2709.6 |            61120 |
| default-expressions.sql                       |   454 |     1 | parse                   |     2.041 |  4.237 |         222.5 |              490 |
| default-expressions.sql                       |   454 |     1 | format (encode)         |     0.061 |  0.076 |        7382.1 |            16260 |
| default-expressions.sql                       |   454 |     1 | toDatabaseSchema        |     0.017 |  0.024 |       27308.3 |            60150 |
| default-expressions.sql                       |   454 |     1 | languageService.analyze |     2.037 |  4.116 |         222.9 |              491 |
| empty-statements.sql                          |   157 |     2 | parse                   |     0.072 |  0.100 |        2189.4 |            27891 |
| empty-statements.sql                          |   157 |     2 | format (encode)         |     0.005 |  0.006 |       30145.9 |           384025 |
| empty-statements.sql                          |   157 |     2 | toDatabaseSchema        |     0.005 |  0.006 |       30145.9 |           384025 |
| empty-statements.sql                          |   157 |     2 | languageService.analyze |     0.074 |  0.080 |        2110.9 |            26891 |
| generated.sql                                 |   341 |     1 | parse                   |     1.252 |  1.805 |         272.3 |              799 |
| generated.sql                                 |   341 |     1 | format (encode)         |     0.032 |  0.041 |       10559.9 |            30967 |
| generated.sql                                 |   341 |     1 | toDatabaseSchema        |     0.008 |  0.022 |       40117.6 |           117647 |
| generated.sql                                 |   341 |     1 | languageService.analyze |     1.225 |  1.584 |         278.5 |              817 |
| identity.sql                                  |   353 |     1 | parse                   |     0.579 |  0.619 |         610.0 |             1728 |
| identity.sql                                  |   353 |     1 | format (encode)         |     0.022 |  0.028 |       15954.8 |            45198 |
| identity.sql                                  |   353 |     1 | toDatabaseSchema        |     0.008 |  0.009 |       46041.5 |           130429 |
| identity.sql                                  |   353 |     1 | languageService.analyze |     0.588 |  0.837 |         600.8 |             1702 |
| index-expressions.sql                         |   642 |     6 | parse                   |     2.632 |  4.557 |         243.9 |             2279 |
| index-expressions.sql                         |   642 |     6 | format (encode)         |     0.079 |  0.094 |        8130.8 |            75989 |
| index-expressions.sql                         |   642 |     6 | toDatabaseSchema        |     0.021 |  0.027 |       30451.1 |           284589 |
| index-expressions.sql                         |   642 |     6 | languageService.analyze |     2.666 |  4.665 |         240.8 |             2250 |
| indexes.sql                                   |   653 |     8 | parse                   |     1.579 |  2.033 |         413.5 |             5066 |
| indexes.sql                                   |   653 |     8 | format (encode)         |     0.048 |  0.058 |       13521.9 |           165659 |
| indexes.sql                                   |   653 |     8 | toDatabaseSchema        |     0.021 |  0.025 |       31853.7 |           390244 |
| indexes.sql                                   |   653 |     8 | languageService.analyze |     1.633 |  3.710 |         399.8 |             4898 |
| table-constraints.sql                         |   983 |     3 | parse                   |     1.879 |  4.751 |         523.2 |             1597 |
| table-constraints.sql                         |   983 |     3 | format (encode)         |     0.079 |  0.093 |       12423.4 |            37915 |
| table-constraints.sql                         |   983 |     3 | toDatabaseSchema        |     0.027 |  0.036 |       36632.6 |           111798 |
| table-constraints.sql                         |   983 |     3 | languageService.analyze |     1.797 |  4.112 |         547.1 |             1670 |
| views.sql                                     |  1288 |    10 | parse                   |     3.790 |  5.889 |         339.8 |             2638 |
| views.sql                                     |  1288 |    10 | format (encode)         |     0.178 |  0.199 |        7227.5 |            56114 |
| views.sql                                     |  1288 |    10 | toDatabaseSchema        |     0.029 |  0.033 |       44096.0 |           342360 |
| views.sql                                     |  1288 |    10 | languageService.analyze |     3.814 |  5.763 |         337.7 |             2622 |
| synthetic (25 tables)                         | 19709 |    60 | parse                   |    66.840 | 81.085 |         294.9 |              898 |
| synthetic (25 tables)                         | 19709 |    60 | format (encode)         |     2.146 |  5.057 |        9186.0 |            27965 |
| synthetic (25 tables)                         | 19709 |    60 | toDatabaseSchema        |     0.421 |  0.511 |       46800.8 |           142476 |
| synthetic (25 tables)                         | 19709 |    60 | languageService.analyze |    67.374 | 82.754 |         292.5 |              891 |
| synthetic (25 tables) + trailing syntax error | 19755 |    61 | languageService.analyze |    66.186 | 82.663 |         298.5 |              922 |

As with SQLite, `analyze` costs about one parse: symbols, keys and references add under 1 ms on the 25-table schema. Every fixture stays under 4 ms median and the 20 KB synthetic schema takes about 67 ms. PostgreSQL parsing runs at about 220–600 KB/s on documents of a few hundred bytes or more, against about 80–190 KB/s for SQLite in the table above.

## Completion (EA-03)

`languageService.complete(document, document.length)` at every SQLite site of [ADR 0025](adr/0025-language-service-completion.md) Decision 5, on two documents: the partial statement alone, and the synthetic schema (200 tables) followed by it. Table sites cut the last synthetic table statement after the site's opening text; index sites use a one-line `CREATE INDEX`. Each document has 5 warm-up and 30 timed calls, and every call checks the expected kind. D1 uses the same service.

Command: `pnpm bench:dialects`. Environment: commit `0128197` with the EA-03-2 bench changes, Node v24.22.3, darwin 25.6.0 arm64, Apple M1 Pro (10 logical cores), 2026-12-02.

| Site (SQLite)              | Expected | Alone median ms | Alone p95 ms | Synthetic median ms | Synthetic p95 ms | Ratio |
| -------------------------- | -------- | --------------: | -----------: | ------------------: | ---------------: | ----: |
| REFERENCES table           | table    |           3.770 |        6.363 |               3.561 |            6.293 |  0.94 |
| REFERENCES columns         | column   |           6.772 |        9.640 |               6.847 |            9.775 |  1.01 |
| PRIMARY KEY/UNIQUE columns | column   |           7.726 |       10.504 |               8.796 |           24.020 |  1.14 |
| FOREIGN KEY columns        | column   |          20.058 |       22.667 |              20.092 |           23.062 |  1.00 |
| CREATE INDEX target        | table    |           0.291 |        0.344 |               0.300 |            0.385 |  1.03 |
| CREATE INDEX columns       | column   |           0.135 |        0.147 |               0.141 |            0.196 |  1.04 |

Budget at every site: median ≤ 30 ms, p95 ≤ 60 ms, and synthetic median ≤ 1.5 × statement-alone median (Ratio). All sites meet it. `FOREIGN KEY` columns is the slowest because the closers fail before its tail is probed.

## Completion (EA-04)

The same measurement for `@uncutsql/postgresql` at every PostgreSQL site of Decision 5. The synthetic document is the 25-table PostgreSQL schema followed by the statement. Table sites and `CREATE TABLE` column sites cut the last synthetic table statement; index and `ALTER` sites use a one-line statement. Every call checks the expected kind and `qualify` (set at the three table sites, all unqualified).

Command: `pnpm bench:dialects`. Environment: commit `7387db6` with the EA-04-2 bench changes, Node v24.22.3, darwin 25.6.0 arm64, Apple M1 Pro (10 logical cores), 2026-12-02.

| Site (PostgreSQL)                   | Expected | Alone median ms | Alone p95 ms | Synthetic median ms | Synthetic p95 ms | Ratio |
| ----------------------------------- | -------- | --------------: | -----------: | ------------------: | ---------------: | ----: |
| REFERENCES table                    | table    |           1.813 |        4.473 |               1.721 |            4.332 |  0.95 |
| REFERENCES columns                  | column   |           3.335 |        6.527 |               3.303 |            6.269 |  0.99 |
| PRIMARY KEY/UNIQUE columns          | column   |           3.910 |        6.495 |               3.900 |            6.452 |  1.00 |
| CREATE TABLE FOREIGN KEY columns    | column   |           9.027 |       11.840 |              10.284 |           13.263 |  1.14 |
| ALTER TABLE ADD FOREIGN KEY columns | column   |           0.434 |        0.556 |               0.431 |            0.598 |  0.99 |
| ALTER TABLE ADD PRIMARY KEY columns | column   |           0.081 |        0.228 |               0.085 |            0.108 |  1.04 |
| CREATE INDEX target                 | table    |           0.258 |        0.341 |               0.263 |            0.368 |  1.02 |
| CREATE INDEX columns                | column   |           0.153 |        0.214 |               0.162 |            0.232 |  1.05 |
| ALTER TABLE target                  | table    |           0.242 |        0.493 |               0.217 |            0.411 |  0.90 |
| ALTER COLUMN                        | column   |           0.130 |        0.182 |               0.127 |            0.154 |  0.97 |

All sites meet the EA-03 budget (median ≤ 30 ms, p95 ≤ 60 ms, Ratio ≤ 1.5).

## Parser algorithm pass (2026-12-10)

Command: `pnpm bench:dialects` before and after, same machine and settings. Before: commit `867c036` (the bench change below only). After: the four commits that follow it. The PostgreSQL synthetic `languageService.analyze` row of the full run was noisy (p95 162 ms), so its median comes from two shorter runs (`--tables 2 --synthetic-runs 1`).

A CPU profile showed that the Effect runtime took 36–40% of parse time and that this cost scales with the number of `decode` calls, not with Effect itself. SQLite made 13.4 calls per byte and PostgreSQL 7.3, about two thirds of them failing: keywords tried against the wrong token, trivia skipped again at the same offset, operators re-read at every precedence level, and errors merged into new objects only to be discarded. Effect, the `Codec` type and the grammars stayed as they were; each change only removes repeated work.

1. Trivia is written once per dialect as a `TriviaStep`; `lexeme` calls it directly instead of decoding the trivia codec.
2. `firstContinuation` remembers which operator continuation applied first at the last position, so a level that returns because the operator is too loose for it does not make the enclosing level scan every continuation again. SQLite, PostgreSQL and the shared engine use it.
3. A codec may state its refusal, the error its decode certainly fails with at a position. Token leaves (`keywordToken`, `exactToken`, quoted names) derive decode and refusal from one check, wrappers forward it, and choices skip a refused member while still merging its error. Keywords compare ASCII letters without copying the source.
4. A merged `ParseError` builds its expected forms on first read.

| Document                                       | Operation               | Before ms | After ms |                                             Change |
| ---------------------------------------------- | ----------------------- | --------: | -------: | -------------------------------------------------: |
| synthetic SQLite (200 tables, 257 KB)          | parse                   |     1,733 |      863 |                                               −50% |
| synthetic SQLite (200 tables, 257 KB)          | analyzeSchema           |     2,124 |    1,384 |                                               −35% |
| synthetic SQLite (200 tables) + trailing error | analyzeSchema           |     1,392 |      891 |                                               −36% |
| synthetic SQLite (200 tables, 257 KB)          | toDatabaseSchema        |       529 |      398 |                                               −25% |
| SQLite demo schemas                            | parse                   |   0.6–3.2 |  0.4–3.5 | −23 to −42% except `schema-next.sql` (+8%, 0.3 ms) |
| synthetic PostgreSQL (25 tables, 20 KB)        | parse                   |        75 |       62 |                                               −18% |
| synthetic PostgreSQL (25 tables, 20 KB)        | languageService.analyze |        88 |       73 |                                               −17% |
| PostgreSQL fixtures                            | parse                   |  0.05–7.7 | 0.04–5.3 |                                        −18 to −37% |

Encoding is unchanged. Changes 1 and 2 brought SQLite from 13.4 to 10.0 `decode` calls per byte and PostgreSQL from 7.3 to 5.3; change 3 then skips most of the remaining failed token attempts without decoding them. The 257 KB SQLite schema is analyzed in about 1.4 s instead of 2.1 s.

## Primary expression refusals (2026-12-10)

Command: `pnpm bench:dialects` on `main` at `df26262` (after the parser algorithm pass), then on the branch that follows it, back to back on the same machine.

After the algorithm pass, each operand still tried its dialect's primary forms in turn: about 10 per operand in SQLite and 11 in PostgreSQL, nine in ten failing. Expression members may now carry a refusal, and `firstPrimary`, shared by the three engines, skips a refused form while still merging its error. Every SQLite and PostgreSQL primary form refuses, and `refusalConformance` checks that each refusal matches its decoder's failure.

| Document                                       | Operation               | Before ms | After ms |     Change |
| ---------------------------------------------- | ----------------------- | --------: | -------: | ---------: |
| synthetic SQLite (200 tables, 257 KB)          | parse                   |       859 |      676 |       −21% |
| synthetic SQLite (200 tables, 257 KB)          | analyzeSchema           |     1,389 |    1,118 |       −20% |
| synthetic SQLite (200 tables) + trailing error | analyzeSchema           |       873 |      679 |       −22% |
| SQLite demo schemas                            | parse                   |  0.35–2.0 | 0.30–1.5 | −2 to −27% |
| synthetic PostgreSQL (25 tables, 20 KB)        | parse                   |        57 |       51 |       −10% |
| synthetic PostgreSQL (25 tables, 20 KB)        | languageService.analyze |        69 |       65 |        −6% |
| PostgreSQL fixtures                            | parse                   |  0.04–5.4 | 0.04–4.5 | +2 to −18% |

PostgreSQL gains less because its fixtures hold fewer expressions per byte; the fixtures that gain nothing (sequences, columns, functions) are mostly declarations.

## MySQL bounded analyze baseline (2026-12-24)

Recorded invocation: `node scripts/bench/dialect-baseline.ts` with default `--runs 30 --warmup 5 --tables 200 --synthetic-runs 3 --synthetic-warmup 0 --mysql-tables 25 --postgresql-tables 25` (canonical equivalent launcher: `pnpm bench:dialects`), exit 0 on clean HEAD `d912d9a7`, with empty `git status --short` before and after. Machine: darwin 27.3.0 arm64, Apple M5 Pro (18 logical cores), Node 24.22.2. The internal `libs/mysql/src/language-service.ts` is byte-identical to bounded analyzer commit `2a87b73d`; the run explicitly includes the seeded-replay dependency changes landed at `5675f322`. Every row uses five warm-ups plus 30 samples and runs after the legacy completion/ordering measurements. These are analyze baselines only, not `complete` measurements.

| Document                                     |  Bytes | Stmts | Median ms | p95 ms |
| -------------------------------------------- | -----: | ----: | --------: | -----: |
| `schema/valid/foreign-keys.sql`              |    414 |     2 |     0.595 |  0.649 |
| `schema/valid/qualified-names.sql`           |    258 |     3 |     0.396 |  0.489 |
| `schema/valid/indexes.sql`                   |    628 |     4 |     0.818 |  0.963 |
| `schema/valid/checks.sql`                    |    244 |     1 |     0.812 |  0.931 |
| `schema/valid/defaults.sql`                  |    589 |     1 |     1.040 |  1.191 |
| `schema/valid/generated.sql`                 |    212 |     1 |     0.838 |  0.902 |
| `schema/valid/views.sql`                     |  1,352 |     8 |     2.435 |  4.557 |
| `equivalence/column-actions.a.sql`           |    327 |     4 |     0.593 |  0.661 |
| `equivalence/key-actions.a.sql`              |    724 |    10 |     1.253 |  3.320 |
| `equivalence/rename-table.a.sql`             |     54 |     2 |     0.105 |  0.136 |
| `schema/rejected/invalid/trailing-comma.sql` |     25 |     1 |     0.066 |  0.067 |
| synthetic `synthesizeMysql(25)`              | 13,239 |    60 |    22.501 | 24.976 |

At MYF-13, each named row's median ratio must be at most 1.25 against the median of baseline commit `d912d9a7` measured on the same machine, in the same session, with the same command and inputs; this table is the record of the Apple M5 Pro, not a denominator for other machines ([rule](../libs/mysql/DEVELOPMENT.md#language-service-analyze-speed-budget-myf-01-amendment-myf-02)).

## MySQL completion (MYF-02)

`languageService.complete(document, document.length)` through the package exports, at every approved MySQL site: CREATE TABLE partials cut from the last table of the completion schema (`synthesizeMysqlCompletion(25)`, 8,166 bytes, 50 statements), and one-line CREATE INDEX and ALTER statements. 5 warm-ups and 30 timed calls per document; every call checks the expected kind and `qualify`. Excluded positions are negative controls, not timing rows.

Command: `pnpm bench:dialects` (default parameters). Environment: commit `b5ca1bf9`, Node v24.22.3, darwin 25.6.0 arm64, Apple M1 Pro (10 logical cores), 2026-12-29. Run 2 of the session's two runs (paired with the analyze comparison below); run 1 also met the limits (worst ratio 1.249).

| Site (MySQL)                                               | Expected | Qualify | Alone median ms | Alone p95 ms | Synthetic median ms | Synthetic p95 ms | Ratio |
| ---------------------------------------------------------- | -------- | ------- | --------------: | -----------: | ------------------: | ---------------: | ----: |
| create-table primary-key local first                       | column   | false   |           1.838 |        2.492 |               1.872 |            5.799 |  1.02 |
| create-table primary-key local post-comma                  | column   | false   |           1.824 |        2.270 |               1.847 |            2.298 |  1.01 |
| create-table unique local first                            | column   | false   |           1.952 |        5.900 |               2.009 |            2.130 |  1.03 |
| create-table unique local post-comma                       | column   | false   |           1.944 |        2.032 |               1.961 |            5.557 |  1.01 |
| create-table foreign-key local first                       | column   | false   |           4.855 |        8.904 |               4.828 |            8.740 |  0.99 |
| create-table foreign-key local post-comma                  | column   | false   |           5.109 |       14.834 |               4.889 |            9.554 |  0.96 |
| create-table foreign-key parent unqualified                | table    | true    |           4.882 |        9.158 |               4.871 |            8.923 |  1.00 |
| create-table foreign-key parent written app.               | table    | false   |           5.027 |        9.100 |               5.140 |            9.161 |  1.02 |
| create-table foreign-key referenced unqualified first      | column   | false   |           2.044 |        5.932 |               2.053 |            5.883 |  1.00 |
| create-table foreign-key referenced unqualified post-comma | column   | false   |           2.022 |        5.995 |               2.093 |            5.864 |  1.04 |
| create-table foreign-key referenced qualified first        | column   | false   |           2.251 |        2.499 |               2.142 |            2.311 |  0.95 |
| create-table foreign-key referenced qualified post-comma   | column   | false   |           2.132 |        2.717 |               2.120 |            2.171 |  0.99 |
| create-index target unqualified                            | table    | true    |           0.221 |        0.237 |               0.234 |            0.262 |  1.06 |
| create-index target written app.                           | table    | false   |           0.233 |        0.265 |               0.243 |            0.263 |  1.04 |
| create-index terms plain first                             | column   | false   |           0.071 |        0.075 |               0.081 |            0.093 |  1.15 |
| create-index terms plain post-comma                        | column   | false   |           0.083 |        0.092 |               0.094 |            0.105 |  1.13 |
| create-index terms unique first                            | column   | false   |           0.075 |        0.091 |               0.083 |            0.091 |  1.10 |
| create-index terms unique post-comma                       | column   | false   |           0.083 |        0.167 |               0.095 |            0.099 |  1.14 |
| create-index terms qualified-target control                | column   | false   |           0.072 |        0.094 |               0.083 |            0.091 |  1.14 |
| alter add-primary-key local first                          | column   | false   |           0.094 |        0.107 |               0.107 |            0.114 |  1.13 |
| alter add-primary-key local post-comma                     | column   | false   |           0.102 |        0.111 |               0.113 |            0.118 |  1.10 |
| alter add-foreign-key local first                          | column   | false   |           0.318 |        0.333 |               0.325 |            0.361 |  1.02 |
| alter add-foreign-key local post-comma                     | column   | false   |           0.323 |        0.348 |               0.334 |            0.349 |  1.03 |
| alter add-foreign-key parent unqualified                   | table    | true    |           0.335 |        0.374 |               0.348 |            0.392 |  1.04 |
| alter add-foreign-key parent written app.                  | table    | false   |           0.342 |        0.349 |               0.353 |            0.361 |  1.03 |
| alter add-foreign-key referenced unqualified first         | column   | false   |           0.083 |        0.112 |               0.091 |            0.098 |  1.10 |
| alter add-foreign-key referenced unqualified post-comma    | column   | false   |           0.083 |        0.101 |               0.093 |            0.098 |  1.12 |
| alter add-foreign-key referenced qualified first           | column   | false   |           0.082 |        0.092 |               0.092 |            0.095 |  1.12 |
| alter add-foreign-key referenced qualified post-comma      | column   | false   |           0.086 |        0.096 |               0.096 |            0.099 |  1.12 |
| alter target unqualified                                   | table    | true    |           0.498 |        0.624 |               0.494 |            0.508 |  0.99 |
| alter target written app.                                  | table    | false   |           0.501 |        0.541 |               0.510 |            0.566 |  1.02 |
| alter column                                               | column   | false   |           0.441 |        0.467 |               0.453 |            0.483 |  1.03 |

Every site meets the three ADR 0025 Decision 6 limits (median ≤ 30 ms, p95 ≤ 60 ms, synthetic median ≤ 1.5 × alone median). The verdict uses the raw unrounded values of the run; the table is rounded evidence. Worst ratio 1.15.

## MySQL analyze comparison (MYF-02)

`languageService.analyze` on the twelve named inputs of the [analyze budget](../libs/mysql/DEVELOPMENT.md#language-service-analyze-speed-budget-myf-01-amendment-myf-02): baseline commit `d912d9a7` against commit `b5ca1bf9`, in one session on one machine, with `pnpm bench:dialects` (default parameters). The baseline ran from an extracted `git archive d912d9a7` tree (`pnpm install --frozen-lockfile --ignore-scripts`; the bench prints its revision as "unknown"). Environment: Node v24.22.3, darwin 25.6.0 arm64, Apple M1 Pro (10 logical cores), 2026-12-29. Each row: 5 warm-ups and 30 samples. Ratio = current median ÷ baseline median; the limit is 1.25.

| Document                                     | Baseline median ms | Baseline p95 ms | Current median ms | Current p95 ms | Ratio |
| -------------------------------------------- | -----------------: | --------------: | ----------------: | -------------: | ----: |
| `schema/valid/foreign-keys.sql`              |              1.137 |           6.704 |             1.090 |          1.427 | 0.959 |
| `schema/valid/qualified-names.sql`           |              0.919 |           1.352 |             0.729 |          0.781 | 0.793 |
| `schema/valid/indexes.sql`                   |              1.649 |           1.875 |             1.561 |          2.071 | 0.947 |
| `schema/valid/checks.sql`                    |              1.660 |           2.324 |             1.533 |          1.863 | 0.923 |
| `schema/valid/defaults.sql`                  |              2.062 |           5.677 |             1.907 |          6.439 | 0.925 |
| `schema/valid/generated.sql`                 |              1.633 |           2.002 |             1.529 |          1.685 | 0.936 |
| `schema/valid/views.sql`                     |              4.839 |           8.242 |             4.455 |          8.457 | 0.921 |
| `equivalence/column-actions.a.sql`           |              1.183 |           1.862 |             1.114 |          1.168 | 0.942 |
| `equivalence/key-actions.a.sql`              |              2.454 |           2.824 |             2.316 |          6.680 | 0.944 |
| `equivalence/rename-table.a.sql`             |              0.202 |           0.274 |             0.207 |          0.271 | 1.025 |
| `schema/rejected/invalid/trailing-comma.sql` |              0.120 |           0.126 |             0.112 |          0.120 | 0.933 |
| synthetic `synthesizeMysql(25)`              |             42.693 |          46.121 |            41.748 |         49.969 | 0.978 |

All twelve ratios are at most 1.25. The first pair of the session (baseline and current, run 1) was not within the limit for `equivalence/rename-table.a.sql` (0.232 ms against 0.183 ms, ratio 1.268), and its other rows were within it; the second pair, shown above, is within the limit on every row.

## MySQL foundations close (MYF-13)

`pnpm bench:dialects` (default parameters): baseline `d912d9a7` against `5fd919ca` plus the change that computes the replay's managed case keys only when a statement needs them. Environment: Node v24.22.3, darwin 25.6.0 arm64, Apple M1 Pro (10 logical cores), 2026-12-31. Three rounds in one session, all used: each median and p95 is the median of the three rounds. The limit on the ratio of medians is 1.25.

| Document                                     | Baseline median ms | Baseline p95 ms | Final median ms | Final p95 ms | Ratio |
| -------------------------------------------- | -----------------: | --------------: | --------------: | -----------: | ----: |
| `schema/valid/foreign-keys.sql`              |              1.054 |           1.413 |           1.193 |        2.926 | 1.132 |
| `schema/valid/qualified-names.sql`           |              0.743 |           1.163 |           0.836 |        1.550 | 1.125 |
| `schema/valid/indexes.sql`                   |              1.492 |           1.999 |           1.668 |        2.417 | 1.118 |
| `schema/valid/checks.sql`                    |              1.454 |           2.226 |           1.534 |        1.882 | 1.055 |
| `schema/valid/defaults.sql`                  |              1.904 |           2.571 |           1.969 |        2.771 | 1.034 |
| `schema/valid/generated.sql`                 |              1.481 |           1.917 |           1.579 |        2.010 | 1.066 |
| `schema/valid/views.sql`                     |              4.565 |           7.803 |           4.900 |        9.290 | 1.073 |
| `equivalence/column-actions.a.sql`           |              1.048 |           1.179 |           1.183 |        1.620 | 1.129 |
| `equivalence/key-actions.a.sql`              |              2.262 |           2.803 |           2.456 |        3.744 | 1.086 |
| `equivalence/rename-table.a.sql`             |              0.204 |           0.328 |           0.210 |        0.294 | 1.029 |
| `schema/rejected/invalid/trailing-comma.sql` |              0.115 |           0.125 |           0.123 |        0.136 | 1.070 |
| synthetic `synthesizeMysql(25)`              |             40.572 |          46.973 |          42.654 |       51.806 | 1.051 |

Completion, 32 sites: worst median 6.015 ms (limit 30), worst p95 11.617 ms (limit 60), worst synthetic/alone median ratio 1.24 (limit 1.5).

## Observations

- Parsing dominates. Encoding runs at about 0.7–1.6 MB/s, while parsing runs at about 150–350 KB/s since the [parser algorithm pass](#parser-algorithm-pass-2026-12-10), so parsing is still roughly 5× slower.
- `analyzeSchema` latency is essentially parse latency. Building symbols and references adds little, and a syntax error near the end of the document saves almost nothing, because the parser still has to read up to the error.
- For the language service, the demo files stay under 6 ms median. The 257 KB schema takes about 1.1 s.
- These numbers describe the current implementation and are not a target. A grammar refactor should not make them worse.

## History

The first baseline was recorded at `97481a0`. It found that parsing was superlinear, with each doubling of the document costing 3–4× more: the 200-table parse took 93,901 ms (2.7 KB/s) and `analyzeSchema` 78,020 ms. A profile showed two causes in `libs/codec/src/model.ts`, both paid for every error that backtracking creates and discards:

- each `ParseError` computed its line and column by splitting the whole source prefix, which made parsing quadratic;
- each `ParseError` extended Effect's error class, so it captured a stack trace.

`b87a5a1` made `ParseError` a plain class with line, column and `found` computed on first access. The baseline above was re-measured with that fix on the pre-DIA-02 tree, so later milestones compare like for like. Earlier measurements of DIA-02 work in [dialects-poc.md](dialects-poc.md) predate the fix.
