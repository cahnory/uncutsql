# MySQL operational roadmap

## Goal and scope

After the [MySQL accounts and privileges roadmap](mysql-accounts-privileges.md), the MySQL dialect parses and models every report section except what a migration does around its schema: transactions and `XA`, session settings, prepared statements, `HANDLER`, `DO` and `CALL`, `SHOW`, `EXPLAIN`, file loading, table maintenance and server administration. This is the last MySQL roadmap. It brings these sections to 100% parsed and 100% modelled, as [ADR 0072](../adr/0072-mysql-operational-statements.md) decides and [ADR 0055 Decision 3.4](../adr/0055-model-coverage.md#decision-3--where-it-is-reported) measures, and it ends MySQL's experimental status ([ADR 0064 Decision 8](../adr/0064-mysql-full-grammar.md#decision-8--experimental-status)).

| Section                                               | Forms             | Probes            |
| ----------------------------------------------------- | ----------------- | ----------------- |
| `Transactions`                                        | counted at MYS-01 | counted at MYS-01 |
| `XA transactions`                                     | counted at MYS-01 | counted at MYS-01 |
| `LOCK TABLES and LOCK INSTANCE`                       | counted at MYS-01 | counted at MYS-01 |
| `Session: SET and USE`                                | counted at MYS-01 | counted at MYS-01 |
| `Prepared statements`                                 | counted at MYS-01 | counted at MYS-01 |
| `HANDLER`                                             | counted at MYS-01 | counted at MYS-01 |
| `DO and CALL`                                         | counted at MYS-01 | counted at MYS-01 |
| `SHOW: objects and metadata`                          | counted at MYS-01 | counted at MYS-01 |
| `SHOW: server status, logs and replication`           | counted at MYS-01 | counted at MYS-01 |
| `DESCRIBE, EXPLAIN and HELP`                          | counted at MYS-01 | counted at MYS-01 |
| `LOAD DATA, LOAD XML and INTO OUTFILE`                | counted at MYS-01 | counted at MYS-01 |
| `Table maintenance`                                   | counted at MYS-01 | counted at MYS-01 |
| `Key cache`                                           | counted at MYS-01 | counted at MYS-01 |
| `Server administration: FLUSH, RESET, KILL, SHUTDOWN` | counted at MYS-01 | counted at MYS-01 |
| `CLONE`                                               | counted at MYS-01 | counted at MYS-01 |
| `Replication: source`                                 | counted at MYS-01 | counted at MYS-01 |
| `Replication: replica`                                | counted at MYS-01 | counted at MYS-01 |
| `Group replication`                                   | counted at MYS-01 | counted at MYS-01 |
| `ALTER INSTANCE and IMPORT TABLE`                     | counted at MYS-01 | counted at MYS-01 |

The forms come from the MySQL coverage catalog (MSC). The roadmap also takes every item the earlier MySQL roadmaps left to "the operational roadmap": `INTO OUTFILE` and `INTO DUMPFILE` (ADR 0066); `USE` and `SET sql_mode`, `NotModelledYet` until now (ADR 0064 Decisions 4.1 and 4.2); the replay side of ADR 0068's `sql_mode` reading rule; `CALL`, `EXECUTE` and `PREPARE … FROM @var` (ADR 0064 Decision 4); and any driver path ADRs 0065 to 0071 hand over. MYS-01 lists them and counts the figures.

Expected at MYS-07: the MySQL report reads **100% parsed and 100% modelled**, refused by design included, except probes blocked by setup by construction, which MYS-01 lists from the earlier roadmaps. MySQL is then no longer experimental.

Decided 2026-12-18 while drafting (Claude, under the user's delegation; open to the user's review). The PostgreSQL operational draft (PGS) is carried form by form; ADR 0072 departs only where MySQL's engine differs:

- **Transactions follow ADR 0053 Decision 4 and PGS,** as SQLite does, but a rollback restores data only: settings, prepared statements, handlers and temporary tables are not transactional in MySQL, and non-transactional engines keep their writes (ADR 0072 Decision 3).
- **Implicit commits are commits in replay.** A statement of MySQL's implicit-commit list ends the open transaction; a later `COMMIT` or `ROLLBACK` then ends nothing and is `UnmatchedTransaction`, naming the statement that committed (ADR 0072 Decision 4, open question 1).
- **`XA` carries PostgreSQL two-phase commit,** with MySQL's state machine (ADR 0072 Decision 5).
- **System variables are checked against a generated catalog of 8.4.13.1;** the ones that change later statements are modelled (`foreign_key_checks`, `unique_checks`, `autocommit`, `completion_type`, structural defaults, `sql_require_primary_key`, `sql_safe_updates`, …). `SET … = DEFAULT` of a modelled variable is refused by design: it gives the server's value (ADR 0072 Decision 6).
- **`sql_mode`:** a mode that changes how SQL is read is refused by design (ADR 0068's reading rule); every other mode is replay state the fit guards read. **`USE`** is modelled like `search_path`; **connection charsets** make values inexact (ADR 0072 Decision 7). User variables hold known or `Opaque` values (Decision 8), which reads `mysqldump` headers.
- **`PREPARE … FROM 'text'` is modelled like PostgreSQL `PREPARE … AS`,** `EXECUTE` is its statement; `FROM @var` and `CALL` are refused by design (ADR 0072 Decisions 9, 11).
- **`HANDLER` carries PostgreSQL cursors; `LOAD DATA` and `INTO OUTFILE` carry `COPY`; `LOCK TABLES` carries `LOCK`; maintenance and `EXPLAIN` carry PGS** (ADR 0072 Decisions 10 to 15).
- **Server administration, replication and global settings are environment statements,** refused in schema files; `BINLOG`, `IMPORT TABLE` and `CLONE INSTANCE` are refused by design (ADR 0072 Decisions 6.6, 16).
- **The driver keeps one statement at a time** (ADR 0010 Decision 3) and reads statements with the dialect. It allows constant session statements, author transaction blocks as the bounds of ADR 0065's groups, savepoints inside groups, `SHOW`, `EXPLAIN`, `ANALYZE`, `CHECK`, `CHECKSUM` and `OPTIMIZE TABLE`. It re-runs the session statements before a resume point and restores its own session before each migration. It refuses for good `XA`, `LOCK TABLES`, `FLUSH`, `HANDLER`, `LOAD DATA`, `INTO OUTFILE`, `REPAIR TABLE`, the locking functions, global settings, reading `sql_mode` changes and server administration (ADR 0072 Decisions 17, 18).

## Architectural invariants

1. **The engine is the reference.** A form is in scope when MySQL 8.4.13.1 accepts and runs it. The coverage catalog lists the forms; a probe added to it is checked on the pinned server first (`pnpm coverage:syntax --native`). Refusals mirror MySQL's, with its messages and error numbers, except the ones ADR 0072 makes stricter on purpose.
2. **Typed and canonical.** Every form parses to a typed AST node whose codec encodes it back canonically. No generic fallback reads an unknown statement, option or variable value as tokens.
3. **Never ignored, sound before exact.** Every parsed statement gets its ADR 0053 class and its effect in replay, in the data-flow model where it reads or writes, and in `diff` and `generate` where it changes a property. A setting, a position, a file or a server-side effect that replay cannot know is never assumed.
4. **Session state is per document.** A transaction, a setting, a user variable, the current database, a prepared statement, a handler or a table lock never spans files; each migration starts from the driver's session values.
5. **One step or group at a time.** A migration runs as ADR 0010 Decision 3's steps and ADR 0065's groups, with progress and resumption; an author's transaction block sets a group's bounds; session statements are re-established on resumption.
6. **One snapshot per statement.** The flows of a statement read the state before it (ADR 0054 Decision 2); `EXECUTE` and `EXPLAIN ANALYZE` take the flows of the statement they run, at their position.
7. **One language.** Replay refuses no statement because of the file it is in (ADR 0036 Decision 2.1); the transaction rules apply to every document.
8. **Shared before copied** (ADR 0064 Decision 3). Transaction replay, the codes and the harness field PGS added in `libs/postgresql` or `apps/syntax-coverage` move to `@uncutsql/core` or the harness's shared code before MySQL uses them; PostgreSQL's output stays byte-identical.
9. **Generated migrations unchanged.** `generate` writes no operational statement; generator output stays byte-identical for every schema.
10. **The report is current.** A change to what parses or what replay models regenerates `docs/syntax-coverage/mysql.md` in the same task; `pnpm coverage:syntax --check` fails otherwise.
11. **Parser speed has a budget,** set at MYS-01 from `pnpm bench:dialects` and checked at MYS-07 (ADR 0064 Decision 10).
12. **MariaDB keeps passing** (ADR 0064 Decision 9): its hooks refuse the forms MariaDB does not accept, and its driver keeps today's allowlist.
13. **No backward compatibility.** A changed message, AST shape, driver allowlist or session behaviour replaces the old one.
14. **Catalogs are not bent to the measure.** A setup may be rewritten only to an equivalent the server still runs; a probe is never removed or simplified to make it parse or model.

## Milestones

| ID     | Owner                  | Depends on     | Deliverable                                                                                              | Relative effort | Status  |
| ------ | ---------------------- | -------------- | -------------------------------------------------------------------------------------------------------- | --------------- | ------- |
| MYS-01 | Docs                   | —              | ADR 0072 accepted, speed budget, form counts, hand-over, native facts                                    | Low             | ⬜ Todo |
| MYS-02 | MySQL / harness / core | MYS-01         | Transactions, savepoints, `XA`, implicit commits                                                         | Medium          | ⬜ Todo |
| MYS-03 | MySQL                  | MYS-02         | Session: `SET`, `USE`, user variables, `sql_mode`, character sets                                        | Medium–high     | ⬜ Todo |
| MYS-04 | MySQL                  | MYS-03         | Prepared statements, `HANDLER`, `DO`, `CALL`, `LOAD DATA`, `INTO OUTFILE`, `LOCK TABLES`                 | Medium          | ⬜ Todo |
| MYS-05 | MySQL                  | MYS-02         | `SHOW`, `DESCRIBE`, `EXPLAIN`, `HELP`, table maintenance, key caches, server administration, replication | Medium          | ⬜ Todo |
| MYS-06 | Driver                 | MYS-04, MYS-05 | What a migration may run: dialect-read allowlist, blocks, session re-establishment and restore           | Medium–high     | ⬜ Todo |
| MYS-07 | Harness / all          | MYS-02..06     | Rejection probes, 100%, experimental flag removed, documentation, release                                | Medium          | ⬜ Todo |

```mermaid
flowchart TD
    S1[MYS-01 ADR 0072] --> S2[MYS-02 Transactions, XA, implicit commits]
    S2 --> S3[MYS-03 SET, USE, sql_mode]
    S3 --> S4[MYS-04 Prepared, HANDLER, DO, CALL, LOAD, LOCK TABLES]
    S2 --> S5[MYS-05 SHOW, EXPLAIN, maintenance, administration]
    S4 & S5 --> S6[MYS-06 Driver allowlist and resumption]
    S6 --> S7[MYS-07 Rejection probes, 100%, not experimental]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### MYS-01 — ADR 0072 accepted, speed budget, form counts, hand-over, native facts

- [ ] Check ADR 0072 against the code as it is then: `libs/mysql/src/database.ts`, the lexer, the codecs, the driver's `script.ts`, `connection.ts`, `history.ts`, `progress.ts` and `index.ts`, the harness's MySQL native check, and where the PGS and PGP codes and `transactionReplay` live. Correct "Code this relies on" where it is wrong.
- [ ] Count forms and probes per section from the MySQL report and fill the Goal and scope table.
- [ ] Check what the eight earlier MySQL roadmaps left: every other section reads 100% parsed and 100% modelled except their probes blocked by setup by construction (list them); the forms handed here parse and are blocked or `NotModelledYet` as stated; list every remaining `NotModelledYet` use in `libs/mysql/src` and its owner. A leftover that belongs to an earlier roadmap returns rescope.
- [ ] Check natively on 8.4.13.1 the facts ADR 0072 marks "to confirm natively", first of all: the implicit-commit list (and that `CREATE`/`DROP TEMPORARY TABLE` and `RESET PERSIST` do not commit); what a rollback keeps (settings, prepared statements, handlers, temporary tables, `MyISAM` writes); DDL in a `READ ONLY` transaction; `AND CHAIN RELEASE`; savepoint name case; the default database `EXECUTE` resolves under after `USE`; the type of a `?` parameter; which statements `EXPLAIN ANALYZE` runs, writes included; the DDL checks `foreign_key_checks = 0` skips; `LOCK TABLES` on views; which statements close handlers; the error numbers of the refusal table. Record the results in ADR 0072; if one contradicts a decision, return rescope.
- [ ] Confirm that ADR 0065's transaction groups landed as ADR 0072 Decision 17.5 builds on them, and agree with ADR 0067 on temporary tables that outlive their group (ADR 0072 Decision 18.4, open question 9); otherwise return rescope.
- [ ] Record the answers to ADR 0072's open questions (the user's, or the drafted ones).
- [ ] Confirm ADR number 0072 is free on `origin/main` and every `roadmap/*` branch; renumber if not.
- [ ] Mark ADR 0072 **Accepted** with the date, linking this roadmap.
- [ ] Record `pnpm bench:dialects` for MySQL and set the speed budget in `libs/mysql/DEVELOPMENT.md`, as the earlier MySQL roadmaps did; record the `pnpm coverage:syntax` run time.

**Acceptance:** ADR 0072 is Accepted, cites existing paths, records the native checks; the form counts and the hand-over list are confirmed; the baseline and budgets are recorded.
**Depends on:** —
**Design:** ADR 0072, ADR 0064, this roadmap's invariants.

### MYS-02 — Transactions, savepoints, `XA`, implicit commits

Reuses PGS-02's replay of transactions and two-phase commit and SQLite's `transactionReplay`, moved to core if PGS left it per dialect.

- [ ] Every form of `Transactions` and `XA transactions` (ADR 0072 Decisions 3.1, 5.1).
- [ ] Replay: save, commit, rollback and `ROLLBACK TO` as PGS and SQLite, restoring data only; non-transactional engines keep their writes; savepoint names replace; `AND CHAIN`, `RELEASE` as a new session; `READ ONLY` and `ReadOnlyTransaction`; `UnmatchedTransaction` (Decision 3).
- [ ] The implicit-commit list as data in `libs/mysql`, a native test per entry; replay commits before each listed statement, and the `UnmatchedTransaction` message names it (Decision 4.1, 4.2).
- [ ] `InTransactionBlock` and `UnmatchedTransaction` for the forms MySQL refuses in or out of a transaction (Decisions 4.3, 4.4).
- [ ] `XA` state machine, holds per `xid`, `ONE PHASE`, `OpaqueStatement` for an unknown `xid` (Decision 5).
- [ ] `autocommit` and `completion_type` effects, read from the session state MYS-03 completes (Decision 3.7).
- [ ] Harness: `oneDocument` (PGS settled question 1) for MySQL items whose setup leaves a transaction, an `XA` branch, a setting, a user variable, a prepared statement, a handler or a table lock; the native check reads them from `performance_schema` after the setup (tables to choose at the task) and fails when the field disagrees.

**Acceptance:** the coverage report shows `Transactions` and `XA transactions` covered and modelled, `XA COMMIT` of an unknown `xid` as refused by design. Native tests compare the data after `ROLLBACK`, `ROLLBACK TO`, an implicit commit and `XA COMMIT` with replay's; a test per refusal.
**Depends on:** MYS-01
**Design:** ADR 0072 Decisions 3 to 5; ADR 0053 Decision 4; PGS Decisions 3 and 4.

### MYS-03 — Session: `SET`, `USE`, user variables, `sql_mode`, character sets

Reuses PGS-03's parameter catalog, lifetimes and modelled settings; the catalog generator is shared with PostgreSQL's where its shape allows.

- [ ] Every form of `Session: SET and USE` not parsed yet: every scope and `@@` spelling, `:=`, `DEFAULT`, expressions, several assignments, structured and component names, `SET NAMES`, `SET CHARACTER SET`, `RESET PERSIST`, `USE` (ADR 0072 Decisions 6.1, 7).
- [ ] The system variable catalog of 8.4.13.1 (scope, dynamic, type, members, bounds), generated and checked by a native test; `UndeclaredParameter` and `IncompatibleChange` (Decision 6.2).
- [ ] Lifetimes per document, not undone by rollbacks; `SET … = DEFAULT` of a modelled variable refused by design (Decision 6.3).
- [ ] The modelled variables of Decision 6.4, each wired to the rule it changes, with ADR 0067 and ADR 0068 for the structural defaults; values made inexact by Decision 6.5's variables and the connection charsets (Decision 7.4).
- [ ] `sql_mode`: members checked; reading modes refused by design at every scope and in `SET_VAR` hints (ADR 0068's rule); the other modes as replay state the `CREATE TABLE` checks and the fit guards read (Decision 7.1 to 7.3). The `NotModelledYet` of `SET sql_mode` goes.
- [ ] `USE` in name resolution and creation; `DROP DATABASE` of the current one (Decision 7.5). The `NotModelledYet` of `USE` goes.
- [ ] User variables with known or `Opaque` values; computed `SET` values through the shared expression engine (Decisions 6.9, 8).
- [ ] `GLOBAL`, `PERSIST`, `PERSIST_ONLY`, `RESET PERSIST` as environment statements, `UnmanagedClusterObject` in schema files, `partial_revokes` and `mandatory_roles` left to ADR 0071's model (Decision 6.6).

**Acceptance:** the coverage report shows `Session: SET and USE` covered and modelled. A `mysqldump` file of the demo schema replays as a schema file. Native tests: name resolution after `USE`; a forward foreign key under `foreign_key_checks = 0`; `sql_require_primary_key` and `sql_generate_invisible_primary_key` on `CREATE TABLE`.
**Depends on:** MYS-02
**Design:** ADR 0072 Decisions 6 to 8; ADR 0068; ADR 0053 Decision 4.3; PGS Decision 5.

### MYS-04 — Prepared statements, `HANDLER`, `DO`, `CALL`, `LOAD DATA`, `INTO OUTFILE`, `LOCK TABLES`

Reuses PGS-04 (prepared statements, cursors), PGS-05 (`COPY`) and PGS-07 (`LOCK`, `CALL`); `DO` reuses ADR 0066's select-list flows.

- [ ] `PREPARE … FROM 'text'` parsed as a statement of the dialect, `?` typed from context; `EXECUTE … USING`; `DEALLOCATE`/`DROP PREPARE`; replacement of a reused name; `UndeclaredPreparedStatement`; `FROM @var` refused by design (ADR 0072 Decision 9).
- [ ] `HANDLER` every form: open, close, `READ` as a `filtered` query, `DuplicateCursor`, `UndeclaredCursor`, `UndeclaredIndex` (Decision 10).
- [ ] `DO` as a data statement; `CALL` names and arguments checked, then `OpaqueStatement` (Decision 11).
- [ ] `LOAD DATA` and `LOAD XML` as `insert` flows (`REPLACE`, `IGNORE`, `LOCAL` coercion refused unless fit is proven); `INTO OUTFILE` and `INTO DUMPFILE` as reads (Decision 12).
- [ ] `LOCK TABLES`, `UNLOCK TABLES` and the locked-tables rules; `LOCK INSTANCE FOR BACKUP`, `UNLOCK INSTANCE` (Decision 13.1 to 13.3).

**Acceptance:** the coverage report shows `Prepared statements`, `HANDLER`, `DO and CALL`, `LOAD DATA, LOAD XML and INTO OUTFILE` and `LOCK TABLES and LOCK INSTANCE` covered and modelled, `CALL` and `PREPARE … FROM @var` as refused by design. Data-flow tests cover `LOAD DATA` with `@var` and `SET`, `EXECUTE … USING` of an `UPDATE`, and a statement on an unlocked table under `LOCK TABLES`.
**Depends on:** MYS-03
**Design:** ADR 0072 Decisions 9 to 13; PGS Decisions 6 to 8, 10.4, 12.

### MYS-05 — `SHOW`, `DESCRIBE`, `EXPLAIN`, `HELP`, table maintenance, key caches, server administration, replication

Reuses PGS-06 and PGS-07 (maintenance, `EXPLAIN`) and SQLite's `EXPLAIN` snapshot; the administration and replication forms are parse-and-check only, with PGP's environment handling.

- [ ] Every `SHOW` form, names checked, `WHERE` columns from a list generated on the pinned server (ADR 0072 Decision 14.1, 14.2).
- [ ] `DESCRIBE`, `EXPLAIN` every format with `INTO @var` and `FOR CONNECTION`, `EXPLAIN ANALYZE` with its statement's effect, `HELP` (Decision 14.3 to 14.6).
- [ ] `ANALYZE` with histograms, `CHECK`, `CHECKSUM`, `OPTIMIZE`, `REPAIR TABLE`, `CACHE INDEX`, `LOAD INDEX INTO CACHE`; names checked; cost preview for `OPTIMIZE` and `REPAIR` (Decision 15).
- [ ] `FLUSH` every option, its locking forms (Decision 13.4); `KILL`, `RESET`, `SHUTDOWN`, `RESTART`, `CLONE`, `ALTER INSTANCE`, replication and group replication statements, `PURGE BINARY LOGS` as environment statements; `BINLOG`, `IMPORT TABLE`, `CLONE INSTANCE` refused by design (Decision 16).

**Acceptance:** the coverage report shows `SHOW: objects and metadata`, `SHOW: server status, logs and replication`, `DESCRIBE, EXPLAIN and HELP`, `Table maintenance`, `Key cache`, `Server administration: FLUSH, RESET, KILL, SHUTDOWN`, `CLONE`, `Replication: source`, `Replication: replica`, `Group replication` and `ALTER INSTANCE and IMPORT TABLE` covered and modelled. Tests cover the name checks, `EXPLAIN ANALYZE` of a write, and a write under `FLUSH TABLES WITH READ LOCK`.
**Depends on:** MYS-02
**Design:** ADR 0072 Decisions 13.4, 14 to 16; PGS Decisions 9, 10; PGP.

### MYS-06 — What a migration may run: dialect-read allowlist, blocks, session re-establishment and restore

Reuses PGS-08's AST-based allowlist (PGS settled question 2) and ADR 0010's progress and resumption.

- [ ] The driver parses each split statement with `@uncutsql/mysql` and applies ADR 0072 Decision 17.3's outcomes; refused forms fail before any statement runs, naming the statement and what to write instead. The leading-key-word checks of `script.ts` go (unless ADR 0065 removed them).
- [ ] Author `START TRANSACTION`/`BEGIN` … `COMMIT` as the bounds of an ADR 0065 group, not sent as written; savepoints inside groups; a block holding an implicit commit or ending with `ROLLBACK` refused (Decision 17.5).
- [ ] A temporary table used after the group that creates it refused before the run (Decision 18.4).
- [ ] Locking functions refused in any statement (Decision 17.6).
- [ ] Resumption re-runs the session statements before the resume point (Decision 18); before each migration the driver restores its session: `setUpSession`, `USE`, deallocations, user variables, the variables the previous migration set (Decision 17.4).
- [ ] `@uncutsql/mariadb-driver` keeps today's allowlist through its profile (Decision 17.7); its tests pass.
- [ ] Native tests per refusal, and one migration per allowed family (a block with a savepoint rolled back to, `SET foreign_key_checks`, `USE`, `PREPARE` and `EXECUTE`, `ANALYZE TABLE … UPDATE HISTOGRAM`, `OPTIMIZE TABLE`, `EXPLAIN ANALYZE`), each applied and compared with replay; an interrupted run after a `USE` and a `SET` resumes with them re-established; a second migration starts from the driver's session.

**Acceptance:** the driver refuses every form Decision 17.3 refuses and runs every form it allows; resumption gives the session replay predicts; `libs/mysql-driver/README.md` lists both with their reasons.
**Depends on:** MYS-04, MYS-05
**Design:** ADR 0072 Decisions 17, 18; ADR 0010 Decision 3; ADR 0046 Decision 2.1; ADR 0039.

### MYS-07 — Rejection probes, 100%, experimental flag removed, documentation, release

- [ ] MySQL rejection probes for these sections where a rule is easy to get too loose: `SAVEPOINT` and `ROLLBACK TO` without a name, `XA START` without an `xid`, `SET GLOBAL @v = 1`, `SET @@x.y.z = 1`, `PREPARE p FROM SELECT 1` (unquoted), `EXECUTE p USING 1` (not a variable), `HANDLER t READ` without a direction, `DO` without an expression, `LOAD DATA INTO TABLE t` without `INFILE`, `FLUSH TABLES WITH READ LOCK FOR EXPORT`, `KILL` without an id, `SHOW TABLES FROM` without a database, `EXPLAIN ANALYZE FOR CONNECTION 1`, the removed `SLAVE` and `MASTER` spellings, forms the grammar diagrams suggest that MySQL refuses. Checked with `--native`.
- [ ] The end state of ADR 0072 Decision 20, on the regenerated report, with the final figures recorded in ADR 0072: every section 100% parsed and 100% modelled, no defect, no probe not modelled yet, only the listed probes blocked by setup; no rejection probe accepted; `NotModelledYet` has no use left in `libs/mysql/src`.
- [ ] `pnpm bench:dialects` within the MYS-01 budget; `pnpm coverage:syntax` within its budget.
- [ ] MySQL is no longer experimental (ADR 0064 Decision 8, ADR 0072 Decision 20.3): `experimental: true` removed from `libs/mysql/src/dialect.ts` and `libs/mysql-driver/src/index.ts`; the `"experimental": "mysql"` entry of `libs/cli/src/official-plugins.json` and its test updated; MariaDB keeps its flag; a CLI test shows `experimentalDialect: "mysql"` ignored.
- [ ] Documentation: the root README moves MySQL out of the caution banner, the experimental table and "Experimental packages", next to SQLite and PostgreSQL with its report link and support table row; `libs/mysql/README.md` covers transactions, implicit commits, settings, `USE`, prepared statements, `HANDLER`, `LOAD DATA`, maintenance, `EXPLAIN` and the known limits of ADR 0072 (values that depend on server settings, `SET … = DEFAULT`, histograms not modelled); `libs/mysql-driver/README.md` covers what a migration may run, blocks, resumption of session state and the session restore; `libs/mysql/DEVELOPMENT.md` lists the modelled variables (ADR 0053 Decision 4.3).
- [ ] Changesets for each changed package; the MySQL ones are `major`, with a `Breaking:` line per concern (AST, classes, the driver allowlist, the session restore, the experimental flag removed).

**Acceptance:** `pnpm verify` passes; the MySQL report reads 100% parsed and 100% modelled except the listed blocked probes; the CLI loads `@uncutsql/mysql` and `@uncutsql/mysql-driver` without an opt-in; ADR 0072 lists the final figures.
**Depends on:** MYS-02, MYS-03, MYS-04, MYS-05, MYS-06
**Design:** ADR 0053, ADR 0055, ADR 0064 Decision 8, ADR 0072, ADR 0040.

## Later, out of scope

- `PREPARE … FROM @var` modelled when replay knows `@var` as a constant string (ADR 0064 Decision 4 keeps it opaque).
- Histograms as a column property, diffed and generated, if users ask (ADR 0072 open question 5).
- An isolation level for an author's transaction block, if data migrations need one; today the driver refuses every transaction mode.
- One opt-in for driver refusals, designed once for every dialect (carried from the SQLite `ATTACH` decision, MCV B): scope, declared in the project configuration, guarantees kept.
- `LOAD DATA` from data the migration carries; data migrations keep their own path (ADR 0046, ADR 0047).
- Running `XA`, replication, `CLONE`, server administration and global settings from migrations; reading procedure bodies called by `CALL`.
- MariaDB's operational forms and its driver allowlist (ADR 0064 Decision 9).
