# MySQL foundations roadmap

## Goal and scope

MySQL's dialect record lacks most of what PostgreSQL's grammar roadmaps extend form by form: data flows, data statements in migrations, type-change and fit guards, statement editing for rebase, schema dependencies, externals and managed databases, the language service, type limits, `extract`, `adopt` and `compact` ([ADR 0065](../adr/0065-mysql-foundations.md) Decision 1 lists the gaps). This roadmap adds all of them, so that every later MySQL roadmap has the same acceptance as its PostgreSQL counterpart: a form is done when replay, `diff`, `generate`, `extract`, the data-flow model and the guards all handle it ([ADR 0064](../adr/0064-mysql-full-grammar.md) Decision 6). It is the second step of ADR 0064 Decision 7, after the [MySQL syntax coverage roadmap](mysql-syntax-coverage.md).

It owns no report section of its own. It parses the ADR 0046 Decision 1 subset of data statements (ADR 0065 Decision 3.1), which moves the figures of the queries roadmap's sections `INSERT`, `UPDATE`, `DELETE` and `TRUNCATE`; those sections stay the [MySQL queries roadmap](mysql-queries.md)'s, and any ADR 0046 Decision 1 form MYF does not parse falls to MYQ-04. The probes it moves are counted at MYF-01 from the MySQL report.

