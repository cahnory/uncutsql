# PostgreSQL operational roadmap

## Goal and scope

After the [PostgreSQL tables roadmap](postgresql-tables.md), the [PostgreSQL types and expressions roadmap](postgresql-types-expressions.md), the [PostgreSQL schema objects roadmap](postgresql-schema-objects.md), the [PostgreSQL catalog objects roadmap](postgresql-catalog-objects.md) and the [PostgreSQL roles and privileges roadmap](postgresql-roles-privileges.md), the PostgreSQL dialect parses about 90.9% of PostgreSQL 18's grammar and models about 90.5% ([syntax coverage report](../syntax-coverage/postgresql.md), read at PGS-01). What remains is what a migration does around its schema: transactions and savepoints, session settings, prepared statements, cursors, `COPY`, `DO` and `CALL`, maintenance, `EXPLAIN` and `LOCK`. The earlier roadmaps also left the driver paths of the forms PostgreSQL refuses in a transaction block to this one.

This is the last PostgreSQL roadmap. It brings these report sections to 100% parsed and 100% modelled, as [ADR 0075](../adr/0075-postgresql-operational-statements.md) decides and [ADR 0055 Decision 3.4](../adr/0055-model-coverage.md#decision-3--where-it-is-reported) measures (178 forms and 475 probes; 28 probes parse today):

| Section                                                      | Forms | Probes | Covered | Partial | Probes parsed | Probes modelled |
| ------------------------------------------------------------ | ----- | ------ | ------- | ------- | ------------- | --------------- |
| `COPY`                                                       | 33    | 73     | 0       | 0       | 0             | 0               |
| `Transactions`                                               | 24    | 71     | 0       | 2       | 2             | 2               |
| `Session: SET, RESET, SHOW`                                  | 23    | 61     | 6       | 0       | 15            | 15              |
| `Session: DISCARD, LOAD, notifications`                      | 5     | 13     | 0       | 0       | 0             | 0               |
| `Prepared statements`                                        | 4     | 16     | 2       | 0       | 10            | 10              |
| `Cursors`                                                    | 22    | 58     | 0       | 0       | 0             | 0               |
| `DO and CALL`                                                | 4     | 9      | 0       | 0       | 0             | 0               |
| `Maintenance: VACUUM and ANALYZE`                            | 26    | 74     | 0       | 0       | 0             | 0               |
| `Maintenance: CLUSTER, REINDEX, CHECKPOINT`                  | 16    | 33     | 0       | 0       | 0             | 0               |
| `EXPLAIN`                                                    | 16    | 49     | 0       | 0       | 0             | 0               |
| `LOCK and REFRESH MATERIALIZED VIEW` (the five `LOCK` forms) | 5     | 18     | 0       | 1       | 1             | 1               |

The forms come from `apps/syntax-coverage/catalogs/postgresql/statements.ts`. No other section of the report is left without an owner: the three `REFRESH` forms are the schema objects roadmap's. Two groups of these forms were parsed and modelled before this roadmap: the two `PREPARE … AS` forms (10 probes; ADR 0057 settled question 2) and the six role-switch forms of `Session: SET, RESET, SHOW` (15 probes; ADR 0074 settled question 2).

The roadmap also takes every item the earlier roadmaps left to "the operational roadmap":

- queries (ADR 0054 Decision 7): `UPDATE … WHERE CURRENT OF` and `DELETE … WHERE CURRENT OF` (2 forms, 2 probes, blocked by their cursor setup) and `CREATE TABLE … AS EXECUTE` (1 form, 2 probes, `NotModelledYet`);
- tables (ADR 0056 Decision 5.6): a driver path for `DETACH PARTITION … CONCURRENTLY`, a final answer for `FINALIZE`;
- schema objects (ADR 0061): `CALL`, `LOCK`, a top-level `NOTIFY`, `row_security`, `session_replication_role`;
- catalog objects (ADR 0073 Decision 12.5): the subscription forms the driver refuses, `default_text_search_config`;
- roles and privileges (ADR 0074 Decisions 8.5 and 9.2): the database, tablespace and `ALTER SYSTEM` forms the driver refuses.

It is the last step of [ADR 0053 Decision 7](../adr/0053-full-grammar-and-statement-outcomes.md#decision-7--order-of-the-work).

Expected at PGS-10, with ADR 0075 settled questions 1 and 2: the report reads **100% parsed and about 99.8% modelled** (1856 forms), that is about 9.1 points parsed and 9.3 points modelled over today's figures. Every section of the report reads 100% parsed, and 100% modelled (refused by design included) with no defect and no probe not modelled yet, except two setups that can never replay (ADR 0075 Decision 16):

- `IMPORT FOREIGN SCHEMA` (3 forms, 6 probes): the setup builds its server and user mapping in `DO` blocks from run-time values (ADR 0073 settled question 4);
- `ALTER TABLE … DETACH PARTITION … FINALIZE` (1 form, 1 probe): the setup writes `pg_inherits` (ADR 0056 settled question 2).

Without settled question 1 (a), the `EXECUTE`, `DEALLOCATE`, `CREATE TABLE … AS EXECUTE` and `EXPLAIN EXECUTE` probes whose setup prepares a statement become defects and the report reads about 99.6% modelled.

Decided 2026-12-12 (Claude, under the user's delegation for the PostgreSQL roadmaps; accepted 2026-12-24):

- **Everything is modelled or refused by design, sound before exact.** No form of this roadmap is refused with `NotModelledYet` for being that form; the limits listed in ADR 0075 Decision 16 stay (ADR 0075 Decisions 1 and 16).
- **Transactions follow ADR 0053 Decision 4,** as SQLite does: rollback restores the structure and the session state, savepoints nest, `UnmatchedTransaction` for a rollback without a start. `READ ONLY` is modelled. Two-phase commit hides the transaction's changes until `COMMIT PREPARED`; a gid the document did not prepare is refused by design (ADR 0075 Decision 3).
- **Transaction-block rules mirror PostgreSQL** (25001 and 25P01) in every document; after `COMMIT` only steps are accepted (ADR 0075 Decision 4).
- **Settings that change what later statements do are modelled:** `search_path`, `standard_conforming_strings` (`off` refused by design), `session_replication_role` (tied to the trigger states of ADR 0056), `row_security`, `default_tablespace`, `default_table_access_method`, the default transaction modes. Settings that change how values print or read make the values that depend on them inexact. Others have no effect. Parameters and values are checked against PostgreSQL 18.7's `pg_settings` (ADR 0075 Decision 5).
- **`EXECUTE` of a statement prepared in the same document is that statement,** read at the `EXECUTE` with `Opaque` parameters; `CREATE TABLE … AS EXECUTE` likewise. A name not prepared in the document is `UndeclaredPreparedStatement` (ADR 0075 Decision 6).
- **Cursors are modelled:** lifetimes, `WITH HOLD`, every `FETCH` and `MOVE` direction, and `WHERE CURRENT OF` as one `filtered` row of the cursor's table (ADR 0075 Decision 7).
- **`COPY … FROM` is a data statement** writing `Opaque` values; `COPY … TO` reads; options are checked as PostgreSQL checks them; the driver refuses every `COPY` (ADR 0075 Decisions 8 and 13).
- **Maintenance has no structural effect,** except `CLUSTER … USING` (clustering index) and `REINDEX (TABLESPACE …)` (index tablespace) (ADR 0075 Decision 9).
- **`EXPLAIN ANALYZE` has its statement's effect;** `EXPLAIN` alone has none (ADR 0075 Decision 10).
- **`DO` and `CALL` stay refused by design** after their names are checked (ADR 0075 Decision 12).
- **The driver keeps one transaction, then steps.** Inside the transaction it allows `SET LOCAL`, savepoints, `SET CONSTRAINTS`, prepared statements, cursors without `WITH HOLD`, `NOTIFY`, `LOCK`, `EXPLAIN`, `ANALYZE`, `CLUSTER` and non-concurrent `REINDEX`, and `DROP SUBSCRIPTION` after `slot_name = NONE`. After `COMMIT` it runs `VACUUM`, `ANALYZE`, `CLUSTER`, `REINDEX` and `DETACH PARTITION … CONCURRENTLY` as steps, with progress, cleanup and resumption as for concurrent indexes. It refuses for good: session-level `SET` and `RESET`, transaction modes, two-phase commit, `COPY`, `LISTEN`, `UNLISTEN`, `LOAD`, `DISCARD`, `CHECKPOINT`, `DECLARE … WITH HOLD`, `FINALIZE`, slot-creating and refreshing subscription forms, databases, tablespaces and `ALTER SYSTEM` (ADR 0075 Decisions 13 and 14).
- **The driver connects with its script settings as startup options** and deallocates prepared statements before each migration, so `DEFAULT` and `RESET` reach the values replay starts from. `session_replication_role` is checked, not sent: the driver refuses to run unless it is `origin` right after connecting (ADR 0075 Decision 13.3).

## Architectural invariants

1. **The engine is the reference.** A form is in scope when PostgreSQL 18 accepts and runs it. The syntax coverage catalog lists the forms; a probe added to it is checked on the engine first (`pnpm coverage:syntax --native`, embedded cluster only). Refusals mirror PostgreSQL's, with its messages and SQLSTATE classes.
2. **Typed and canonical.** Every form parses to a typed AST node whose codec encodes it back canonically. No generic fallback reads an unknown statement, option or setting value as tokens.
3. **Never ignored, sound before exact.** Every parsed statement gets its ADR 0053 class and its effect in replay, in the data-flow model where it reads or writes, and in `diff` and `generate` where it changes a property. A setting, a cursor position or a remote effect that replay cannot know is never assumed.
4. **Session state is per document.** A transaction, a savepoint, a setting, a prepared statement or a cursor never spans files; each migration starts from the driver's session values.
5. **One transaction, then steps.** A migration's body is one transaction the driver owns; only the steps of ADR 0075 Decision 14 run after `COMMIT`, each alone, with progress and resumption.
6. **One snapshot per statement.** The flows of a statement read the state before it (ADR 0054 Decision 2); `EXECUTE` and `EXPLAIN ANALYZE` take the flows of the statement they run, at their position.
7. **One language.** Replay refuses no statement because of the file it is in (ADR 0036 Decision 2.1); the transaction-block rules apply to every document, as the engine applies them to any script.
8. **Generated migrations unchanged.** `generate` writes no operational statement; generator output stays byte-identical for every schema; the demo's checks show it.
9. **The report is current.** A change to what parses or what replay models regenerates `docs/syntax-coverage/postgresql.md` in the same task; `pnpm coverage:syntax --check` fails otherwise, and the run stays within its 3 s budget (`apps/syntax-coverage/DEVELOPMENT.md`).
10. **Parser speed has a budget,** set at PGS-01 from `pnpm bench:dialects` and checked at PGS-10.
11. **No backward compatibility.** A changed message, AST shape, diagnostic code, driver allowlist or script protocol replaces the old one.
12. **Catalogs are not bent to the measure.** A setup may be rewritten only to an equivalent the engine still runs (checked with `--native`); a probe is never removed or simplified to make it parse or model.

## Milestones

| ID     | Owner                | Depends on             | Deliverable                                                                      | Relative effort | Status  |
| ------ | -------------------- | ---------------------- | -------------------------------------------------------------------------------- | --------------- | ------- |
| PGS-01 | Docs                 | —                      | ADR 0075 accepted, speed budget, earlier roadmaps hand-over                      | Low             | ✅ Done |
| PGS-02 | PostgreSQL / harness | PGS-01                 | Transactions, savepoints, two-phase commit, transaction-block rules              | Medium–high     | ✅ Done |
| PGS-03 | PostgreSQL           | PGS-02                 | Session settings: `SET`, `RESET`, `SHOW`, `set_config`                           | Medium–high     | ✅ Done |
| PGS-04 | PostgreSQL / harness | PGS-03                 | Prepared statements and cursors, `WHERE CURRENT OF`, `CREATE TABLE … AS EXECUTE` | Medium–high     | ✅ Done |
| PGS-05 | PostgreSQL           | PGS-02                 | `COPY`                                                                           | Medium          | ✅ Done |
| PGS-06 | PostgreSQL           | PGS-02                 | Maintenance; `DISCARD`, `LOAD` and notifications                                 | Medium          | ✅ Done |
| PGS-07 | PostgreSQL           | PGS-04, PGS-05, PGS-06 | `EXPLAIN`, `LOCK`, `DO` and `CALL`                                               | Medium          | ✅ Done |
| PGS-08 | Driver               | PGS-07                 | What a migration may run: allowlist, refusals, session start                     | Medium          | ✅ Done |
| PGS-09 | Driver / PostgreSQL  | PGS-08                 | Statements after the transaction: steps, progress, cleanup, resumption           | High            | ✅ Done |
| PGS-10 | Harness / all        | PGS-02..09             | Rejection probes, 100%, end state, documentation, release                        | Medium          | ✅ Done |

```mermaid
flowchart TD
    S1[PGS-01 ADR 0075] --> S2[PGS-02 Transactions, block rules]
    S2 --> S3[PGS-03 Session settings]
    S3 --> S4[PGS-04 Prepared statements, cursors]
    S2 --> S5[PGS-05 COPY]
    S2 --> S6[PGS-06 Maintenance, DISCARD, notifications]
    S4 & S5 & S6 --> S7[PGS-07 EXPLAIN, LOCK, DO, CALL]
    S7 --> S8[PGS-08 Driver allowlist and refusals]
    S8 --> S9[PGS-09 Steps after the transaction]
    S9 --> S10[PGS-10 Rejection probes, 100%, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    class S1,S2,S3,S4,S5,S6,S7,S8,S9,S10 done
```

Green nodes are done. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### PGS-01 — ADR 0075 accepted, speed budget, earlier roadmaps hand-over

- [x] Check ADR 0075 against the code: `transactionRules`, `setsSearchPath` and the `CREATE TABLE … AS EXECUTE` refusal in `database.ts`, `codecs/session-data.ts`, `doRefusal`, the cursor refusal of `model/data-resolution.ts`, `model/temporary-tables.ts`, `model/data-flow-costs.ts`, SQLite's `transactionReplay`, the driver's `script.ts`, `progress.ts`, `connection.ts` and `execution.ts`, the harness's `openTransaction` and native check. Correct the "Code this relies on" section where it is wrong.
- [x] Check what the five earlier PostgreSQL roadmaps left: every section other than this roadmap's reads 100% parsed and 100% modelled except the two exceptions of Goal and scope; the forms of Goal and scope handed to this roadmap parse and are blocked or `NotModelledYet` as stated; list every remaining `NotModelledYet` use in `libs/postgresql/src` and its owner here. Correct Goal and scope where it differs; a leftover that belongs to an earlier roadmap returns rescope.
- [x] Check natively on PostgreSQL 18.7, next to the facts ADR 0075 marks †: `SCROLL` and `INSENSITIVE` with `FOR UPDATE`; `RESET ALL` and the role; `DISCARD ALL` and the session advisory lock; `default_tablespace` and `default_table_access_method` on tables, indexes, partitioned tables and materialized views; the `VACUUM` and `ANALYZE` option combinations PostgreSQL refuses; `COPY` into a view with an `INSTEAD OF INSERT` trigger; `LOCK` on a foreign table; node-postgres startup options. Record the results in ADR 0075; if one contradicts a decision, return rescope.
- [x] Record ADR 0075's settled questions 1 and 2 (answer (a)) in its decisions.
- [x] Complete the list of refusals ADR 0075 mirrors from PostgreSQL, each with its code and PostgreSQL's SQLSTATE. A refusal no code of Decision 15 fits returns rescope.
- [x] Confirm ADR number 0075 is free on `origin/main` and every `roadmap/*` branch; renumber here if not.
- [x] If a finding contradicts a decision, return rescope.
- [x] Mark ADR 0075 **Accepted** with the date, linking this roadmap.
- [x] Record `pnpm bench:dialects` for PostgreSQL and set the speed budget in `libs/postgresql/DEVELOPMENT.md`, as the roles and privileges roadmap did (synthetic `parse`, `languageService.analyze` and `toDatabaseSchema` medians, sum of the fixtures' `parse` medians; both commits measured in one session at PGS-10, at most 25% higher).
- [x] Record the `pnpm coverage:syntax` run time (three runs) in `apps/syntax-coverage/DEVELOPMENT.md`; this roadmap replays about 450 more probes.

**Status (2026-12-24): done, ADR 0075 Accepted.** Decision A: `NotModelledYet` stays for the limits of ADR 0075 Decision 16; no form of Decision 1 uses it. Decision B: `session_replication_role` is checked after connecting, not sent as a startup option (ADR 0075 Decision 13.3).

**Acceptance:** ADR 0075 is Accepted, cites existing paths, records the native checks and the answers to its settled questions; the hand-over list is confirmed; the baseline and budgets are recorded.
**Depends on:** —
**Design:** ADR 0075, this roadmap's invariants.

### PGS-02 — Transactions, savepoints, two-phase commit, transaction-block rules

- [x] Every form of `Transactions`: `BEGIN` and `START TRANSACTION` with modes, `COMMIT`, `END`, `ROLLBACK`, `ABORT` with `WORK | TRANSACTION` and `AND [NO] CHAIN`, savepoints, `SET TRANSACTION`, `SET SESSION CHARACTERISTICS`, `SET CONSTRAINTS`, `PREPARE TRANSACTION`, `COMMIT PREPARED`, `ROLLBACK PREPARED` (ADR 0075 Decision 3.1). Done: all parse and print canonically; replay answers `NotModelledYet` until the items below (`libs/postgresql/DEVELOPMENT.md`, Parse (PGS-02-3)).
- [x] Replay per document: rollback and `ROLLBACK TO` restore the structure, temporary tables and the session state of Decision 3.3, prepared statements excepted; undone flows become structure flows without steps; `AND CHAIN` keeps the modes; `UnmatchedTransaction` (Decisions 3.2 to 3.4). Done for `BEGIN`, `COMMIT`, `ROLLBACK`, savepoints and `AND CHAIN` (PGS-02-4) and the modes (PGS-02-6); two-phase holds (PGS-02-7). PGS-03 and PGS-04 add the settings and cursors they model to the restored state (`libs/postgresql/DEVELOPMENT.md`, Replay (PGS-02-4)).
- [x] `READ ONLY` and `ReadOnlyTransaction`; `SET TRANSACTION` after the first statement; `SET CONSTRAINTS` names and deferrability (Decisions 3.5, 3.6). Done (PGS-02-6, `libs/postgresql/DEVELOPMENT.md`, Modes and SET CONSTRAINTS).
- [x] Two-phase commit: held state and flows per gid, `COMMIT PREPARED` and `ROLLBACK PREPARED` of a held gid, `OpaqueStatement` otherwise (Decision 3.7). Done (PGS-02-7, `libs/postgresql/DEVELOPMENT.md`, Two-phase commit).
- [x] Transaction-block rules in every document: `InTransactionBlock` (replaces `ConcurrentlyInTransaction`) for the 25001 forms parsed so far, `UnmatchedTransaction` for the 25P01 forms, `StatementAfterCommit` (replaces `DataStatementAfterCommit`) (Decision 4). Later milestones add their forms to the same rules. Done (PGS-02-5, `libs/postgresql/DEVELOPMENT.md`, Block rules).
- [x] Harness: `oneDocument` on every PostgreSQL item whose setup leaves a transaction, savepoint, prepared statement or cursor open. Done: the native check reads `pg_prepared_statements` and `pg_cursors` in a setup-only database, once per item; `pnpm coverage:syntax --native` passes; `apps/syntax-coverage/DEVELOPMENT.md` describes it.
- [x] The new codes `InTransactionBlock`, `StatementAfterCommit` and `ReadOnlyTransaction` in replay (replay diagnostics, not lowering codes: `MigrationDiagnosticCode` is unchanged). Done (PGS-02-5, PGS-02-6).

**Status:** done 2026-12-24; see [Transactions in `libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#transactions-adr-0075-decisions-3-and-4-pgs-02).
**Acceptance:** the coverage report shows `Transactions` covered and modelled, the two-phase commit forms of an unknown gid as refused by design. Native tests compare the catalog after `ROLLBACK`, `ROLLBACK TO` and `COMMIT PREPARED` with replay's; a test per refusal.
**Depends on:** PGS-01
**Design:** ADR 0075 Decisions 3, 4 and 15; ADR 0053 Decision 4; ADR 0055 Decision 2.2.

### PGS-03 — Session settings: `SET`, `RESET`, `SHOW`, `set_config`

- [x] Every form of `Session: SET, RESET, SHOW` not parsed yet: `SET [SESSION | LOCAL] name TO | = value | DEFAULT`, `TIME ZONE` in every spelling, `SCHEMA`, `NAMES`, `SEED`, `RESET name | ALL | TIME ZONE`, every `SHOW` (ADR 0075 Decision 5.1).
      Parsed (PGS-03-2), replayed (PGS-03-3 to PGS-03-9).
- [x] The parameter catalog generated from PostgreSQL 18.7's `pg_settings` (types, enum values, bounds, units, context), checked by a native test; `UndeclaredParameter`, `IncompatibleChange` (22023, 55P02); placeholders accepted (Decision 5.2).
      PGS-03-3: [Parameters](../../libs/postgresql/DEVELOPMENT.md#parameters-pgs-03-3).
- [x] Lifetimes: `SET` to the end of the document, `SET LOCAL` to the end of the transaction, undone by rollbacks; `DEFAULT`, `RESET` and `RESET ALL` give the start values (Decision 5.3).
      PGS-03-4: [Lifetimes and set_config](../../libs/postgresql/DEVELOPMENT.md#lifetimes-and-set_config-pgs-03-4).
- [x] Modelled settings of Decision 5.4: `search_path` in name resolution and creation (`UndeclaredNamespace` when no schema exists), `standard_conforming_strings = off` refused by design, `session_replication_role` in trigger, rule and foreign-key firing for fit checks and side writes (ADR 0056 Decision 8.4 amended), `row_security`, `default_tablespace` and `default_table_access_method` as table and index properties, the default transaction modes, `default_text_search_config` names.
      Transaction modes (PGS-03-4); [search_path](../../libs/postgresql/DEVELOPMENT.md#search_path-pgs-03-5) (PGS-03-5, PGS-03-6); [replication role and row security](../../libs/postgresql/DEVELOPMENT.md#session_replication_role-and-row_security-pgs-03-7) (PGS-03-7); [creation defaults](../../libs/postgresql/DEVELOPMENT.md#creation-defaults-pgs-03-8) (PGS-03-8).
- [x] Settings that change how values print or read (Decision 5.5): the native list of literal and cast forms the dialect proves, made domain-less where the setting differs from its start value.
      PGS-03-9: [Values](../../libs/postgresql/DEVELOPMENT.md#values-pgs-03-9).
- [x] `set_config` with constant arguments as `SET [LOCAL]`; computed arguments refused by design (Decision 5.7). `setsSearchPath`'s `NotModelledYet` goes.
      PGS-03-4, PGS-03-6.

**Status:** done 2026-12-24; see [Session settings in `libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#session-settings-adr-0075-decision-5-pgs-03). ADR 0075 Decision 5.4 amended for `transform_null_equals`. PGS-03-11: `transaction_timeout` is an ordinary setting, not a transaction mode; only the three mode parameters of S11 are ([decision](../../libs/postgresql/DEVELOPMENT.md#session-settings-adr-0075-decision-5-pgs-03)).

**Acceptance:** the coverage report shows `Session: SET, RESET, SHOW` covered and modelled. Native tests: name resolution after `SET search_path` and `SET LOCAL search_path` with a rollback; a foreign key not enforced under `session_replication_role = replica`; a table created after `SET default_tablespace`.
**Depends on:** PGS-02
**Design:** ADR 0075 Decision 5; ADR 0053 Decision 4.3; ADR 0056 Decision 8.4; ADR 0061 Decision 12.

### PGS-04 — Prepared statements and cursors, `WHERE CURRENT OF`, `CREATE TABLE … AS EXECUTE`

- [x] `EXECUTE name [(arguments)]`: the prepared statement replayed at the `EXECUTE` under the settings there, `Opaque` parameters, arguments checked; `DEALLOCATE [PREPARE] name | ALL`; `DuplicatePreparedStatement`, `UndeclaredPreparedStatement`; prepared statements survive rollbacks (ADR 0075 Decisions 6.1 to 6.4).
- [x] `CREATE TABLE … AS EXECUTE` from the prepared query's columns; a prepared non-query is `WrongObjectKind` (Decision 6.5). Its `NotModelledYet` goes.
- [x] `DECLARE` with every option, `FETCH` and `MOVE` in every direction, `CLOSE name | ALL`: lifetimes, `WITH HOLD`, rollbacks, refusals of Decision 7.1 and 7.3, `UndeclaredCursor`, `DuplicateCursor`.
- [x] `UPDATE` and `DELETE … WHERE CURRENT OF`: one flow on the target, rows `filtered` by an `OpaqueCondition`; the 24000 refusals (Decision 7.4). The cursor `NotModelledYet` of `model/data-resolution.ts` goes.
- [x] The cursor and prepared-statement forms join the transaction-block rules (25P01 for `DECLARE` without `WITH HOLD`).

**Status:** done 2026-12-24; prepared statements, cursors and `WHERE CURRENT OF` are modelled, both report sections at 100%. See [Prepared statements and cursors in `libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#prepared-statements-and-cursors-adr-0075-decisions-6-and-7-pgs-04).
**Acceptance:** the coverage report shows `Prepared statements` and `Cursors` covered and modelled, `CREATE TABLE AS` and the `WHERE CURRENT OF` forms of `UPDATE` and `DELETE` modelled. A native test compares the table `CREATE TABLE … AS EXECUTE` creates with replay's; differential tests compare the row `WHERE CURRENT OF` writes.
**Depends on:** PGS-03
**Design:** ADR 0075 Decisions 6 and 7; ADR 0054 Decision 7; ADR 0057 settled question 2; ADR 0075 settled question 1.

### PGS-05 — `COPY`

- [x] Every form of `COPY`: `FROM` and `TO` with files, `PROGRAM`, `STDIN` and `STDOUT`, column lists, `(query)`, `WHERE`, every option, the legacy options and the pre-7.3 syntax (ADR 0075 Decision 8.1). Parsed (PGS-05-2).
- [x] `COPY … FROM` as an `insert` flow: `Opaque` values for the listed columns, defaults for the others, rows `opaque`, `mayAbort: true`, triggers, foreign keys, partitions and `INSTEAD OF INSERT` views as for `INSERT` (Decision 8.2).
      PGS-05-4: [COPY … FROM](../../libs/postgresql/DEVELOPMENT.md#copy--from-pgs-05-4).
- [x] `COPY … TO` as a query; `COPY (data-modifying query) TO` as that statement's flow (Decision 8.3).
      PGS-05-3, with both directions' option checks: [COPY … TO and options](../../libs/postgresql/DEVELOPMENT.md#copy--to-and-options-pgs-05-3).
- [x] The refusals of Decision 8.4, `FREEZE` against the transaction state.
      PGS-05-4.

**Status:** done 2026-12-25; planner decisions C1 to C9 recorded, see [COPY in `libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#copy-adr-0075-decision-8-pgs-05).

**Acceptance:** the coverage report shows `COPY` covered and modelled. Data-flow tests cover `COPY … FROM` with a column list, `WHERE`, a trigger and a partitioned target, and `COPY (DELETE … RETURNING) TO`.
**Depends on:** PGS-02
**Design:** ADR 0075 Decision 8; ADR 0048; ADR 0054.

### PGS-06 — Maintenance; `DISCARD`, `LOAD` and notifications

- [x] `VACUUM`, `ANALYZE` (`ANALYSE`), `CLUSTER`, `REINDEX`, `CHECKPOINT`, every form and option; names and option combinations checked (ADR 0075 Decisions 9.1, 9.2). Parsed (PGS-06-2).
  - `VACUUM`, `ANALYZE`, `CHECKPOINT` replayed: [PGS-06-4](../../libs/postgresql/DEVELOPMENT.md#vacuum-analyze-and-checkpoint-pgs-06-4).
- [x] `CLUSTER … USING` sets the clustering index (the partitions' indexes for a partitioned table); `CLUSTER table` needs one; `REINDEX (TABLESPACE …)` moves the indexes (Decision 9.3).
  - Replayed: [PGS-06-5](../../libs/postgresql/DEVELOPMENT.md#cluster-and-reindex-pgs-06-5).
- [x] Cost preview for `VACUUM FULL`, `CLUSTER` and `REINDEX` (Decision 9.4).
- [x] `DISCARD` every form (`TEMP` drops temporary tables, `ALL` resets the session state), `LOAD`, `LISTEN`, `NOTIFY`, `UNLISTEN` (Decision 11). Parsed (PGS-06-2). Replayed (PGS-06-3), see [the record](../../libs/postgresql/DEVELOPMENT.md#discard-load-and-notifications-pgs-06-3).
- [x] These forms join the transaction-block rules (25001 for `VACUUM`, `CLUSTER` without a table or on a partitioned table, `REINDEX SCHEMA | DATABASE | SYSTEM | CONCURRENTLY` or on a partitioned relation, `DISCARD ALL`).

**Status:** done 2026-12-25; planner decisions M1 to M10 recorded (M9 corrected: `UNLISTEN` stops `PREPARE TRANSACTION` only after a `LISTEN`); PGS-06-6 makes `PREPARE TRANSACTION` refuse after `REINDEX` or `ANALYZE` opens a temporary table, see [Maintenance in `libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#maintenance-discard-load-and-notifications-adr-0075-decisions-9-and-11-pgs-06).

**Acceptance:** the coverage report shows `Maintenance: VACUUM and ANALYZE`, `Maintenance: CLUSTER, REINDEX, CHECKPOINT` and `Session: DISCARD, LOAD, notifications` covered and modelled. Native tests compare the clustering index after `CLUSTER … USING` and the index tablespace after `REINDEX (TABLESPACE …)` with replay's.
**Depends on:** PGS-02
**Design:** ADR 0075 Decisions 9 and 11; ADR 0056 Decision 2.1; ADR 0049 Decision 7.

### PGS-07 — `EXPLAIN`, `LOCK`, `DO` and `CALL`

- [x] `EXPLAIN` every form and option; the statement checked; option combinations refused; `$n` under `GENERIC_PLAN`; `ANALYZE` gives the statement's effect, `EXPLAIN ANALYZE DECLARE` no cursor (ADR 0075 Decision 10.1 to 10.3). (PGS-07-4, PGS-07-5, PGS-07-6) Done; see [`libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#explain-analyze-pgs-07-5).
- [x] `LOCK [TABLE] [ONLY] name [*], … [IN mode MODE] [NOWAIT]`: views, descendants and partitions, cost preview per mode, 25P01 outside a transaction (Decision 10.4). (PGS-07-2) Done; limits in [`libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#lock-pgs-07-2).
- [x] `DO` every form and `CALL` with positional, named and `OUT` arguments: names checked, then `OpaqueStatement` (Decision 12). `doRefusal` at parse goes. (PGS-07-3) Done; see [`libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#do-and-call-pgs-07-3).

**Status:** done 2026-12-25; see [`EXPLAIN`, `LOCK`, `DO` and `CALL` in `libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#explain-lock-do-and-call-adr-0075-decisions-10-and-12-pgs-07).
**Acceptance:** the coverage report shows `EXPLAIN`, the `LOCK` forms and `DO and CALL` covered and modelled, `DO` and `CALL` as refused by design. A native test compares the locks `LOCK` takes on a view and a partitioned table with replay's flows.
**Depends on:** PGS-04, PGS-05, PGS-06
**Design:** ADR 0075 Decisions 10 and 12; ADR 0053 Decision 6; ADR 0061 Decision 8.

### PGS-08 — What a migration may run: allowlist, refusals, session start

- [x] As ADR 0075 settled question 2 settles, the driver classifies each statement of a script (proposed: from the dialect's AST) and applies the outcomes of Decision 13.2 to the body: the allowed forms join, the refused forms fail before any statement runs, naming the statement and what to write instead. Done (PGS-08-3).
- [x] `DROP SUBSCRIPTION` in the body (replaces ADR 0073 Decision 12.5's refusal); the slot-creating and refreshing subscription forms, databases, tablespaces and `ALTER SYSTEM` stay refused, with ADR 0075's reasons in their messages. Done (PGS-08-3).
- [x] Session start: startup options for the script settings, `DEALLOCATE ALL` before each migration transaction (Decision 13.3). `session_replication_role` is not sent: the driver checks it is `origin` right after connecting, before any statement. Native tests: a role that is not a superuser connects and applies a migration; a role whose default is `session_replication_role = replica` is refused before any statement runs. A native test shows `RESET search_path` and `SET LOCAL … TO DEFAULT` give the driver's values whatever the role and database defaults. Done (PGS-08-2): see [Sessions](../../libs/postgresql-driver/DEVELOPMENT.md#sessions).
- [x] Native tests per refusal, and one migration per allowed family (savepoints with `ROLLBACK TO`, `SET LOCAL search_path`, `PREPARE` and `EXECUTE`, a cursor with `WHERE CURRENT OF`, `LOCK`, `EXPLAIN ANALYZE` of a write, `NOTIFY`, `ANALYZE`, `CLUSTER`, `DROP SUBSCRIPTION`), each applied and compared with replay. Done (PGS-08-4).

**Status:** done 2026-12-25; PGS-08-5 stops verification from failing on a table's `CLUSTER ON` (limit in [the driver's Script protocol](../../libs/postgresql-driver/DEVELOPMENT.md#script-protocol)); planner decisions W1 to W8 are in [`libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#what-a-migration-may-run-adr-0075-decision-13-pgs-08), tests and limits in [the driver's Script protocol](../../libs/postgresql-driver/DEVELOPMENT.md#script-protocol).
**Acceptance:** the driver refuses every form Decision 13.2 marks refused and runs every form it marks body; `libs/postgresql-driver/README.md` lists both with their reasons.
**Depends on:** PGS-07
**Design:** ADR 0075 Decision 13; ADR 0046 Decision 2.1; ADR 0053 Decision 5.2; ADR 0075 settled question 2.

### PGS-09 — Statements after the transaction: steps, progress, cleanup, resumption

- [x] The step allowlist gains `VACUUM`, `ANALYZE`, `CLUSTER`, `REINDEX` every form and `ALTER TABLE … DETACH PARTITION … CONCURRENTLY` (ADR 0075 Decision 14.1; ADR 0030 Decision 4 amended). Replay accepts them after `COMMIT` and refuses `DETACH … CONCURRENTLY` with a default partition (Decision 14.4). Replay part done: `isStep` in `model/transactions.ts` accepts the steps, and `DETACH … CONCURRENTLY` with a default partition is refused (`tests/fixtures/partition-attach-cases.ts`). Driver part done for `VACUUM`, `ANALYZE`, `CLUSTER` and `REINDEX` without `CONCURRENTLY`, with their `StepTarget` and completion rules ([record](../../libs/postgresql/DEVELOPMENT.md#maintenance-steps-pgs-09-2)); `REINDEX … CONCURRENTLY` runs as a step and its leftover indexes are dropped ([record](../../libs/postgresql/DEVELOPMENT.md#concurrent-reindex-steps-pgs-09-3)); `DETACH … CONCURRENTLY` runs as a step, a pending detach is finalized or refused ([record](../../libs/postgresql/DEVELOPMENT.md#concurrent-detach-steps-pgs-09-4)).
- [x] `StepTarget` and completion per step kind: what each may change, compared with the state recorded at `COMMIT` (Decision 14.2). PGS-09-2 to PGS-09-4.
- [x] Failure and resumption: invalid `_ccnew` indexes of a failed `REINDEX CONCURRENTLY` dropped; a pending detach finalized by the driver; lost progress updates recorded; messages as ADR 0030 Decision 5 (Decision 14.3). PGS-09-3 and PGS-09-4.
- [x] `DETACH PARTITION … FINALIZE` stays refused, its message saying that `apply` completes an interrupted `DETACH … CONCURRENTLY`. PGS-09-4.
- [x] Native tests, as ADR 0030 Decision 8: `VACUUM` and `REINDEX CONCURRENTLY` steps applied; `REINDEX CONCURRENTLY` interrupted by lock timeout, then resumed; `DETACH … CONCURRENTLY` cancelled while it waits, then resumed through `FINALIZE`; a lost progress update. PGS-09-3 and PGS-09-4.

**Status:** done 2026-12-25; planner decisions Y1 to Y9 recorded in [Statements after the transaction](../../libs/postgresql/DEVELOPMENT.md#statements-after-the-transaction-adr-0075-decision-14-pgs-09).
**Acceptance:** a hand-written migration with a data change in its transaction and `VACUUM ANALYZE`, `REINDEX INDEX CONCURRENTLY` and `DETACH PARTITION … CONCURRENTLY` after `COMMIT` applies, survives an interruption of each step and resumes to the state replay predicts. `libs/postgresql-driver/README.md` documents steps, failure and resumption.
**Depends on:** PGS-08
**Design:** ADR 0075 Decision 14; ADR 0030 Decisions 4 and 5; ADR 0056 Decision 5.6.

### PGS-10 — Rejection probes, 100%, end state, documentation and release

- [x] PostgreSQL rejection probes for these sections where a rule is easy to get too loose: `SAVEPOINT` and `ROLLBACK TO` without a name, `PREPARE TRANSACTION` with an identifier instead of a string, `NOTIFY` with a non-string payload, a time zone `INTERVAL` with a field other than `HOUR` or `HOUR TO MINUTE`, mixed legacy and parenthesized options (`VACUUM FULL (VERBOSE)`, `EXPLAIN ANALYZE (VERBOSE)`), `COPY (query) FROM`, `FETCH` with two directions, `DECLARE` with `SCROLL NO SCROLL`, `EXPLAIN VACUUM`, `CALL` without parentheses, `LOCK … IN` an unknown mode, forms the grammar diagrams suggest that PostgreSQL refuses (PostgreSQL accepts `COPY … TO STDIN` and `FROM STDOUT`: planner decision Z2). Checked with `--native`, in `statements.ts`. Done (PGS-10-2): 102 probes added, all refused by PostgreSQL 18.7 and the dialect (1321 of 1321); no parser fix.
- [x] The end state of ADR 0075 Decision 16, verified on the regenerated report and listed in ADR 0075 with the final figures: every section reads 100% parsed and 100% modelled, no defect, no probe not modelled yet; the only probes blocked by setup are the 7 of `IMPORT FOREIGN SCHEMA` and `DETACH PARTITION … FINALIZE`; no rejection probe is accepted; every `NotModelledYet` use left in `libs/postgresql/src` is a limit listed in ADR 0075 Decision 16. Done (PGS-10-5): verified, figures in [ADR 0075 Decision 16.6](../adr/0075-postgresql-operational-statements.md#decision-16--the-end-state).
- [x] `pnpm bench:dialects` is within the PGS-01 budget; `pnpm coverage:syntax` within its 3 s budget. Done (PGS-10-4-b): parser ratios 0.98, 1.05, 1.03; coverage median 3.09 s at load about 18, taken as met under load (operator decision). See [parser record](../../libs/postgresql/DEVELOPMENT.md#budget-check-at-pgs-10-2026-12-26) and [coverage record](../../apps/syntax-coverage/DEVELOPMENT.md#time-budget).
- [x] Migrations accept every form the dialect parses that ADR 0075 Decision 13.2 allows, in the body or as a step; every other form is refused before running, naming it. Done (PGS-10-3): checked against `tests/script.test.ts`, with cases added for `DELETE … WHERE CURRENT OF` and more `DISCARD` and `COPY` forms; no driver change.
- [x] `libs/postgresql/README.md` covers transactions, settings, prepared statements, cursors, `COPY`, maintenance, `EXPLAIN`, `LOCK`, `DO` and `CALL`, and the known limits of ADR 0075 (those of its Decision 16 included, `"$user"`, settings that make values inexact, cursor positions, two-phase commit across files); `libs/postgresql-driver/README.md` covers what a migration may run, steps and session start; `libs/postgresql/DEVELOPMENT.md` and `libs/core/DEVELOPMENT.md` match; the root README states that PostgreSQL 18 is fully supported (100% parsed, 99.8% modelled, the two exceptions named), and its support table is current. Done (PGS-10-3): the READMEs give the final behaviour and the interim notes are marked as ended.
- [x] Changesets for each changed package; `.changeset/postgresql-operational-with-postgresql.md` is `major`, with a `Breaking:` line per concern (AST, renamed and new codes, `EXECUTE` and `COPY` classes, settings in replay, driver allowlist and refusals, startup options and `DEALLOCATE ALL`, the step allowlist and progress table contents). Done (PGS-10-5): `major` changesets for `@uncutsql/postgresql` and `@uncutsql/postgresql-driver`; no other package changed for users.

**Status:** ✅ done 2026-12-27: report 100% parsed, 99.8% modelled; 1321 of 1321 rejection probes refused; bench ratios 0.98, 1.05, 1.03; coverage median 3.09 s; 2 changesets. Validation: `pnpm coverage:syntax --check` passed; `pnpm check` and `pnpm test`, the two halves of `pnpm verify`, passed on 70e063e3 on 2026-12-27: `pnpm test` gave 15724 passed, 0 failed, 31 skipped. The PostgreSQL native tests ran except 17 skipped: 11 need pgvector and 6 need a procedural language library the embedded server cannot load; the other 14 skips are remote D1 checks that need `UNCUTSQL_D1_REMOTE` and `CLOUDFLARE_API_TOKEN`. Planner decisions Z1 to Z5 are in [`libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#end-state-adr-0075-decision-16-pgs-10).

**Acceptance:** `pnpm verify` passes; the PostgreSQL report reads 100% parsed and about 99.8% modelled, every section at 100% except the two exceptions; ADR 0075 lists the final figures.
**Depends on:** PGS-02, PGS-03, PGS-04, PGS-05, PGS-06, PGS-07, PGS-08, PGS-09
**Design:** ADR 0053, ADR 0055, ADR 0075.

## Later, out of scope

- `COPY … FROM STDIN` with inline data in the psql / pg_dump format (rows after the statement, ended by `\.`): not SQL but psql syntax, so it extends what the parser accepts; the rows could be modelled as `INSERT … VALUES` for the data-flow checks. Only if real users ask for it: today every `COPY` is refused (ADR 0075) and the refusal points to `INSERT` and `pg_dump --inserts`.
- Experimental dialects (MySQL, MariaDB, DuckDB, D1, libSQL).
- SQLite `ATTACH`, `DETACH` and virtual tables: a separate SQLite roadmap that awaits the user's decisions.
- Data loaded by `COPY` from data the migration carries; data migrations keep their own path (ADR 0046, ADR 0047).
- Running two-phase commit, `CHECKPOINT`, subscription slots, databases, tablespaces and `ALTER SYSTEM` from migrations; reading `DO` and procedure bodies.
- A `compact` baseline that carries environment statements (ADR 0074).
