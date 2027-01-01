# MySQL syntax coverage roadmap

## Goal and scope

The [first MySQL syntax coverage measure](../syntax-coverage/mysql.md) is committed: 84 sections and 978 forms, reading 18.6% parsed and 18.1% modelled on the pinned MySQL 8.4.13.1 server. It did not exist when [ADR 0064](../adr/0064-mysql-full-grammar.md) was accepted and `apps/syntax-coverage` listed SQLite and PostgreSQL 18 only. The ADR sets the target to 100% of MySQL 8.4, parsed and modelled; its Decision 5 asked for the measure first, which MSC-01 to MSC-07 built. MSC-08 covers checks, documentation and release metadata and is complete: the exact `pnpm verify` run passes after the baseline fixes described below.

This roadmap gives MySQL what the [syntax coverage harness](../../apps/syntax-coverage/DEVELOPMENT.md) ([ADR 0053](../adr/0053-full-grammar-and-statement-outcomes.md) Decisions 1 and 3) and the [model coverage roadmap](model-coverage.md) ([ADR 0055](../adr/0055-model-coverage.md)) gave SQLite and PostgreSQL:

- a MySQL 8.4 probe catalog in `apps/syntax-coverage/catalogs/mysql/`, its forms taken from the MySQL 8.4 Reference Manual, never from what the dialect supports;
- every non-skipped probe and rejection probe proven on the pinned MySQL 8.4.13.1 server (`pnpm coverage:syntax --native`), with the downloader the MySQL native tests already use ([ADR 0009 Decision 7](../adr/0009-mysql-schema-subset.md#decision-7--native-mysql-tests)); every `skipNative` item has a documented reason; the catalog has 29 such items covering 60 positive probes, and the report counts those 60 skipped probes;
- the report `docs/syntax-coverage/mysql.md`, with the Parsed and the Modelled columns from its first version (ADR 0055 applied as is), kept current by `pnpm coverage:syntax --check`;
- one owning roadmap for every report section, so each later MySQL roadmap closes against its own sections (ADR 0064 Decision 1.3).

It changes no dialect code. It is the first step of ADR 0064's order (MSC, then MYF, MYQ, MYT, MYE, MYO, MYC, MYP, MYS).

### Report sections and owners

The section list follows the MySQL 8.4 manual: the SQL Statements chapter (data definition, data manipulation, transactional and locking, replication, prepared statements, compound statements, database administration, utility statements), the Language Structure chapter, the Data Types chapter and the Functions and Operators chapter. The figures below are the MSC-07 counts from `analyzeCatalog(mysqlCatalog)` and the generated report, not estimates. `Probes` counts positive probes; rejection probes are separate. `Parsed` and `Modelled` are the report's form-weighted shares: each form contributes the share of its positive probes that parse, or that replay models or refuses by design. The probe columns are raw counts. Each later roadmap's first milestone reads its own counts from the report.

| Section                                               | Catalog module      | Owner | Forms   | Probes   | Rejection probes | Parsed probes | Modelled probes | Parsed    | Modelled  |
| ----------------------------------------------------- | ------------------- | ----- | ------- | -------- | ---------------- | ------------- | --------------- | --------- | --------- |
| `CREATE TABLE`                                        | `tables.ts`         | MYT   | 4       | 8        | 5                | 4             | 3               | 50.0%     | 37.5%     |
| `CREATE TABLE: column definitions`                    | `tables.ts`         | MYT   | 20      | 43       | 12               | 27            | 27              | 58.3%     | 58.3%     |
| `CREATE TABLE: constraints and indexes`               | `tables.ts`         | MYT   | 15      | 54       | 8                | 23            | 23              | 29.3%     | 29.3%     |
| `CREATE TABLE: table options`                         | `tables.ts`         | MYT   | 30      | 63       | 4                | 6             | 6               | 7.5%      | 7.5%      |
| `CREATE TABLE: partitioning`                          | `tables.ts`         | MYT   | 14      | 28       | 13               | 0             | 0               | 0.0%      | 0.0%      |
| `ALTER TABLE: columns`                                | `tables.ts`         | MYT   | 9       | 24       | 6                | 14            | 14              | 53.7%     | 53.7%     |
| `ALTER TABLE: indexes and constraints`                | `tables.ts`         | MYT   | 14      | 33       | 8                | 19            | 19              | 61.2%     | 61.2%     |
| `ALTER TABLE: options, ALGORITHM and LOCK`            | `tables.ts`         | MYT   | 32      | 69       | 5                | 2             | 0               | 3.1%      | 0.0%      |
| `ALTER TABLE: partitions`                             | `tables.ts`         | MYT   | 15      | 33       | 8                | 0             | 0               | 0.0%      | 0.0%      |
| `RENAME TABLE and DROP TABLE`                         | `tables.ts`         | MYT   | 7       | 13       | 3                | 5             | 5               | 42.9%     | 42.9%     |
| `CREATE INDEX and DROP INDEX`                         | `tables.ts`         | MYT   | 15      | 35       | 7                | 10            | 8               | 16.7%     | 13.3%     |
| `Databases`                                           | `objects.ts`        | MYO   | 15      | 44       | 4                | 19            | 19              | 53.3%     | 53.3%     |
| `Views`                                               | `objects.ts`        | MYO   | 12      | 43       | 7                | 8             | 7               | 29.2%     | 25.0%     |
| `Triggers`                                            | `objects.ts`        | MYO   | 7       | 22       | 11               | 0             | 0               | 0.0%      | 0.0%      |
| `Stored procedures and functions`                     | `objects.ts`        | MYO   | 16      | 66       | 9                | 0             | 0               | 0.0%      | 0.0%      |
| `Events`                                              | `objects.ts`        | MYO   | 15      | 62       | 4                | 0             | 0               | 0.0%      | 0.0%      |
| `Compound statements: blocks and declarations`        | `objects.ts`        | MYO   | 9       | 27       | 7                | 0             | 0               | 0.0%      | 0.0%      |
| `Compound statements: flow control and cursors`       | `objects.ts`        | MYO   | 13      | 35       | 8                | 0             | 0               | 0.0%      | 0.0%      |
| `Conditions and diagnostics`                          | `objects.ts`        | MYO   | 9       | 36       | 2                | 0             | 0               | 0.0%      | 0.0%      |
| `Tablespaces`                                         | `server-objects.ts` | MYC   | 22      | 40       | 2                | 0             | 0               | 0.0%      | 0.0%      |
| `Spatial reference systems`                           | `server-objects.ts` | MYC   | 4       | 11       | 1                | 0             | 0               | 0.0%      | 0.0%      |
| `Resource groups`                                     | `server-objects.ts` | MYC   | 7       | 22       | 0                | 0             | 0               | 0.0%      | 0.0%      |
| `Servers`                                             | `server-objects.ts` | MYC   | 3       | 8        | 1                | 0             | 0               | 0.0%      | 0.0%      |
| `Loadable functions, plugins and components`          | `server-objects.ts` | MYC   | 12      | 24       | 2                | 0             | 0               | 0.0%      | 0.0%      |
| `CREATE USER`                                         | `accounts.ts`       | MYP   | 25      | 61       | 6                | 0             | 0               | 0.0%      | 0.0%      |
| `ALTER USER`                                          | `accounts.ts`       | MYP   | 24      | 47       | 1                | 0             | 0               | 0.0%      | 0.0%      |
| `DROP USER and RENAME USER`                           | `accounts.ts`       | MYP   | 3       | 9        | 0                | 0             | 0               | 0.0%      | 0.0%      |
| `Roles`                                               | `accounts.ts`       | MYP   | 8       | 20       | 1                | 0             | 0               | 0.0%      | 0.0%      |
| `GRANT`                                               | `accounts.ts`       | MYP   | 10      | 42       | 10               | 0             | 0               | 0.0%      | 0.0%      |
| `REVOKE`                                              | `accounts.ts`       | MYP   | 9       | 22       | 3                | 0             | 0               | 0.0%      | 0.0%      |
| `SET PASSWORD`                                        | `accounts.ts`       | MYP   | 4       | 8        | 0                | 0             | 0               | 0.0%      | 0.0%      |
| `Query statements`                                    | `queries.ts`        | MYQ   | 6       | 16       | 0                | 0             | 0               | 0.0%      | 0.0%      |
| `Query: select list and modifiers`                    | `queries.ts`        | MYQ   | 13      | 17       | 3                | 0             | 0               | 0.0%      | 0.0%      |
| `Query: FROM items`                                   | `queries.ts`        | MYQ   | 12      | 40       | 7                | 0             | 0               | 0.0%      | 0.0%      |
| `Query: joins`                                        | `queries.ts`        | MYQ   | 8       | 22       | 1                | 0             | 0               | 0.0%      | 0.0%      |
| `Query: WHERE, GROUP BY, HAVING, WINDOW`              | `queries.ts`        | MYQ   | 7       | 14       | 3                | 0             | 0               | 0.0%      | 0.0%      |
| `Query: set operations`                               | `queries.ts`        | MYQ   | 7       | 19       | 2                | 0             | 0               | 0.0%      | 0.0%      |
| `Query: ORDER BY and LIMIT`                           | `queries.ts`        | MYQ   | 6       | 13       | 2                | 0             | 0               | 0.0%      | 0.0%      |
| `Query: locking clauses`                              | `queries.ts`        | MYQ   | 8       | 15       | 5                | 0             | 0               | 0.0%      | 0.0%      |
| `Query: WITH`                                         | `queries.ts`        | MYQ   | 9       | 12       | 4                | 0             | 0               | 0.0%      | 0.0%      |
| `Query: SELECT … INTO variables`                      | `queries.ts`        | MYQ   | 7       | 13       | 4                | 0             | 0               | 0.0%      | 0.0%      |
| `Optimizer hints`                                     | `queries.ts`        | MYQ   | 38      | 52       | 0                | 0             | 0               | 0.0%      | 0.0%      |
| `INSERT`                                              | `queries.ts`        | MYQ   | 16      | 33       | 2                | 0             | 0               | 0.0%      | 0.0%      |
| `REPLACE`                                             | `queries.ts`        | MYQ   | 10      | 16       | 0                | 0             | 0               | 0.0%      | 0.0%      |
| `UPDATE`                                              | `queries.ts`        | MYQ   | 10      | 22       | 3                | 0             | 0               | 0.0%      | 0.0%      |
| `DELETE`                                              | `queries.ts`        | MYQ   | 11      | 26       | 4                | 0             | 0               | 0.0%      | 0.0%      |
| `TRUNCATE`                                            | `queries.ts`        | MYQ   | 2       | 3        | 3                | 0             | 0               | 0.0%      | 0.0%      |
| `CREATE TABLE … SELECT`                               | `queries.ts`        | MYQ   | 10      | 19       | 3                | 0             | 0               | 0.0%      | 0.0%      |
| `Transactions`                                        | `session.ts`        | MYS   | 12      | 46       | 14               | 0             | 0               | 0.0%      | 0.0%      |
| `XA transactions`                                     | `session.ts`        | MYS   | 9       | 20       | 14               | 0             | 0               | 0.0%      | 0.0%      |
| `LOCK TABLES and LOCK INSTANCE`                       | `session.ts`        | MYS   | 4       | 11       | 6                | 0             | 0               | 0.0%      | 0.0%      |
| `Session: SET and USE`                                | `session.ts`        | MYS   | 12      | 46       | 8                | 0             | 0               | 0.0%      | 0.0%      |
| `Prepared statements`                                 | `session.ts`        | MYS   | 5       | 11       | 5                | 0             | 0               | 0.0%      | 0.0%      |
| `HANDLER`                                             | `session.ts`        | MYS   | 5       | 24       | 1                | 0             | 0               | 0.0%      | 0.0%      |
| `DO and CALL`                                         | `session.ts`        | MYS   | 3       | 11       | 2                | 0             | 0               | 0.0%      | 0.0%      |
| `SHOW: objects and metadata`                          | `administration.ts` | MYS   | 25      | 86       | 4                | 0             | 0               | 0.0%      | 0.0%      |
| `SHOW: server status, logs and replication`           | `administration.ts` | MYS   | 18      | 54       | 5                | 0             | 0               | 0.0%      | 0.0%      |
| `DESCRIBE, EXPLAIN and HELP`                          | `administration.ts` | MYS   | 7       | 34       | 6                | 0             | 0               | 0.0%      | 0.0%      |
| `LOAD DATA, LOAD XML and INTO OUTFILE`                | `administration.ts` | MYS   | 6       | 41       | 3                | 0             | 0               | 0.0%      | 0.0%      |
| `Table maintenance`                                   | `administration.ts` | MYS   | 8       | 39       | 0                | 0             | 0               | 0.0%      | 0.0%      |
| `Key cache`                                           | `administration.ts` | MYS   | 2       | 9        | 0                | 0             | 0               | 0.0%      | 0.0%      |
| `Server administration: FLUSH, RESET, KILL, SHUTDOWN` | `administration.ts` | MYS   | 15      | 41       | 4                | 0             | 0               | 0.0%      | 0.0%      |
| `CLONE`                                               | `administration.ts` | MYS   | 2       | 6        | 0                | 0             | 0               | 0.0%      | 0.0%      |
| `Replication: source`                                 | `administration.ts` | MYS   | 7       | 56       | 2                | 0             | 0               | 0.0%      | 0.0%      |
| `Replication: replica`                                | `administration.ts` | MYS   | 5       | 25       | 4                | 0             | 0               | 0.0%      | 0.0%      |
| `Group replication`                                   | `administration.ts` | MYS   | 2       | 5        | 0                | 0             | 0               | 0.0%      | 0.0%      |
| `ALTER INSTANCE and IMPORT TABLE`                     | `administration.ts` | MYS   | 7       | 13       | 0                | 0             | 0               | 0.0%      | 0.0%      |
| `Lexical structure`                                   | `expressions.ts`    | MYE   | 13      | 23       | 8                | 17            | 16              | 79.5%     | 71.8%     |
| `Literals`                                            | `expressions.ts`    | MYE   | 21      | 44       | 6                | 20            | 20              | 47.6%     | 47.6%     |
| `Variables in expressions`                            | `expressions.ts`    | MYE   | 6       | 12       | 2                | 0             | 0               | 0.0%      | 0.0%      |
| `Value expressions`                                   | `expressions.ts`    | MYE   | 7       | 19       | 0                | 19            | 19              | 100.0%    | 100.0%    |
| `Comparison and logical operators`                    | `expressions.ts`    | MYE   | 19      | 29       | 2                | 26            | 26              | 92.1%     | 92.1%     |
| `Arithmetic and bit operators`                        | `expressions.ts`    | MYE   | 13      | 15       | 0                | 9             | 9               | 53.8%     | 53.8%     |
| `String and pattern-matching operators`               | `expressions.ts`    | MYE   | 8       | 9        | 0                | 4             | 4               | 37.5%     | 37.5%     |
| `Casts and type conversion`                           | `expressions.ts`    | MYE   | 20      | 38       | 3                | 22            | 22              | 62.0%     | 62.0%     |
| `Special-syntax functions`                            | `expressions.ts`    | MYE   | 25      | 86       | 5                | 62            | 62              | 64.9%     | 64.9%     |
| `Aggregate and window functions`                      | `expressions.ts`    | MYE   | 19      | 52       | 2                | 23            | 23              | 34.2%     | 34.2%     |
| `Subquery and row comparisons`                        | `expressions.ts`    | MYE   | 12      | 19       | 1                | 0             | 0               | 0.0%      | 0.0%      |
| `JSON operators and JSON_TABLE`                       | `expressions.ts`    | MYE   | 10      | 19       | 1                | 0             | 0               | 0.0%      | 0.0%      |
| `Full-text search`                                    | `expressions.ts`    | MYE   | 5       | 10       | 0                | 0             | 0               | 0.0%      | 0.0%      |
| `Data types: numeric`                                 | `types.ts`          | MYE   | 22      | 38       | 3                | 23            | 23              | 68.2%     | 68.2%     |
| `Data types: date and time`                           | `types.ts`          | MYE   | 9       | 12       | 4                | 11            | 11              | 88.9%     | 88.9%     |
| `Data types: string, ENUM and SET`                    | `types.ts`          | MYE   | 23      | 40       | 5                | 27            | 25              | 69.6%     | 65.2%     |
| `Data types: spatial and JSON`                        | `types.ts`          | MYE   | 10      | 11       | 1                | 1             | 1               | 10.0%     | 10.0%     |
| **All**                                               | —                   | —     | **978** | **2458** | **325**          | **401**       | **392**         | **18.6%** | **18.1%** |

The first report has 166 covered forms, 31 partial and 781 missing. Of its 2 458 positive probes, 401 parse and 392 are modelled; none is refused by design or not modelled yet, 3 are blocked by setup and 6 are defects, and 2 057 do not parse. It refuses 289 of the 325 rejection probes; 36 are accepted and listed in the report.

| Owner   | Sections | Forms   | Probes   | Rejection probes | Parsed probes | Modelled probes | Parsed    | Modelled  | Defects | Accepted rejection probes |
| ------- | -------- | ------- | -------- | ---------------- | ------------- | --------------- | --------- | --------- | ------- | ------------------------- |
| MYC     | 5        | 48      | 105      | 6                | 0             | 0               | 0.0%      | 0.0%      | 0       | 0                         |
| MYE     | 17       | 242     | 476      | 43               | 264           | 261             | 53.7%     | 52.9%     | 3       | 7                         |
| MYO     | 8        | 96      | 335      | 52               | 27            | 26              | 12.0%     | 11.5%     | 0       | 4                         |
| MYP     | 7        | 83      | 209      | 21               | 0             | 0               | 0.0%      | 0.0%      | 0       | 0                         |
| MYQ     | 17       | 180     | 352      | 46               | 0             | 0               | 0.0%      | 0.0%      | 0       | 0                         |
| MYS     | 19       | 154     | 578      | 78               | 0             | 0               | 0.0%      | 0.0%      | 0       | 0                         |
| MYT     | 11       | 175     | 403      | 79               | 110           | 105             | 23.0%     | 21.8%     | 3       | 25                        |
| **All** | **84**   | **978** | **2458** | **325**          | **401**       | **392**         | **18.6%** | **18.1%** | **6**   | **36**                    |

MYF owns no section: it gives MySQL the capabilities the others rely on (ADR 0064 Decision 6). Owner percentages use the same form weighting over that owner's sections, not the raw probe ratio.

**First measurement versus the estimate.** Parsed is **18.6%**, above the roughly 10–15% expected before the catalog existed; Modelled is **18.1%**, slightly below Parsed as expected. The estimate also assumed about 1 270 forms, whereas the catalog counts 978. Of the 181.68 parsed form-equivalents, MYE contributes 129.97, or 13.29 percentage points of the 978-form total; MYT contributes 40.22 (4.11 points) and MYO 11.50 (1.18 points). MYE alone parses 53.7% of its 242 forms (124 covered and 13 partial), including `Value expressions` at 100.0%, `Comparison and logical operators` at 92.1%, `Data types: date and time` at 88.9% and `Lexical structure` at 79.5%. The existing expression and type parsing measured inside `CREATE VIEW` and `CREATE TABLE` therefore weighs more in the real catalog than the rough code-size estimate allowed. The zero-coverage expectation holds elsewhere: every MYQ, MYC, MYP and MYS section is at 0.0%, and within MYO only `Databases` and `Views` have parsed probes.

Where the sections draw lines:

- `SET ROLE` and `SET DEFAULT ROLE` are in `Roles`, `SET RESOURCE GROUP` in `Resource groups`, `SET PASSWORD` in its own section; `Session: SET and USE` holds every other `SET` (variables, `GLOBAL`, `PERSIST`, `PERSIST_ONLY`, `NAMES`, `CHARACTER SET`), `RESET PERSIST`. `SET TRANSACTION` stays in `Transactions`.
- `SELECT … INTO OUTFILE | DUMPFILE` is in `LOAD DATA, LOAD XML and INTO OUTFILE` (MYS); `SELECT … INTO @var` is MYQ's.
- `WITH ROLLUP` is in `Query: WHERE, GROUP BY, HAVING, WINDOW`; window function calls (`OVER`) are in `Aggregate and window functions`.
- Executable comments (`/*! … */`, `/*!80000 … */`) are in `Lexical structure` (MYE); optimizer hint comments (`/*+ … */`) in `Optimizer hints` (MYQ).
- `GET DIAGNOSTICS`, `SIGNAL` and `RESIGNAL` are in `Conditions and diagnostics` (MYO), also where MySQL accepts them outside a routine body.
- `ANALYZE TABLE … UPDATE | DROP HISTOGRAM` and `CHECKSUM TABLE` are in `Table maintenance`.

Not in the catalog:

- `DELIMITER` and the other `mysql` client commands: client syntax, not server grammar (as `DECLARE EXTERNAL` has no probes). MYO decides what the dialect does with `DELIMITER`.
- Forms that need NDB Cluster, which the pinned community build does not include: `CREATE | ALTER | DROP LOGFILE GROUP`, `ALTER TABLESPACE … ADD | DROP DATAFILE`, the other NDB-only tablespace options, and `ENGINE_ATTRIBUTE` in the five table/index contexts where MSC-03 encountered it (column definition, CREATE TABLE option, CREATE TABLE index option, ALTER TABLE option and CREATE INDEX option). On the pinned 8.4.13.1 server with InnoDB, those five `ENGINE_ATTRIBUTE` forms fail with `Storage engine 'InnoDB' does not support ENGINE_ATTRIBUTE`; they are excluded rather than kept as skipped positive coverage. Their invalid-JSON variants were not proven natively and are not catalogued as validated rejection probes. ADR 0064 Decision 1.1 excludes forms the pinned server refuses to run. MSC-05 confirms natively that 8.4.13.1 refuses each remaining NDB-only form and records the list in `apps/syntax-coverage/DEVELOPMENT.md`; a form the server runs after all joins the catalog.
- Non-runnable key-cache and registration forms: `CACHE INDEX … PARTITION (…)` and `LOAD INDEX INTO CACHE … PARTITION (…)` have no valid setup because 8.4 partitioning is InnoDB/NDB-only while both statements are MyISAM-only (ADR 0072 Decision 15.6). `ALTER USER … INITIATE | FINISH | UNREGISTER REGISTRATION` needs Enterprise server-side WebAuthn and, for FINISH, a live authenticator challenge/response unavailable to a static probe (ADR 0071 Decision 1.6). ADR 0064 Decision 1.1 excludes all of these rather than keeping them as skipped positive coverage; the lists and evidence are in `apps/syntax-coverage/DEVELOPMENT.md`.
- Syntax removed before 8.4 (`SHOW MASTER STATUS`, `CHANGE MASTER TO`, `START SLAVE`, `RESET MASTER`, `SQL_CACHE`, `GROUP BY … ASC`): the engine refuses it, so it becomes rejection probes where a dialect could keep it by mistake (to confirm natively at MSC-05 that 8.4.13.1 refuses each one). Deprecated syntax the engine still runs (`ZEROFILL`, display widths, `FLOAT(M,D)`, `&&`, `SQL_CALC_FOUND_ROWS`) is in the catalog.

### Where probes are measured

As in the PostgreSQL catalog: a probe exercises its form and otherwise uses the most basic syntax. Expressions and query clauses are measured inside `CREATE VIEW … AS SELECT …` and types inside `CREATE TABLE`, which the MySQL dialect parses today, so a missing top-level statement does not hide them. Two MySQL facts change where some probes go:

- MySQL refuses user and system variables in a view (`ER_VIEW_SELECT_VARIABLE`), so `Variables in expressions` uses top-level `SELECT`; its forms parse once MYQ has landed, which comes before MYE.
- Compound statements (`BEGIN … END`, `DECLARE`, handlers, cursors, flow control) are valid only inside a stored program, so their probes are whole `CREATE PROCEDURE` statements, the way expressions sit in views. The server reads a stored program's body in one statement, so no `DELIMITER` is needed in the catalog or in the native check.

### What the first measurement is expected to show

The MySQL dialect parses databases, tables (`CREATE`, `ALTER`, `RENAME`, `DROP`), indexes and views, with their types and expressions; it parses no query or data statement at top level and none of the other statements (`libs/mysql/src/codecs/schema.ts`). `libs/mysql/src` is about a sixth of `libs/postgresql/src` (ADR 0064 Context). MSC-07 is therefore expected to read **about 10–15% parsed** (an estimate), all of it in the MYT sections, `Databases`, `Views`, the data types and the expression sections. Every MYQ, MYC, MYP and MYS section, and the MYO sections other than `Databases` and `Views`, are expected at 0%.

Modelled is expected a little below parsed. The MySQL dialect has no `NotModelledYet` and no `toDataFlow` yet (MYF adds both, ADR 0064 Decision 6), so a parsed form its model refuses shows as a **defect**, not as "not modelled yet". The report lists those defects; MSC does not fix them. MYF and the owning roadmaps do.

Decided 2026-12-18 (Claude, open to the user's review):

- **Same harness, third engine.** The analyzer, the renderer, the catalog checks, `replayProbe`, the digest and the report layout are reused as they are; MySQL adds a catalog, a native check and a dialect key. No MySQL-only report format (ADR 0064 Decision 5).
- **Catalog modules follow owners.** One module per owning roadmap (two for MYS and MYE), so each later roadmap edits its own module.
- **Isolation like PostgreSQL's, adapted to MySQL.** A fresh database and a fresh session per probe; server-wide objects cleaned by `cleanup` and checked by a server-state sweep; statements that stop or replace the server run on a server of their own. `--native` refuses `UNCUTSQL_MYSQL_URL` for the same reason PostgreSQL's refuses `UNCUTSQL_POSTGRES_URL` (MSC-02).
- **Digest as for PostgreSQL.** `catalogs/mysql/native.json` holds the catalog digest and the pinned version; the report says whether the catalog changed since the last native check.

## Architectural invariants

1. **The engine is the reference.** A form is in scope when MySQL 8.4.13.1 accepts and runs it, documented in prose or not (ADR 0053 Decision 1.1, ADR 0064 Decision 1.1). Forms come from the MySQL 8.4 manual and the server, never from what the dialect parses.
2. **Every probe is proven on the pinned server.** A probe or rejection probe joins the catalog only after `node src/validate.ts mysql <module>` or `pnpm coverage:syntax --native` has run it on 8.4.13.1. A probe that cannot run there carries `skipNative` with its reason, and the report counts those probes.
3. **One measure, the real path.** Parsing and replay go through the dialect's public entry points (`dialect.parse`, `replayProbe`), as for SQLite and PostgreSQL (ADR 0055 Decision 2.1). No harness-only path into `libs/mysql` internals.
4. **One harness.** MySQL reuses the analyzer, renderer, catalog checks and CLI; any change they need is made for all three engines, with the SQLite and PostgreSQL reports byte-identical afterwards unless the change is meant to show in them.
5. **The report is current.** From MSC-07 on, `pnpm coverage:syntax --check` fails when `docs/syntax-coverage/mysql.md` differs from the regenerated report.
6. **Catalogs are not bent to the measure.** A setup may be rewritten only to an equivalent the engine still runs (checked with `--native`); a probe is never removed or simplified to make it parse or model.
7. **Isolation is checked, not assumed.** A probe that leaves server-wide state behind fails the native check, naming its form.
8. **No backward compatibility.** Changed harness types, CLI flags and record shapes replace the old ones.
9. **The report run stays within its time budget** ([DEVELOPMENT.md](../../apps/syntax-coverage/DEVELOPMENT.md#time-budget)), set at MSC-01 and checked at MSC-07.

## Milestones

| ID     | Owner         | Depends on | Deliverable                                                              | Relative effort | Status  |
| ------ | ------------- | ---------- | ------------------------------------------------------------------------ | --------------- | ------- |
| MSC-01 | Docs          | —          | ADR 0064 accepted, time budget, MySQL in `bench:dialects`                | Low             | ✅ Done |
| MSC-02 | Harness       | MSC-01     | Third engine: dialect key, MySQL native check, isolation, CLI            | Medium          | ✅ Done |
| MSC-03 | Catalog       | MSC-02     | Catalog: tables, types and expressions (MYT, MYE modules)                | High            | ✅ Done |
| MSC-04 | Catalog       | MSC-02     | Catalog: queries, data statements and schema objects (MYQ, MYO modules)  | High            | ✅ Done |
| MSC-05 | Catalog       | MSC-02     | Catalog: server objects, accounts, operational (MYC, MYP, MYS modules)   | High            | ✅ Done |
| MSC-06 | Harness       | MSC-03..05 | Whole-catalog native proof, rejection probes, digest, native time budget | Medium          | ✅ Done |
| MSC-07 | Harness       | MSC-06     | `docs/syntax-coverage/mysql.md` with Parsed and Modelled, counted owners | Low–medium      | ✅ Done |
| MSC-08 | Harness / all | MSC-07     | `--check` and tests, documentation, README link, release                 | Low             | ✅ Done |

```mermaid
flowchart TD
    C1[MSC-01 ADR 0064, budgets] --> C2[MSC-02 Third engine, native check]
    C2 --> C3[MSC-03 Catalog: tables, types, expressions]
    C2 --> C4[MSC-04 Catalog: queries, schema objects]
    C2 --> C5[MSC-05 Catalog: server objects, accounts, operational]
    C3 & C4 & C5 --> C6[MSC-06 Native proof, rejection probes, digest]
    C6 --> C7[MSC-07 MySQL report]
    C7 --> C8[MSC-08 Check, tests, docs, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class C1,C2,C3,C4,C5,C6,C7,C8 done
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### MSC-01 — ADR 0064 accepted, time budget, MySQL in `bench:dialects`

- [x] Check ADR 0064 against the code: `apps/syntax-coverage` (`src/catalog.ts`, `src/analyze.ts`, `src/report.ts`, `src/render.ts`, `src/validate.ts`, `src/postgresql-native.ts`), `libs/core/src/replay-probe.ts`, `libs/mysql/src/dialect.ts` (no `toDataFlow`, `experimental: true`), `libs/mysql/tests/native/server.ts` and `download.ts`. Correct its "Code this relies on" section where it is wrong.
- [x] Confirm ADR numbers 0064 to 0072 are free on fetched `origin/main` and `origin/roadmap/*` refs.
- [x] Confirm with the authors of the other MySQL roadmaps that the section list above is the one their "Goal and scope" names; a section moved between owners is moved here too.
- [x] If a finding contradicts a decision, return rescope.
- [x] Mark ADR 0064 **Accepted** with the date, linking this roadmap.
- [x] Record `pnpm coverage:syntax --check` (three runs, darwin arm64) in `apps/syntax-coverage/DEVELOPMENT.md` and set the budget the MySQL catalog must stay within at MSC-07. Starting point: the run stays within today's 4 s; if the MySQL catalog needs more, the budget is raised to at most 5 s and the raise is logged with its measurement (budget raises are delegated to Claude, 2026-12-15).
- [x] Add MySQL to `pnpm bench:dialects` (`scripts/bench/dialect-baseline.ts`): synthetic schema `parse` and `toDatabaseSchema`, written with the forms the MySQL dialect parses today, as ADR 0064 says the benchmark covers MySQL from MSC on. Record the baseline in `libs/mysql/DEVELOPMENT.md`. MSC changes no parser, so its budget is "unchanged"; MYF-01 sets the first MySQL parser budget from this baseline.

**Acceptance:** ADR 0064 is Accepted and cites existing paths; the report-run budget and the MySQL benchmark baseline are recorded; the section list is agreed by every MySQL roadmap.
**Depends on:** —
**Design:** ADR 0064 Decisions 1, 5 and the parser speed decision; ADR 0053 Decision 7.3; this roadmap's invariants.

### MSC-02 — Third engine: dialect key, MySQL native check, isolation, CLI

Reuses the whole harness: `catalogProblems`, `analyzeCatalog` (the memoised parse, `withSetupCache`, `replayFor`, the outcome classifier), `renderReport`, the digest and `--check` logic of `report.ts`, and the structure of `postgresql-native.ts`. Reuses the MySQL server of `libs/mysql/tests/native/` (`startEmbedded`, `resolveServerConfig`, `quoteName`, the database sweep of `withFreshDatabase`), exported as `@uncutsql/mysql/native-testing`.

- [x] `Catalog.dialect` gains `"mysql"`; `analyze.ts` gains the MySQL entries of `parsers` and `replayers` (`dialect` from `@uncutsql/mysql`, imported directly: ADR 0040's opt-in is the CLI's, not the harness's). `package.json` adds `@uncutsql/mysql` (`workspace:*`) and the dev dependency `mysql2` at the version `libs/mysql` pins (`3.24.6`).
- [x] `src/mysql-native.ts`, `embeddedCheck(catalog, progress)`, mirroring `postgresql-native.ts`:
  - Refuses `UNCUTSQL_MYSQL_URL` and `UNCUTSQL_MYSQL=off` with the reason and exit 1, as PostgreSQL's refuses `UNCUTSQL_POSTGRES_URL`: probes change server-wide state (`SET PERSIST` writes `mysqld-auto.cnf`, accounts, tablespaces, plugins), and some stop the server.
  - Starts the embedded 8.4.13.1 server with `startEmbedded`, asserts `VERSION()` is `serverVersion` and the ADR 0009 Decision 1 settings (`sql_mode`, character set and collation defaults, `default_storage_engine`), then records the pinned version `8.4.13.1` (ADR 0009 Decision 1: the archive checksum, not `VERSION()`, identifies the build).
  - **Per probe:** on an admin connection, drop and recreate the probe database `cov_db`; open a new session with `cov_db` as default database; run the item's `setup` (multi-statement text, as the MySQL native tests run it) and then the probe or rejection probe; close the session. Session state (user variables, temporary tables, prepared statements, locks, open transactions, session variables, `USE`) dies with the session. Then drop every database that was not there when the check started, as `withFreshDatabase` does.
  - **Server-wide objects:** the item's `cleanup` runs on the admin connection after each probe, as on PostgreSQL. The field's doc comment says "PostgreSQL and MySQL". Server-wide names in the catalog start with `cov_` (accounts, roles, resource groups, servers, tablespaces, loadable functions); spatial reference system ids use one reserved range (to confirm natively).
  - **Server-state sweep:** at start the check snapshots the server-wide state: accounts and roles (`mysql.user`), `mysql.servers`, `mysql.func`, `mysql.component`, `information_schema.PLUGINS`, `information_schema.RESOURCE_GROUPS`, `information_schema.ST_SPATIAL_REFERENCE_SYSTEMS`, general and undo tablespaces (`information_schema.INNODB_TABLESPACES`), `performance_schema.persisted_variables` and `performance_schema.global_variables`. After each item's last cleanup it compares, and any difference fails the check naming the form, then is restored so the next item starts clean. Variables that change on their own (counters, GTID and binary log positions) are excluded by a list in `mysql-state.ts`, confirmed natively by a five-second idle snapshot with no difference. The tablespace sweep ignores only `ALLOCATED_SIZE`, which a native restart A/B showed changing while tablespace identity, `FILE_SIZE` and `STATE` stayed identical. This is the MySQL counterpart of PostgreSQL's `ALTER SYSTEM RESET` cleanups, checked instead of trusted.
  - **`openTransaction` is checked**, as SQLite's check does: a `DO 0` OK packet immediately after the setup must carry `SERVER_STATUS_IN_TRANS` in its status flags (mysql2's `ResultSetHeader.serverStatus`) exactly when the item sets `openTransaction: true`. Confirmed natively on 8.4.13.1 after `START TRANSACTION`, `BEGIN` and `XA START` (`serverStatus = 3`), and outside a transaction (`serverStatus = 2`). `DO 0` is used because rows of a `SELECT` do not expose `serverStatus` through mysql2's Promise API.
  - **Items that stop or replace the server:** a new item field `ownServer: string` (the reason, like `skipNative`). The check runs such items after all others, each probe on a server of its own: a data directory copied from one initialized at start (faster than `--initialize` per probe), started, then stopped and removed. `SHUTDOWN`, `RESTART` and `CLONE LOCAL DATA DIRECTORY` use it. For `RESTART` the check acts as the supervisor the server needs (the server is started with `MYSQLD_PARENT_PID` and restarted on exit code 16). Native fixtures confirm the OK-then-exit-16 sequence, cleanup on the replacement, and a fast, cause-preserving cleanup when the replacement cannot spawn. `CLONE LOCAL DATA DIRECTORY` is confirmed with `mysql_clone.so`, a `Completed` clone status and a full cloned datadir. `catalogProblems` refuses `ownServer` together with `skipNative`, and on a catalog other than MySQL's.
  - Start options the catalog needs (for example `--secure-file-priv` for the file statements, `--local-infile`) are passed through a new `args` option of `startEmbedded` in `libs/mysql/tests/native/server.ts` (test code; the shared `nativeTesting` defaults leave MariaDB unchanged). None changes a setting ADR 0009 Decision 1 assumes.
- [x] Rejection probes: run after the same setup, each must fail when run, as on PostgreSQL (ADR 0053 Decision 1.4).
- [x] `report.ts`: one native record per server engine, `catalogs/<dialect>/native.json`; `nativeSentence` names the engine (`The probes were checked on MySQL 8.4.13.1…` / `The probes changed since the last check on MySQL: run …`). `--native` checks every registered server catalog; a new `--dialect <name>` restricts `--native` to one. The real MySQL catalog joins the native registry in MSC-03 and the report catalogs in MSC-07. The SQLite and PostgreSQL reports stay byte-identical.
- [x] `validate.ts` accepts `mysql` and runs `mysql-native.ts`.
- [x] Tests (`tests/model.test.ts`, `tests/report.test.ts`): MySQL fixture cases for `modelled`, `not parsed`, `blocked by setup` and `defect`, and `catalogProblems` for `ownServer`. `not modelled yet` and `refused by design` get MySQL cases when MYF gives MySQL `NotModelledYet` and `OpaqueStatement`. A native test of `mysql-native.ts` on a three-item fixture catalog (one cleanup, one sweep failure, one `ownServer` item), skipped under `UNCUTSQL_MYSQL=off` like the MySQL native tests.

**Acceptance:** `node src/validate.ts mysql <fixture>` runs a fixture catalog on 8.4.13.1 and reports parse and model statuses; a probe that leaves an account behind fails the check naming its form; an `ownServer` `SHUTDOWN` probe passes; the SQLite and PostgreSQL reports are unchanged; `pnpm coverage:syntax --check` passes.
**Depends on:** MSC-01
**Design:** ADR 0055 Decision 2; ADR 0053 Decision 1.3 and 1.4; ADR 0009 Decisions 1 and 7; [DEVELOPMENT.md](../../apps/syntax-coverage/DEVELOPMENT.md) (one-document replay, catalog fields).

### MSC-03 — Catalog: tables, types and expressions

Reuses the PostgreSQL catalog's conventions: the `doc(page, anchor)` and `item(form, reference, probes, extra)` helpers, one shared setup per module (`catalogs/mysql/setup.ts`, as `catalogs/sqlite/setup.ts`), forms named after the manual's synopsis, one probe per variant.

- [x] `catalogs/mysql/index.ts` and `setup.ts`; `tables.ts` with the eleven MYT sections of the table above, from `create-table.html`, `create-table-*.html`, `alter-table.html`, `alter-table-partition-operations.html`, `partitioning-*.html`, `rename-table.html`, `drop-table.html`, `create-index.html`, `drop-index.html`, `innodb-*` pages for the table options.
- [x] `expressions.ts` and `types.ts` with the seventeen MYE sections, from the Language Structure chapter (`identifiers.html`, `keywords.html`, `comments.html`, `literals.html`, `user-variables.html`), the Data Types chapter and the Functions and Operators chapter. Ordinary function calls are one form (`Value expressions: function call`), as in the PostgreSQL catalog; functions get forms of their own only where their syntax is special (`TRIM … FROM`, `EXTRACT(unit FROM …)`, `DATE_ADD(… INTERVAL …)`, `CHAR(… USING …)`, `GROUP_CONCAT(… SEPARATOR …)`, `CAST(… AT TIME ZONE …)`, `JSON_VALUE(… RETURNING …)`, `WEIGHT_STRING(… AS …)`, `GET_FORMAT`, `TIMESTAMPADD`).
- [x] Rejection probes where a rule is easy to get too loose: reserved words of 8.4 as bare names; `"x"` as an identifier (no `ANSI_QUOTES`); a space between a built-in function name and its parenthesis (no `IGNORE_SPACE`: `COUNT (*)`, to confirm natively); `||` read as concatenation (no `PIPES_AS_CONCAT`); option combinations the manual forbids (partitioning on a foreign-keyed table, `AUTO_INCREMENT` on a non-key column).
- [x] Each module checked with `node src/validate.ts mysql catalogs/mysql/<module>.ts` on 8.4.13.1; names are lower case only, so `lower_case_table_names` (0 on Linux, 2 on macOS, ADR 0009 Decision 3) cannot change an outcome.

Close-out: the MSC-03 catalog has 28 sections, 417 forms, 879 positive probes and 122 rejection probes; 8 items (12 probes) carry `skipNative` with a reason. All three modules pass `validate.ts` with zero engine failures, the assembled `catalogProblems` is empty, every form links a MySQL 8.4 manual URL, and independent review approved the result. The SQLite and PostgreSQL reports remain byte-identical; three `pnpm coverage:syntax --check` runs took 2.075 s, 2.283 s and 2.073 s, within the 4 s budget.

**Acceptance:** the MYT and MYE modules pass `validate.ts` on 8.4.13.1 with no failure; every form links the manual page it comes from.
**Depends on:** MSC-02
**Design:** ADR 0053 Decision 1; the harness method in [DEVELOPMENT.md](../../apps/syntax-coverage/DEVELOPMENT.md#method).

### MSC-04 — Catalog: queries, data statements and schema objects

Same conventions as MSC-03; reuses the PostgreSQL catalog's split of query clauses (`Query: …` sections) so MYQ can map its milestones onto PGQ's.

- [x] `queries.ts` with the seventeen MYQ sections, from `select.html`, `table.html`, `values.html`, `with.html`, `union.html`, `intersect.html`, `except.html`, `join.html`, `lateral-derived-tables.html`, `index-hints.html`, `partitioning-selection.html`, `optimizer-hints.html`, `select-into.html`, `insert.html`, `insert-on-duplicate.html`, `replace.html`, `update.html`, `delete.html`, `truncate-table.html`, `create-table-select.html`. One form per optimizer hint (its manual entry), measured inside a `SELECT`.
- [x] `objects.ts` with the eight MYO sections, from `create-database.html`, `alter-database.html`, `drop-database.html`, `create-view.html`, `alter-view.html`, `create-trigger.html`, `create-procedure.html`, `alter-procedure.html`, `alter-function.html`, `create-event.html`, `alter-event.html` and the compound-statement pages (`begin-end.html`, `declare-*.html`, `flow-control-statements.html`, `cursors.html`, `signal.html`, `resignal.html`, `get-diagnostics.html`). Compound statements are probed inside `CREATE PROCEDURE` (see "Where probes are measured").
- [x] Probes that need another account (`DEFINER = cov_definer@localhost`, `SQL SECURITY INVOKER`) create it in `setup` and drop it in `cleanup`.
- [x] Rejection probes: clause order (`LIMIT` before `ORDER BY`, `INTO` in the wrong place), `GROUP BY … ASC` (removed in 8.0), `SQL_CACHE`, locking clauses on set operation members, `DECLARE` after a statement in a block, handler declarations before variable declarations.
- [x] Each module checked with `validate.ts` on 8.4.13.1.

Close-out: MSC-04 adds 25 sections, 276 forms, 687 positive probes and 98 rejection probes. Together with MSC-03, the assembled catalog has 53 sections, 693 forms, 1 566 positive probes and 220 rejection probes; 9 items (14 probes) carry `skipNative` with a reason. Both modules pass `validate.ts` with zero engine failures, `catalogProblems` and the exact/whitespace duplicate audits are empty, and independent review approved the result. The SQLite and PostgreSQL reports remain byte-identical and `pnpm coverage:syntax --check` passes. `ALTER DATABASE … READ ONLY = 1` (DATABASE and SCHEMA) remains skipped because the probe succeeds but the current harness cannot drop the read-only database during cleanup; MSC-06 must decide the harness reset. Bodies containing `SET @cov_` are explicitly marked MYS-owned for the MYO-01 counts, and double-quoted `QB_NAME` remains excluded under the pinned sql_mode without `ANSI_QUOTES`.

**Acceptance:** the MYQ and MYO modules pass `validate.ts` on 8.4.13.1 with no failure.
**Depends on:** MSC-02
**Design:** as MSC-03.

### MSC-05 — Catalog: server objects, accounts, operational

The modules that most need MSC-02's isolation. Reuses the PostgreSQL catalog's `roles(...)` helper pattern (setup creates, cleanup drops) for accounts and the other server-wide objects.

- [x] `server-objects.ts` with the five MYC sections (`create-tablespace.html`, `alter-tablespace.html`, `drop-tablespace.html`, `create-spatial-reference-system.html`, `create-resource-group.html`, `set-resource-group.html`, `create-server.html`, `create-function-loadable.html`, `install-plugin.html`, `install-component.html`, and their `ALTER` and `DROP` pages). Plugins and components come from the archive's `lib/plugin` directory (to confirm natively which loadable function library the community archive ships). Confirm natively that 8.4.13.1 refuses each NDB-only form, and record the list in `apps/syntax-coverage/DEVELOPMENT.md`.
- [x] `accounts.ts` with the seven MYP sections (`create-user.html`, `alter-user.html`, `drop-user.html`, `rename-user.html`, `create-role.html`, `drop-role.html`, `set-role.html`, `set-default-role.html`, `grant.html`, `revoke.html`, `set-password.html`). Authentication plugins and multifactor forms use plugins the archive ships (to confirm natively).
- [x] `session.ts` and `administration.ts` with the nineteen MYS sections, from the transactional and locking, prepared statements, replication, table maintenance, `SHOW`, `SET`, other administrative and utility statement pages.
- [x] Proof of the statements that touch the server as a whole:
  - `SET GLOBAL`, `SET PERSIST`, `SET PERSIST_ONLY`: `cleanup` sets the variable back (`SET GLOBAL x = DEFAULT`, `RESET PERSIST x`); the sweep proves it.
  - `SHUTDOWN`, `RESTART`, `CLONE LOCAL DATA DIRECTORY`: `ownServer`.
  - Replication: `CHANGE REPLICATION SOURCE TO`, `CHANGE REPLICATION FILTER`, `START REPLICA` and `STOP REPLICA` run on the main server, which accepts them with no reachable source (the replica threads fail afterwards, the statement succeeds; native-run proven), followed by `RESET REPLICA ALL` in `cleanup`. `PURGE BINARY LOGS`, `RESET BINARY LOGS AND GTIDS`, `FLUSH BINARY LOGS` and `FLUSH LOGS` use `ownServer`: the sweep does not compare binlog files, the binlog index or `mysql.gtid_executed`, so those mutations must not contaminate the main or template server. Other `FLUSH` forms stay on the main server.
  - Statements that need what the embedded server lacks get `skipNative` with the reason, as PostgreSQL's prepared transactions do. This covers `CLONE INSTANCE FROM` (needs a donor over TCP; the embedded server listens on a socket only, ADR 0009 Decision 7), `START GROUP_REPLICATION` (needs a configured group), `ALTER INSTANCE ROTATE INNODB MASTER KEY` (needs a keyring component configured at start), debug-only SHOW forms, missing MFA plugins and the real aggregate example library (`avgcost`/`udf_example.so`, refused with errno 1126 because the archive does not ship it). `BINLOG 'str'` instead uses a real Format Description Event extracted with `mysqlbinlog` and accepted on a disposable target; `IMPORT TABLE` uses a real MyISAM `.sdi`/`.MYD`/`.MYI` pair whose single and multiple imports returned the expected rows and `CHECK TABLE … OK`; `LOAD DATA LOCAL INFILE` streams declared inputs through mysql2.
  - `KILL`: self-targeted and nonexistent-id probes were invalid positives, so the harness opens a disposable second session running `SELECT SLEEP(60)`, renders its numeric id through `{{secondConnectionId}}` in setup and destroys it in `finally`. `KILL QUERY @cov_kill_id`, `KILL @cov_kill_id` and `KILL CONNECTION @cov_kill_id` all passed natively against that real target; this supersedes the original no-second-session assumption.
  - File statements (`LOAD DATA`, `LOAD XML`, `INTO OUTFILE`, `INTO DUMPFILE`): the server starts with a `--secure-file-priv` directory of the check; output files are removed after each probe. Exact paths decided with a native experiment.
  - `HELP`: needs the help tables, which `--initialize` fills (native-run proven).
- [x] Rejection probes: the syntax removed in 8.4 (`SHOW MASTER STATUS`, `SHOW SLAVE STATUS`, `CHANGE MASTER TO`, `START SLAVE`, `RESET MASTER`, native-run proven), `XA` keyword order, `SET` of a variable with both `GLOBAL` and `@@session.`, `GRANT` of a static and a dynamic privilege in invalid places. Environment/session-state and replay-only name refusals are not catalog rejection probes; they belong to the area roadmaps' replay/model tests.
- [x] Each module checked with `validate.ts` on 8.4.13.1; the sweep finds no leftover.

Close-out: MSC-05 adds 31 sections, 285 forms, 892 positive probes and 105 rejection probes. The assembled catalog has 84 sections, 978 forms, 2 458 positive probes and 325 rejection probes; 29 items (60 probes) carry `skipNative` with a concrete reason, 21 items use `ownServer` (6 with `ownServerArgs`) and 7 use `nativeFiles`. Final native runs are server-objects run6 (48 forms/105 positives/6 rejects), accounts run7 (83/209/21), session run6 (50/169/50) and administration run10 (104/409/28), each with zero engine failures, catalog mistakes or sweep differences. The assembled `catalogProblems`, exact/whitespace duplicate and MySQL 8.4 reference audits are empty. The harness now proves real second-session KILL targets, password-change readiness, isolated binlog/GTID mutations, a captured Format Description Event for BINLOG and real single/multiple MyISAM imports with row and `CHECK TABLE` verification. Only environment/state and replay-only name-resolution rejection probes were removed from the new modules and left to the area roadmaps' replay/model tests; static option/domain and unconditional unsupported-capability rejects were retained, and no valid positive probe was removed. Node 24 format, lint, types, syntax-coverage tests (55 passed, 12 skipped), `coverage:syntax --check` and scoped dead-code pass. Full dead-code reports only the two pre-existing stale suppressions at `libs/codec/src/model.ts:43` and `:114`, reproduced on clean HEAD.

**Acceptance:** the MYC, MYP and MYS modules pass `validate.ts` on 8.4.13.1 with no failure and no sweep difference; every `skipNative` and `ownServer` gives a reason.
**Depends on:** MSC-02
**Design:** as MSC-03; MSC-02's isolation.

### MSC-06 — Whole-catalog native proof, rejection probes, digest, native time budget

- [x] `catalogs/mysql/index.ts` assembles the modules in this order: tables, schema objects, server objects, accounts, queries and data statements, session, administration, expressions, types (the PostgreSQL report's order: structure, objects, statements, expressions).
- [x] `catalogProblems` passes: no duplicate section, form or probe text across the catalog.
- [x] `pnpm coverage:syntax --native --dialect mysql` passes on darwin arm64 and writes `catalogs/mysql/native.json` (`{ "digest": …, "server": "8.4.13.1" }`, the same shape and digest function as PostgreSQL's).
- [x] Run it once on linux x64 too (the other pinned platform), to catch platform differences (`lower_case_table_names`, file paths). It is not run in CI, as PostgreSQL's is not.
- [x] Record the native run's duration in `apps/syntax-coverage/DEVELOPMENT.md` and set its budget (confirmed: 129 s on darwin arm64 with `ownServer` items included; budget: 10 minutes). If over, the first lever is server start options that trade durability for speed (`innodb_flush_log_at_trx_commit`, `sync_binlog`), never fewer probes.

Close-out: `report.ts` now validates `mysqlCatalog` with `catalogProblems` before its native run, even before MSC-07 registers the MySQL report, and a regression test asserts the assembled catalog is clean. The assembly audit proves the required nine-module order and empty catalog problems and exact/whitespace duplicates. Both native runs traversed all 978 forms and passed every non-skipped check with no engine failure or sweep difference: darwin arm64 in 129 s (budget: 10 minutes) and Linux x86_64 in 1 890 s on an Ubuntu 24.04 QEMU VM with an x86_64 kernel, Node 24.22.2 `linux-x64`, x86-64 ELF `mysqld` and local ext4 storage. The 29 `skipNative` items covering 60 positive probes stayed skipped for their documented reasons on both platforms. The Linux `native.json` is byte-identical to darwin's (`c8f5d5892dfe66d344bd50331caca1ad4392ecc1dfaf8bc92cfce48d1ffa7442`, server `8.4.13.1`); no platform-specific probe change was needed. The digest covers only catalog JSON, so this byte identity proves catalog consistency, while the separate kernel, Node, ELF, `ldd` and run-log evidence establishes platform provenance. SQLite and PostgreSQL reports remain byte-identical.

**Acceptance:** the whole MySQL catalog passes `--native` with no failure and no sweep difference; `native.json` is committed; the native duration and its budget are recorded.
**Depends on:** MSC-03, MSC-04, MSC-05
**Design:** ADR 0053 Decision 1.3; ADR 0064 Decision 5.1.

### MSC-07 — `docs/syntax-coverage/mysql.md` with Parsed and Modelled, counted owners

Reuses `renderReport` unchanged: the MySQL report has the PostgreSQL report's layout, summary and per-section Parsed and Modelled columns, defects, not-modelled and blocked-by-setup lists, and rejection probes (ADR 0055 Decision 3).

- [x] `report.ts` adds `mysqlCatalog` to `catalogs`; `pnpm coverage:syntax` writes `docs/syntax-coverage/mysql.md` ("MySQL 8.4 syntax coverage", "The probes were checked on MySQL 8.4.13.1…").
- [x] Replace the estimates of [Report sections and owners](#report-sections-and-owners) with the counted forms and probes, and the parsed and modelled figures per section, as `postgresql-operational.md`'s scope table does. Check the first measurement against [what was expected](#what-the-first-measurement-is-expected-to-show); a large gap is explained here.
- [x] List the model defects the first report shows, grouped by owning roadmap, in this roadmap's status for MSC-07, so MYF and the area roadmaps start from them.
- [x] Time budget: `pnpm coverage:syntax --check`, three runs, within the MSC-01 budget; record the median in `DEVELOPMENT.md`.

Close-out: `report.ts` registers `mysqlCatalog` and the generated report has the required title, native sentence and Parsed/Modelled tables for all 84 sections. The counted section and owner tables above replace the estimates and distinguish raw probe counts from form-weighted shares; the 18.6% Parsed result versus the 10–15% estimate is explained above. The named `postgresql-operational.md` scope table is not present on this branch, so the replacement follows the same counted scope-table purpose and the area roadmaps' table style. Three `pnpm coverage:syntax --check` runs took 2.447 s, 2.351 s and 2.502 s; the 2.447 s median is recorded in `DEVELOPMENT.md`, within the 4 s budget. Node 24 format, lint and types pass; the app suite with `UNCUTSQL_MYSQL=off` passes 56 tests and skips 12; the final coverage check, nine-module assembly order, catalog problems, exact/whitespace duplicate and MySQL 8.4 reference audits pass. The catalog digest remains `c8f5d5892dfe66d344bd50331caca1ad4392ecc1dfaf8bc92cfce48d1ffa7442`; scoped fallow is clean and full fallow exits 0 with only the two pre-existing stale suppressions at `libs/codec/src/model.ts:43` and `:114`. SQLite and PostgreSQL reports and the MySQL native record stay byte-identical. No catalog or native-harness behavior changed, so the MSC-06 native proof remains current and no native rerun was needed. Independent review approved the result with no findings.

**First-report hand-over.** MSC-07 records these outcomes but does not fix them (ADR 0055 Decision 1). The six model defects are grouped by the roadmap that owns the form:

- **MYT — 3 defects.**
  - `CREATE TABLE`, form `CREATE TABLE tbl_name (create_definition, ...)`: `CREATE TABLE cov_db.cov_ct (a INT)` gets `UndeclaredNamespace` because no earlier `CREATE DATABASE` declares `cov_db`. The native harness creates `cov_db` before every probe, but static replay does not yet declare it. MYT owns the form; MYF-03 owns the shared managed-database, qualified-name dependency and seeded-external context needed by the fix.
  - `ALTER TABLE: options, ALGORITHM and LOCK`, form `ALTER TABLE ... [DEFAULT] CHARACTER SET [=] charset_name [COLLATE [=] collation_name]`: `ALTER TABLE cov_t CHARACTER SET=utf8mb4` and `ALTER TABLE cov_t DEFAULT CHARACTER SET utf8mb4 COLLATE=utf8mb4_bin` get `IncompatibleChange`: column `b` has no known CHARACTER SET and must be redefined in the same statement. This is the local default-charset alteration in `libs/mysql/src/model/alterations.ts`; MYT owns it.
- **MYE — 3 defects.**
  - `Lexical structure`, form `Reserved word after a qualifier period`: `CREATE TABLE cov_db.interval (a INT);` gets the same `UndeclaredNamespace` and has the same MYF-03 shared-context dependency; MYE owns the lexical form.
  - `Data types: string, ENUM and SET`, form `CHARACTER SET binary`: `CREATE TABLE cov_t (c VARCHAR(10) CHARACTER SET binary);` and `CREATE TABLE cov_t (c TEXT CHARACTER SET binary);` get `InvalidDataType` and are told to use BINARY, VARBINARY or BLOB. ADR 0068 Decision 6.4 explicitly assigns their decoding to MYE.

No other roadmap owns a model defect. Two further probes are blocked by setup in MYT's `CREATE INDEX and DROP INDEX`: their setup creates a MEMORY table, which the dialect does not parse yet. One probe in MYO's `Views` is blocked by its `CREATE TEMPORARY TABLE` setup; MYT owns that setup form and MYO owns the view probe. The report also lists 36 accepted rejection probes, owned by MYT (25), MYE (7) and MYO (4); they are parse coverage work for those roadmaps, not model defects.

**Acceptance:** the committed MySQL report shows both columns for every section; the section table here carries the counted figures; the run is within budget.
**Depends on:** MSC-06
**Design:** ADR 0055 Decisions 1 to 3; ADR 0064 Decision 5.2 and 5.3.

### MSC-08 — `--check` and tests, documentation, README link, release

- [x] `pnpm coverage:syntax --check` covers `mysql.md` (it does once the catalog is in `catalogs`); `tests/report.test.ts` checks that the three reports are current, without a MySQL server (the record is read, as for PostgreSQL).
- [x] `apps/syntax-coverage/DEVELOPMENT.md`: MySQL in the intro, the commands (`--native` for both server engines, `--dialect`, why `UNCUTSQL_MYSQL_URL` is refused), the catalog fields (`cleanup` on MySQL, `ownServer`), the sweep, the layout of `catalogs/mysql/`, the NDB exclusions, the time budgets.
- [x] Root README: link the MySQL syntax report from the experimental dialects section ("How much of MySQL 8.4's grammar the dialect parses is measured form by form: [MySQL](docs/syntax-coverage/mysql.md)"). The experimental banner stays until MYS closes (ADR 0064 Decision 8). `libs/mysql/README.md` links the report too.
- [x] ADR 0053's Context and ADR 0064's Context get the first MySQL figures.
- [x] Changeset for `@uncutsql/syntax-coverage` (and `@uncutsql/mysql` if its test harness exports changed).
- [x] `pnpm verify` passes.

**Verification status — complete.** The initial exact `pnpm verify` on Node 24.22.2 (SQLite 3.53.4) exited 1 in five packages unrelated to the MSC-08 edits; a clean archive of HEAD `033b6f99` reproduced the same 230 normalized failing test names and 678 `spawn cmake ENOENT` messages. Following the decision to fix that baseline, CMake 4.5.2 is installed and the SQLite compatibility changes are applied. The final exact `pnpm verify`, run with Node 24.22.2 and Homebrew's CMake on `PATH`, exited 0: dead-code, format, lint and type checks passed, followed by 11 884 passing tests and 25 skipped tests across the 27 workspace test suites. This includes libsql (313), demo (93), `mariadb` (386), `mariadb-driver` (105), `sqlite` (1 641), `sqlite-driver` (180), D1 (67), D1-driver (110, 14 skipped) and libsql-driver (123). The baseline fix conservatively refuses SQLite foreign-key drops on every version because the measured engine versions disagree; it does not change generated migrations.

**Acceptance:** `pnpm verify` passes; the README and `DEVELOPMENT.md` link and describe the MySQL report; MYF can start from the committed figures.
**Depends on:** MSC-07
**Design:** ADR 0064 Decisions 5 and 8.

## Later, out of scope

- Making any MySQL section parse or model: the MYF to MYS roadmaps (ADR 0064 Decision 7).
- A MariaDB catalog or report (ADR 0064, MariaDB decision).
- NDB Cluster forms, until a pinned server that runs them exists.
- `CLONE INSTANCE FROM` and group replication proven on a pair of embedded servers over loopback TCP, if the `skipNative` count of MSC-05 makes it worth the departure from ADR 0009 Decision 7's socket-only server.
- Replaying a shared setup once instead of per probe in `analyze.ts` (planned for a later roadmap since 2026-12-15); MSC takes it only if the MySQL catalog cannot otherwise stay within the report-run budget.
- Running `--native` in CI.