Decided 2026-12-18 (Claude, open to the user's review; ADR 0065 "Open questions"):

- **Data statements run in transaction groups.** Consecutive statements that do not commit implicitly run in one transaction with the progress update, so a failure rolls the group back and `apply` reruns it (ADR 0065 Decision 4). This lifts ADR 0046 Decision 2.3's objection for MySQL.
- **Data migrations are gated on `toDataFlow`, not on `experimental`.** MySQL stays experimental until MYS; libSQL gains data migrations as a side effect (Decision 5).
- **Type-change guards are `CHECK` constraints added first**, dropped by the converting `ALTER TABLE` (Decision 6.3). Fallback is an `UPDATE` before `MODIFY` when the literal fits both types, expand/fill/contract otherwise (Decision 6.5).
- **Fit guards reason under the driver's strict session mode**; `IGNORE` and `TIMESTAMP` text are `NoGuardPossible` (Decision 7).
- **Expand/fill/contract commits step by step**; the fill is one group (Decision 8).
- **`adopt` replays in a database it creates and drops**; `compact` requires `--replay-database` (Decision 12).
- **The query graph target for MySQL is later work** with its own ADR (Decision 13).

## Architectural invariants

1. **The engine is the reference.** MySQL 8.4.13.1, the pinned server (ADR 0009 Decision 7). Every engine fact ADR 0065 relies on is proven natively before code depends on it; a fact marked "to confirm natively" that turns out false returns rescope.
2. **Shared before copied.** A milestone that needs PostgreSQL or SQLite logic that is not engine-specific moves it to `@uncutsql/core` or `@uncutsql/codec` first (ADR 0064 Decision 3; ADR 0065 Decision 2 names the candidates). PostgreSQL and SQLite output stays byte-identical, and their tests and the demo's checks prove it.
3. **Never silent.** No conversion, write or coercion the engine may alter without a trace passes without a question, a guard or a refusal (ADR 0042, ADR 0049).
4. **One snapshot per statement, except where MySQL reads left to right.** Flows read the state before the statement, except a single-table `UPDATE`'s later assignments, which read earlier ones (`version`, ADR 0065 Decision 3.5).
5. **Resumption is exact.** A progress row always ends at a step boundary; a group commits with its progress or not at all.
6. **One language.** No statement is refused because of the file it is in (ADR 0036 Decision 2.1).
7. **Generated migrations unchanged where nothing changed.** For schemas without type changes, data or `migrate` answers, MySQL's generated output stays byte-identical.
8. **MariaDB keeps passing.** `@uncutsql/mariadb` and `@uncutsql/mariadb-driver` tests and native tests stay green; MariaDB gains no capability (ADR 0064 Decision 9, ADR 0065 Decision 1.3).
9. **Parser speed has a budget,** set at MYF-01 from `pnpm bench:dialects` and checked at MYF-13 (ADR 0064 Decision 10).
10. **No backward compatibility.** A changed message, profile shape or flow contract replaces the old one.

## Milestones

| ID     | Owner                     | Depends on                     | Deliverable                                                | Relative effort | Status  |
| ------ | ------------------------- | ------------------------------ | ---------------------------------------------------------- | --------------- | ------- |
| MYF-01 | Docs / MySQL              | —                              | ADR 0065 accepted, native facts, speed budget, form counts | Low–medium      | ⬜ Todo |
| MYF-02 | Core / MySQL / VS Code    | MYF-01                         | Language service                                           | Medium          | ⬜ Todo |
| MYF-03 | Core / MySQL / driver     | MYF-01                         | Schema dependencies, managed databases, externals          | Medium–high     | ⬜ Todo |
| MYF-04 | Core / MySQL              | MYF-01                         | Statement editing for rebase                               | Low             | ⬜ Todo |
| MYF-05 | Core / MySQL              | MYF-03                         | Data statement subset and data flows                       | High            | ⬜ Todo |
| MYF-06 | Driver / CLI              | MYF-05                         | Transaction groups and the capability gate                 | Medium–high     | ⬜ Todo |
| MYF-07 | MySQL                     | MYF-05                         | Type-change questions and guards                           | High            | ⬜ Todo |
| MYF-08 | MySQL                     | MYF-05, MYF-07                 | Fit guards and cost preview                                | Medium          | ⬜ Todo |
| MYF-09 | Core / MySQL / CLI        | MYF-04, MYF-06, MYF-08         | "Migrate" answer and rebase of data migrations             | High            | ⬜ Todo |
| MYF-10 | MySQL / TypeScript / demo | MYF-01                         | Type limits                                                | Low             | ⬜ Todo |
| MYF-11 | MySQL / driver / CLI      | MYF-03                         | `extract`                                                  | High            | ⬜ Todo |
| MYF-12 | Driver / CLI              | MYF-06, MYF-11                 | `adopt` and `compact`                                      | Medium          | ⬜ Todo |
| MYF-13 | All                       | MYF-02, MYF-09, MYF-10, MYF-12 | Documentation, demo, speed check, release                  | Low             | ⬜ Todo |

```mermaid
flowchart TD
    F1[MYF-01 ADR 0065, native facts] --> F2[MYF-02 Language service]
    F1 --> F3[MYF-03 Dependencies, managed databases, externals]
    F1 --> F4[MYF-04 Statement editing]
    F3 --> F5[MYF-05 Data statements, data flows]
    F5 --> F6[MYF-06 Groups, capability gate]
    F5 --> F7[MYF-07 Type changes]
    F5 & F7 --> F8[MYF-08 Fit guards, costs]
    F4 & F6 & F8 --> F9[MYF-09 Migrate answer, data rebase]
    F1 --> F10[MYF-10 Type limits]
    F3 --> F11[MYF-11 extract]
    F6 & F11 --> F12[MYF-12 adopt, compact]
    F2 & F9 & F10 & F12 --> F13[MYF-13 Docs, demo, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

The queries roadmap starts when this roadmap closes (ADR 0064 Decision 7.2). It relies on `toDataFlow`, `onDataStatement` reporting, `fitGuard`, the groups and the capability gate (MYF-05, MYF-06, MYF-08).

### MYF-01 — ADR 0065 accepted, native facts, speed budget, form counts

- [ ] Check ADR 0065 against the code as it is then: the `Dialect` members, the four CLI gates, `allowed` in `libs/mysql-driver/src/script.ts`, the duplicated helpers of Decision 2, `ValueExpression.Column.version`. Correct "Code this relies on" where it is wrong.
- [ ] Prove natively on the pinned server, with probes in `libs/mysql/tests/native/`: `ALTER TABLE t DROP CHECK g, MODIFY c T` in one statement; which columns refuse a `CHECK` (`AUTO_INCREMENT`, referential actions); `CREATE TEMPORARY TABLE` and `DROP TEMPORARY TABLE` inside an open transaction do not commit; `TRUNCATE` commits; left-to-right `SET` in a single-table `UPDATE`; which conversions round with a note under the driver's strict `sql_mode` (`DECIMAL` scale, fractional seconds, float to integer, `CHAR` trailing spaces).
- [ ] Count, from the MySQL report, the probes of `INSERT`, `UPDATE`, `DELETE` and `TRUNCATE` that the ADR 0046 subset covers; record them in Goal and scope.
- [ ] Confirm ADR number 0065 is free on fetched `origin/main` and `origin/roadmap/*` refs.
- [ ] If a finding contradicts a decision, return rescope.
- [ ] Mark ADR 0065 **Accepted** with the date, linking this roadmap.
- [ ] Record `pnpm bench:dialects` for MySQL and set the speed budget in `libs/mysql/DEVELOPMENT.md`, as PGT-01 did.

**Acceptance:** ADR 0065 is Accepted, cites existing paths, and every "to confirm natively" fact it relies on has a passing native probe or a rescope; the baseline and budget are recorded.
**Depends on:** —
**Design:** ADR 0065, this roadmap's invariants.

### MYF-02 — Language service

- [ ] Move `Lifetime`, `Space` and `space` from `libs/postgresql/src/script-lifetimes.ts` to core, with the key fold as a parameter; PostgreSQL and SQLite use it (ADR 0065 Decision 2.1).
- [ ] Move the script diagnostics frame (precondition codes, ADR 0053 outcome codes) to core; each dialect gives its codes and `declaredNames` (Decision 2.2).
- [ ] `libs/mysql/src/script-lifetimes.ts`, `script-diagnostics.ts` and `language-service.ts`: `analyze` with diagnostics, declarations, references, rename lifetimes, symbols, the parse result and declaration subjects (ADR 0043 Decisions 2 and 3a); `complete` and `name` (ADR 0025), names quoted with backticks.
- [ ] Export `languageService` from the entry point and from `./language-service` in `libs/mysql/package.json`, as `@uncutsql/postgresql` does.
- [ ] VS Code: a MySQL project gets diagnostics, completion, rename, hovers and mapper types, with no "provides no UncutSQL language service" warning (`apps/vscode/src/extension.ts:88`). A test per feature.

**Acceptance:** the extension serves a MySQL project as it serves a PostgreSQL one; PostgreSQL and SQLite language-service tests pass unchanged; `analyze` stays within ADR 0025 Decision 6's latency budget on the MySQL fixtures.
**Depends on:** MYF-01
**Design:** ADR 0065 Decisions 2.1, 2.2 and 10.1. Reuses EA-04 (completion), SCR-08 (script language services), ETS-03 and ETS-04 (parse result, subjects).

### MYF-03 — Schema dependencies, managed databases, externals

- [ ] `schemaDependencies`: keys `relation` and `database`; needs of foreign keys, views, `CREATE INDEX`, `ALTER TABLE`, qualified names (ADR 0065 Decision 10.2). A directory with a view before its table loads in dependency order.
- [ ] Managed databases: `supportsManagedSchemas: true`; `managedSchemas` lists database names; the connection database is always managed and not listed; `checkManagedScope` diagnostics as ADR 0024 Decision 1 (Decision 10.3).
- [ ] `DECLARE EXTERNAL TABLE [db.]name (…)` in the MySQL grammar, with MySQL column types, keys and `NOT NULL`; built as a family that later roadmaps extend (functions with MYO, the accounts and privileges roadmap's members with MYP).
- [ ] `toDatabaseSchema` honours `externals` and `onExternalUse`; `supportsExternals: true`; seeded externals in static replay (ADR 0036 amendment, ADR 0038).
- [ ] Driver: preflight and per-run externals check from `INFORMATION_SCHEMA` (ADR 0024 Decision 5, ADR 0038 Decision 2). Prove natively which keys InnoDB accepts as a foreign-key target, as ADR 0024 P2.

**Acceptance:** a MySQL project with two managed databases and an external table referenced by a foreign key generates, applies, verifies and reports a changed external at apply, natively; a cycle between documents is refused as ADR 0062 Decision 4.
**Depends on:** MYF-01
**Design:** ADR 0065 Decision 10; ADRs 0024, 0038, 0062. Reuses PGA-02 and SLO-02.

### MYF-04 — Statement editing for rebase

- [ ] Move `fillPoint` and `temporaryName` to core next to `statementCarrier`; PostgreSQL and SQLite import them (ADR 0065 Decision 2.3).
- [ ] `libs/mysql/src/model/retarget.ts` for the `Undeclared<Kind>` failures MySQL reports, following PostgreSQL's.
- [ ] `editStatements` and `carryStatements` through core's `statementEditor` and `statementCarrier`, with MySQL's trivia skipper and statement codec.
- [ ] `rebase` with a skip and a retarget on MySQL migrations, end to end.

**Acceptance:** the rebase tests that PostgreSQL runs for skip and retarget pass on MySQL fixtures; PostgreSQL and SQLite outputs unchanged.
**Depends on:** MYF-01
**Design:** ADR 0065 Decision 2.3; ADR 0037 Decision 3; ADR 0050 Decision 1.

### MYF-05 — Data statement subset and data flows

- [ ] Move the repeated data-flow helpers (`opaque`, `columnRefs`, `tables`, `same`, guard recognition by re-encoding) to core; examine a core helper for structure steps from consecutive schemas and move it only if PostgreSQL's and SQLite's flows stay byte-identical (ADR 0065 Decision 2.5).
- [ ] Parse, resolve and replay the ADR 0046 subset: single-table `UPDATE … SET … [WHERE …]`, `DELETE FROM … [WHERE …]`, `INSERT INTO … [(columns)] VALUES …`, `TRUNCATE [TABLE]`. Every other form of these statements stays "not supported yet" for MYQ-04 (Decision 3.1).
- [ ] `onDataStatement` reporting: read and write sets, `overwrites`, `print`, `condition`; canonical print checked on two spellings per form (ADR 0046 Decisions 1.4 and 3).
- [ ] `toDataFlow` with structure steps for every structural statement the dialect models (Decision 3.3), defaults and `AUTO_INCREMENT` content (3.4), foreign-key side writes through `firedSideWrites` (3.6), the `externals` option (3.7).
- [ ] Core: composition, the overwrite check and the domains read `ValueExpression.Column.version`; the MySQL single-table `UPDATE` sets it for reads of columns assigned earlier in the statement (Decision 3.5). Native test: `SET a = b, b = a`.
- [ ] Data-flow tests against the engine for each form, as ADR 0048 Decision 9.

**Acceptance:** the report shows the subset's probes of `INSERT`, `UPDATE`, `DELETE` and `TRUNCATE` parsed and modelled; the composed flows of the native tests match the rows MySQL stores; PostgreSQL and SQLite flows unchanged.
**Depends on:** MYF-03
**Design:** ADR 0065 Decisions 2.5 and 3; ADRs 0046, 0048, 0054 Decision 2. Reuses DMG-03, DMG-13, DMG-14 and DMG-18.

### MYF-06 — Transaction groups and the capability gate

- [ ] Driver: split a file into steps; consecutive statements that do not commit implicitly form a group run as `START TRANSACTION`, statements, progress `UPDATE`, `COMMIT`; one inspection after the group (ADR 0065 Decision 4.1–4.3).
- [ ] Resumption: the progress row ends at a step boundary; ADR 0010's case 2 applies to DDL steps only (4.4). Native tests interrupt inside a group (connection killed, statement failing) and resume.
- [ ] Allowlist: the MYF-05 subset and the guard forms of Decision 4.5; reserved temporary names (4.7); the profile states whether data statements are allowed: `mysqlProfile` yes, `mariadbProfile` no (4.6).
- [ ] Group failure messages (4.8).
- [ ] CLI: the four `experimental` gates become `toDataFlow` gates (Decision 5); a libSQL native test confirms a finalized data migration applies.

**Acceptance:** a MySQL draft with an authored `UPDATE` finalizes and applies natively, and a rerun after a failure inside its group applies each row once; MariaDB still refuses data statements, in the CLI and in its driver.
**Depends on:** MYF-05
**Design:** ADR 0065 Decisions 4 and 5; ADR 0010 Decision 3; ADR 0046 Decision 2.

### MYF-07 — Type-change questions and guards

- [ ] `typeChange` for every pair of the modelled types: `classify`, `conversionKind: "implicit"`, `displayTypes`, `validateFallback` (ADR 0065 Decision 6.1–6.2), each pair proven natively under the driver's session, as TCG-04 did.
- [ ] Guards as `CHECK` constraints in phase 1, dropped by the converting `ALTER TABLE` (6.3); exact round-trip and convertibility predicates (6.4).
- [ ] Fallback by `UPDATE` before the guarded `MODIFY`, or by expand/fill/contract when the literal does not fit the source type (6.5; the second path completes in MYF-09).
- [ ] Refuse the conversions that read `time_zone` (6.6); `ENUM` and `SET` label removal `may_fail`, append and reorder lossless (6.7); down conversions classified (6.8).
- [ ] Flows: guards recognized by parsed shape as plumbing; `ColumnConverted` explained by the type-change correspondence.

**Acceptance:** for each `may_lose` and `may_fail` pair, a native test shows the guard aborting before any loss and the fallback writing the literal; no generated `MODIFY` changes a type without its question.
**Depends on:** MYF-05
**Design:** ADR 0065 Decision 6; ADR 0042.

### MYF-08 — Fit guards and cost preview

- [ ] `fitGuard` with the answers of ADR 0065 Decision 7.2, reading the `mysql:statement IGNORE` table option that MYQ will set; the reason table in `libs/mysql/DEVELOPMENT.md` (ADR 0049 E9).
- [ ] If a reason answers `Guard`, build the temporary-table form inside the group (Decision 7.3, 4.5); otherwise record that none does.
- [ ] Structure costs from online DDL: `Rewrite`, `IndexBuild`, `Scan`, `Lock` with the metadata lock mode, each action's algorithm proven natively (Decision 7.4).

**Acceptance:** finalize and `generate` answer every MayNotFit write of the MYF-05 subset with the MySQL hook, never the refuse-all fallback; the cost preview of a MySQL migration names its copies and index builds.
**Depends on:** MYF-05, MYF-07
**Design:** ADR 0065 Decision 7; ADR 0049. Reuses DMG-16 and DMG-17.

### MYF-09 — "Migrate" answer and rebase of data migrations

- [ ] Move the core part of `migratedOf`, `fillLine`, `fillSubjects` and `relaxedColumn` to core (ADR 0065 Decision 2.4).
- [ ] Expand/fill/contract for MySQL: relaxed `ADD COLUMN … AFTER`, renames in expand, temporary names within 64 characters, contract step by step, fill as one group (Decision 8.1–8.4).
- [ ] Down tail with the `AUTO_INCREMENT` warning line (8.5).
- [ ] The type-change fallback through expand/fill/contract (Decision 6.5).
- [ ] Rebase, `regenerate` and stale drafts with authored data on MySQL; carry at the core fill point (8.6, ADR 0050).

**Acceptance:** the PostgreSQL data-migration scenarios of DMG-10 and DMG-19 pass on MySQL fixtures natively, up and down; a failed contract resumes forward.
**Depends on:** MYF-04, MYF-06, MYF-08
**Design:** ADR 0065 Decisions 2.4 and 8; ADRs 0047 and 0050.

### MYF-10 — Type limits

- [ ] `maxLength` for `CHAR(n)` and `VARCHAR(n)`; none for the byte-limited text types; no non-finite numbers for `FLOAT` and `DOUBLE` (ADR 0065 Decision 9).
- [ ] Check integer and `DECIMAL` limits through the contract, the Zod and Effect output, in `apps/demo/tests/codegen-mysql.test.ts`.

**Acceptance:** the MySQL demo's generated Zod and Effect schemas reject a too-long `VARCHAR` value and a non-finite double.
**Depends on:** MYF-01
**Design:** ADR 0065 Decision 9; ADR 0052. Reuses LIM-02.

### MYF-11 — `extract`

- [ ] Driver `extract` over the managed databases, with `unsupported` and `dependent` omissions (ADR 0065 Decision 11.1–11.2).
- [ ] `restoreDefinitions` and `schemaParts` in `@uncutsql/mysql`; definitions from `INFORMATION_SCHEMA` or `SHOW CREATE`, relativized; an unreadable text is an omission (11.3).
- [ ] One part per table in load order, one directory per database (11.4); self-check (11.5); consistent read-only snapshot (11.6).
- [ ] Invariant 7 on the syntax coverage setups and the demo schemas: extract, replay, compare.

**Acceptance:** `extract` on a database built by the demo's MySQL migrations writes files that `generate` reads back with no change; each omission kind has a test.
**Depends on:** MYF-03
**Design:** ADR 0065 Decision 11; ADRs 0031 and 0062 Decision 5. Reuses PGA-11 and SLO-04.

### MYF-12 — `adopt` and `compact`

- [ ] Replay database: the `replayDatabase` option, else the created and dropped `__uncutsql_replay_<hash>` for `adopt`; a chain that creates databases requires `replayDatabase` on another server (ADR 0065 Decision 12.1–12.2).
- [ ] Replay through the statement loop with groups (12.3); comparison by canonical model and fingerprint (12.4); history initialization (12.5).
- [ ] `compact` with data, rows as `INSERT` statements in foreign-key order (12.6); privilege messages (12.7).
- [ ] Remove "adopt is not available for MySQL" and update ADR 0010 Decision 7's table in the README.

**Acceptance:** a demo scenario adopts an existing MySQL database built outside UncutSQL, then compacts its chain with data, natively.
**Depends on:** MYF-06, MYF-11
**Design:** ADR 0065 Decision 12; ADRs 0032, 0033, 0046 Decision 7. Reuses PGA-12, PGA-13 and DMG-07.

### MYF-13 — Documentation, demo, speed check, release

- [ ] `libs/mysql/README.md`, `libs/mysql-driver/README.md` and the CLI guide: the new capabilities, the groups, the step-by-step contract and its consequence (ADR 0065 Consequences).
- [ ] Demo: a MySQL data migration with a `migrate` answer, end to end.
- [ ] `pnpm bench:dialects` within MYF-01's budget.
- [ ] Changesets for `@uncutsql/core`, `@uncutsql/cli`, `@uncutsql/mysql`, `@uncutsql/mysql-driver`, and the packages whose code moved.

**Acceptance:** documentation, demo and changesets are in; the speed budget holds; MySQL stays experimental (ADR 0064 Decision 8).
**Depends on:** MYF-02, MYF-09, MYF-10, MYF-12
**Design:** ADR 0065.

## Later, out of scope

- **The query graph target for MySQL** (`@uncutsql/query`, `@uncutsql/generator-query`): its own ADR after ADRs 0060 and 0063 settle (ADR 0065 Decision 13). No MySQL grammar roadmap relies on it.
- **Data statement forms beyond the ADR 0046 subset:** the MySQL queries roadmap (MYQ-04).
- **External functions and other `DECLARE EXTERNAL` members:** the schema objects and the accounts and privileges roadmaps.
- **`ENUM` and `SET` label renames:** the types and expressions roadmap.
- **MariaDB capabilities:** not a target (ADR 0064 Decision 9).
- **Abandoning a partly applied migration:** still restore from a backup (ADR 0010 Decision 3).
