# MySQL foundations roadmap

## Goal and scope

MySQL's dialect record lacks most of what PostgreSQL's grammar roadmaps extend form by form: data flows, data statements in migrations, type-change and fit guards, statement editing for rebase, schema dependencies, externals and managed databases, the language service, type limits, `extract`, `adopt` and `compact` ([ADR 0065](../adr/0065-mysql-foundations.md) Decision 1 lists the gaps). This roadmap adds all of them, so that every later MySQL roadmap has the same acceptance as its PostgreSQL counterpart: a form is done when replay, `diff`, `generate`, `extract`, the data-flow model and the guards all handle it ([ADR 0064](../adr/0064-mysql-full-grammar.md) Decision 6). It is the second step of ADR 0064 Decision 7, after the [MySQL syntax coverage roadmap](mysql-syntax-coverage.md).

It owns no report section of its own. It parses the ADR 0046 Decision 1 subset of data statements (ADR 0065 Decision 3.1), which moves the figures of the queries roadmap's sections `INSERT`, `UPDATE`, `DELETE` and `TRUNCATE`; those sections stay the [MySQL queries roadmap](mysql-queries.md)'s, and any ADR 0046 Decision 1 form MYF does not parse falls to MYQ-04. MYF-01 counted the subset literally against the catalog and the current expression codec: `INTO` and `VALUES` are required, only the `AS` alias of `UPDATE` is included, `DELETE` has no alias clause, and `TRUNCATE` takes one target.

| Section    | Positive probes in the MYF subset | All positive probes | Projected forms covered / partial / missing |
| ---------- | --------------------------------: | ------------------: | ------------------------------------------- |
| `INSERT`   |                                 2 |                  33 | 0 / 1 / 15                                  |
| `UPDATE`   |                                 4 |                  22 | 1 / 1 / 8                                   |
| `DELETE`   |                                 2 |                  26 | 1 / 0 / 10                                  |
| `TRUNCATE` |                                 3 |                   3 | 2 / 0 / 0                                   |
| **All**    |                            **11** |              **84** | **4 / 2 / 33**                              |

The current report still parses none of these statements. Rejection probes are separate: 9 of their 12 refusals follow from the subset boundary and 3 depend on the setup's schema; none is added to the positive numerator.

Decided 2026-12-18 (Claude), with MYF-R1, MYF-R2 and MYF-R3 decided by the user on 2026-12-19 (ADR 0065 "Open questions"):

- **Data statements run in transaction groups.** Consecutive statements that do not commit implicitly run in one transaction with the progress update, so a failure rolls the group back and `apply` reruns it (ADR 0065 Decision 4). This lifts ADR 0046 Decision 2.3's objection for MySQL.
- **Data migrations are gated on an explicit `supportsDataStatements` capability, not on `experimental` or the incidental presence of `toDataFlow`.** MySQL stays experimental until MYS; libSQL receives the capability with its proven implementation (Decision 5). The user decided **MYF-R2** in favor of that explicit capability: D1's inherited `toDataFlow` does not open its gates, and D1 stays refused until its driver and end-to-end behavior are proven (ADR 0065 Open question 9).
- **Type-change guards are `CHECK` constraints added first**, dropped by the converting `ALTER TABLE` where MySQL accepts that `CHECK` (Decision 6.3). MYF-01 proved the combined statement atomic, but also proved errors 3818/3823 on `AUTO_INCREMENT` and some referential-action columns. The user decided **MYF-R1** in favor of a conservative `generate` refusal for those conversions, naming the restriction and requiring an authored expand/fill/contract; no unguarded `MODIFY` is allowed (ADR 0065 Open question 8). Fallback is an `UPDATE` before `MODIFY` when the literal fits both types, expand/fill/contract otherwise (Decision 6.5).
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

| ID     | Owner                     | Depends on                     | Deliverable                                                | Relative effort | Status                      |
| ------ | ------------------------- | ------------------------------ | ---------------------------------------------------------- | --------------- | --------------------------- |
| MYF-01 | Docs / MySQL              | —                              | ADR 0065 accepted, native facts, speed budget, form counts | Low–medium      | ✅ Done (MYF-R1/R2 decided) |
| MYF-02 | Core / MySQL / VS Code    | MYF-01                         | Language service                                           | Medium          | 🟨 Active                   |
| MYF-03 | Core / MySQL / driver     | MYF-01                         | Schema dependencies, managed databases, externals          | Medium–high     | 🟨 Active                   |
| MYF-04 | Core / MySQL              | MYF-01                         | Statement editing for rebase                               | Low             | 🟨 Active                   |
| MYF-05 | Core / MySQL              | MYF-03                         | Data statement subset and data flows                       | High            | ⬜ Todo                     |
| MYF-06 | Driver / CLI              | MYF-05                         | Transaction groups and the capability gate                 | Medium–high     | ⬜ Todo                     |
| MYF-07 | MySQL                     | MYF-05                         | Type-change questions and guards                           | High            | ⬜ Todo                     |
| MYF-08 | MySQL                     | MYF-05, MYF-07                 | Fit guards and cost preview                                | Medium          | ⬜ Todo                     |
| MYF-09 | Core / MySQL / CLI        | MYF-04, MYF-06, MYF-08         | "Migrate" answer and rebase of data migrations             | High            | ⬜ Todo                     |
| MYF-10 | MySQL / TypeScript / demo | MYF-01                         | Type limits                                                | Low             | ✅ Done                     |
| MYF-11 | MySQL / driver / CLI      | MYF-03                         | `extract`                                                  | High            | ⬜ Todo                     |
| MYF-12 | Driver / CLI              | MYF-06, MYF-11                 | `adopt` and `compact`                                      | Medium          | ⬜ Todo                     |
| MYF-13 | All                       | MYF-02, MYF-09, MYF-10, MYF-12 | Documentation, demo, speed check, release                  | Low             | ⬜ Todo                     |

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
    class F1,F10 done
    class F2,F3,F4 active
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

The queries roadmap starts when this roadmap closes (ADR 0064 Decision 7.2). It relies on `toDataFlow`, `onDataStatement` reporting, `fitGuard`, the groups and the capability gate (MYF-05, MYF-06, MYF-08).

### MYF-01 — ADR 0065 accepted, native facts, speed budget, form counts

- [x] Check ADR 0065 against the code as it is then: the `Dialect` members, the four CLI gates, `allowed` in `libs/mysql-driver/src/script.ts`, the duplicated helpers of Decision 2, `ValueExpression.Column.version`. Correct "Code this relies on" where it is wrong.
- [x] Prove natively on the pinned server, with probes in `libs/mysql/tests/native/`: `ALTER TABLE t DROP CHECK g, MODIFY c T` in one statement; which columns refuse a `CHECK` (`AUTO_INCREMENT`, referential actions); `CREATE TEMPORARY TABLE` and `DROP TEMPORARY TABLE` inside an open transaction do not commit; `TRUNCATE` commits; left-to-right `SET` in a single-table `UPDATE`; which conversions round or truncate under the driver's strict `sql_mode`, with which note (`DECIMAL` scale, fractional seconds, `FLOAT`/`DOUBLE` to integer, `CHAR` trailing spaces).
- [x] Count, from the MySQL report, the probes of `INSERT`, `UPDATE`, `DELETE` and `TRUNCATE` that the ADR 0046 subset covers; record them in Goal and scope.
- [x] Confirm ADR number 0065 is free on fetched `origin/main` and `origin/roadmap/*` refs.
- [x] If a finding contradicts a decision, return rescope: MYF-R1 and MYF-R2 are recorded in ADR 0065 Open questions 8 and 9.
- [x] Mark ADR 0065 **Accepted** with the date, linking this roadmap, with those two cases explicitly reserved.
- [x] Record `pnpm bench:dialects` for MySQL and set the speed budget in `libs/mysql/DEVELOPMENT.md`, as PGT-01 did.

**Status (2026-12-19): done; MYF-R1 and MYF-R2 decided.** The eight probes in `libs/mysql/tests/native/foundations.ts` pass with the rest of `@uncutsql/mysql` (767 tests). They record the combined `ALTER TABLE` and its atomicity, the exact error 3818/3823 `CHECK` matrix with child/other/parent-column controls, transaction status flags and rollback readback, left-to-right `UPDATE`, and the noted versus silent strict-session conversions, including exact-literal versus `FLOAT`/`DOUBLE` halfway rounding. ADR 0065 is Accepted with the code corrections and both rescopes explicit. The number 0065 is absent from fetched `origin/main` at `d9b0e8a5`; the roadmap fetch left no `origin/roadmap/*` refs. The fresh default `pnpm bench:dialects` exited 0 and the baseline and ratio-1.25 budget are in `libs/mysql/DEVELOPMENT.md`. The user subsequently chose MYF-R1's conservative `generate` refusal and MYF-R2's explicit data-statement capability; MYF-07 and MYF-06 implement those boundaries while independent milestones continue under ADR 0064 Decision 2.4.

**Amendment (2026-12-20): a separate `languageService.analyze` latency contract.** Before any analyze benchmark row is used, MYF-02 records a baseline for the pushed bounded analyzer on each named input: `schema/valid/foreign-keys.sql`, `qualified-names.sql`, `indexes.sql`, `checks.sql`, `defaults.sql`, `generated.sql` and `views.sql`; `equivalence/column-actions.a.sql`, `key-actions.a.sql` and `rename-table.a.sql`; `schema/rejected/invalid/trailing-comma.sql`; and deterministic `synthesizeMysql(25)`. Every row uses five warm-ups plus 30 samples and records median and p95. At MYF-13, each named fixture's analyze median may be at most 1.25× its recorded baseline on the same machine, command, inputs and iteration counts; p95 is recorded alongside it. This budget does not inherit ADR 0025 Decision 6's completion thresholds or ratio. `complete` retains that separate ADR 0025 contract at every approved site.

**Acceptance:** ADR 0065 is Accepted, cites existing paths, and every "to confirm natively" fact it relies on has a passing native probe or a rescope; the baseline and budget are recorded.
**Depends on:** —
**Design:** ADR 0065, this roadmap's invariants.

### MYF-02 — Language service

- [x] Move PostgreSQL's `Lifetime`, `Space` and `space` from `libs/postgresql/src/script-lifetimes.ts` to core, with the key fold as a parameter; adapt SQLite's distinct lifetime walk (which has no `Space` or `space`) to it with `uppercaseAscii`, keeping both dialects' keys and output unchanged (ADR 0065 Decision 2.1).
- [x] Define the script diagnostics frame in core with explicit adapters for PostgreSQL's precondition/outcome filters and `hasLocalFailure`, and SQLite's `undeclared`/`atEnd` handling and result shape; each dialect gives its codes and `declaredNames`, with diagnostics unchanged (Decision 2.2).
- [ ] `libs/mysql/src/script-lifetimes.ts`, `script-diagnostics.ts` and `language-service.ts`: `analyze` with diagnostics, declarations, references, rename lifetimes, symbols, the parse result and declaration subjects (ADR 0043 Decisions 2 and 3a); `complete` and `name` (ADR 0025), names quoted with backticks.
- [ ] Export `languageService` from the entry point and from `./language-service` in `libs/mysql/package.json`, as `@uncutsql/postgresql` does.
- [ ] VS Code: a MySQL project gets diagnostics, completion, rename, hovers and mapper types, with no "provides no UncutSQL language service" warning (`apps/vscode/src/extension.ts:88`). A test per feature.

**Progress (2026-12-19): shared frames done, MySQL service active.** Core now owns the lifetime/space and script-diagnostics frames, with PostgreSQL and SQLite adapters and characterization tests. The MySQL service, exports and VS Code integration remain open. Parent-run pure selections, not package-wide suites:

- Core `tests/script-lifetimes.test.ts`, `tests/script-diagnostics.test.ts` and `tests/language-service.test.ts`: 38/38.
- PostgreSQL `tests/extension-language-service.test.ts`, `tests/language-service-comments.test.ts`, `tests/language-service-context.test.ts`, `tests/language-service-script.test.ts`, `tests/language-service-triggers.test.ts`, `tests/language-service-types.test.ts`, `tests/language-service.test.ts` and `tests/script-diagnostics.test.ts`: 104/104.
- SQLite `tests/language-service.test.ts`, `tests/language-service-context.test.ts`, `tests/language-service-script.test.ts`, `tests/script-diagnostics.test.ts` and `tests/script-lifetimes.test.ts`: 65/65.
- D1 `tests/conformance.test.ts` and `tests/package.test.ts`: 44/44.
- libSQL's ten root `tests/*.test.ts` files, excluding `tests/native/*.test.ts`: 254/254.

The five packages' typechecks and the touched files' lint/format are green. No package-wide PostgreSQL suite and no native suite was run. The frame's non-`SchemaDiffError` default is explicit in the PostgreSQL adapter: it broadens only replay's out-of-contract failure path and is characterized in core's tests.

**Progress (2026-12-20): the optional rename-context contract is done; the MySQL service remains active.** The user approved `name(input, previousNameKey?)`: the extension forwards the selected declaration's opaque `nameKey`, MySQL will use self-describing `preserve`/`foldAscii` key families and fail closed when context is missing or unknown, and existing one-argument PostgreSQL/SQLite implementations remain unchanged. Core, the production VS Code target-selection path, compatibility tests and ADR 0018 Decisions 1/4/6 now implement that contract; the final independent review is APPROVE with no findings. Parent proof: 29/29 core tests, 25/25 VS Code tests, 99/99 named PostgreSQL tests and 59/59 named SQLite tests, all four typechecks, the VS Code build, and scoped lint/format/boundary/diff checks pass. No native or extension-host GUI test ran, so live-host rename and every MySQL service checkbox remain open. For the remaining slices the user also approved direct MySQL completion analogues plus only proven `ALTER TABLE` occurrences, and separate latency contracts: `complete` keeps ADR 0025 Decision 6, while `analyze` gets its own named-fixture median/p95 baseline and a 1.25× median regression budget amended into MYF-01 before use.

**Progress (2026-12-20): the internal MySQL script-lifetime primitive is done; analysis and exports remain open.** `script-lifetimes.ts` now preserves exact relation identities, folds column keys with MySQL's ASCII-only rule, distinguishes the unnamed connection database, suffixes ended keys with the established source hash, preserves column lifetimes through atomic left-to-right `RENAME TABLE` pairs, and handles drops, drop-database and cross-document placeholders. The independent review is APPROVE with no blockers. Parent proof: 21/21 focused MySQL/core tests plus scoped TypeScript, lint, format and diff checks pass; the reviewer also matched the rename planner against an independent atomic model in 69,904 generated cases. This slice adds no package export, analyzer, diagnostics adapter, completion, rename `name()` or VS Code behavior, so every MYF-02 checkbox remains open.

**Progress (2026-12-20): the internal MySQL script-diagnostics adapter is done; analysis and exports remain open.** `script-diagnostics.ts` reuses the core frame and MySQL replay to report failed statements, local failure and shown diagnostics in order. It suppresses only absence diagnostics whose targets are nowhere declared, keeps later declarations visible, fails closed on ambiguous targets and shows every other replay code. Column absences use the relation-anchored rule approved on review: a declared parent relation or a later column declaration keeps the error visible; suppression requires both to be absent, which also preserves second-drop errors after `RENAME TABLE`. The final independent review is APPROVE with no findings. Parent proof: 22/22 focused MySQL/core tests plus scoped TypeScript, lint, format, test-group and diff checks pass, with raw-replay assertions preventing vacuous suppression tests. This slice adds no package export, analyzer, completion, rename `name()` or VS Code behavior, so every MYF-02 checkbox remains open.

**Progress (2026-12-20): bounded internal MySQL `analyze` is done; naming, completion, exports and VS Code remain open.** The new unexported analyzer combines total parse/replay/Outline analysis with base declarations, managed foreign-key/view references and surviving declaration subjects. Source-map-only wrappers identify qualified table names and foreign-key referenced columns without changing AST values or encoded bytes. Managed-origin-aware external filtering preserves managed lifetimes and key-column grouping; empty known external context analyzes normally while malformed or nonempty unsupported context fails closed. Successful views receive lifetimes and base-only declarations, and drops/applicable renames are handled. Failed local or combined-replay `CREATE TABLE`/`CREATE VIEW` statements do not mutate analysis state: when combined replay is available its failure set alone gates mutations, matching the displayed diagnostics; parse fallback and no-context mode use local failures. Previous-document-only failures do not block independent current statements. The accepted first-slice boundary intentionally closes declarations/references/subjects document-wide on any `ALTER TABLE`, while retaining AST/replay/Outline. The final independent review is APPROVE with no findings after divergence, opposite-divergence, fallback and raw-combined controls. Parent proof: 245/245 focused pure MySQL tests and root TypeScript, format, lint, codegen-boundary, test-group and publishability checks pass; the reviewer separately passes all 43 new named tests. No native test ran. This slice adds no `complete`, `name()`, occurrence/resolved-name API, package export, VS Code integration or benchmark, so the MYF-02 checkboxes remain open.

**Progress (2026-12-20): the internal MySQL `name()` module is done; analyzer/service wiring remains open.** The bounded module implements `name(input, previousNameKey?)` with canonical self-describing `preserve`/`foldAscii` keys, conditional backticks, semantic identifier validation and the 64-code-point limit via `[...name].length`; non-BMP input remains rejected. Missing context always fails closed and no composite key is emitted. Unknown, malformed and noncanonical previous context is refused in both families, and every issued key is consumable in the same family. The settled both-family emission for unresolved tokens belongs to later occurrence wiring as separate single-family entries, not as a `SchemaName.nameKey`. The final independent review is APPROVE after regressions for those blockers. Parent proof: 55/55 MySQL language-service tests, 44/44 named PostgreSQL tests and 29/29 named SQLite tests, with scoped format/lint and root TypeScript/format/lint checks green. No native or extension-host test ran. This slice deliberately adds no analyzer declaration keys, `languageService` wiring, package export, `complete` or VS Code behavior, so the combined MYF-02 checkbox remains open.

**Progress (2026-12-24): analyze benchmark instrumentation and its timing baseline are done.** The benchmark imports the internal bounded service directly and adds explicit rows for the eleven amended fixtures plus deterministic `synthesizeMysql(25)`, with five warm-ups and 30 samples by default, median/p95 output, and stable totality, bytes, statement-count, diagnostic-count and AST-presence assertions. A named pure test pins the same fixture table. All analyze preflight, warm-up, measurement and output run after the legacy completion and ordering sections, preserving their established sequence and JIT/GC context. The instrumentation's independent review is APPROVE; parent proof was 56/56 explicit language-service/input tests with root/MySQL TypeScript and scoped format/lint/diff checks green. The subsequent recorded `node scripts/bench/dialect-baseline.ts` invocation (canonical equivalent launcher `pnpm bench:dialects`) exited 0 on clean HEAD `d912d9a7` with no concurrent agent or test, on darwin 27.3.0 arm64/Apple M5 Pro/Node 24.22.2. `language-service.ts` is byte-identical to `2a87b73d`, and the run explicitly includes the seeded-replay dependency from `5675f322`. All twelve median/p95 rows and the machine/source verification are recorded in `docs/dialects-baseline.md` and `libs/mysql/DEVELOPMENT.md`; the per-fixture 1.25× median regression budget is now active for MYF-13. No performance claim is made for the still-unwired `name()` or unimplemented `complete`.

**Acceptance:** the extension serves a MySQL project as it serves a PostgreSQL one; PostgreSQL and SQLite language-service tests pass unchanged; `complete` stays within ADR 0025 Decision 6's latency budget at every approved MySQL site; `analyze` stays within the separate named-fixture median/p95 baseline and 1.25× median regression budget amended into MYF-01 before its benchmark row is used.
**Depends on:** MYF-01
**Design:** ADR 0065 Decisions 2.1, 2.2 and 10.1. Reuses EA-04 (completion), SCR-08 (script language services), ETS-03 and ETS-04 (parse result, subjects).

### MYF-03 — Schema dependencies, managed databases, externals

- [x] `schemaDependencies`: keys `relation` and `database`; needs of foreign keys, views, `CREATE INDEX`, `ALTER TABLE`, qualified names (ADR 0065 Decision 10.2). A directory with a view before its table loads in dependency order.
- [x] **MYF-R3 (user decision 2026-12-19):** extend `schemaDependencies` with `DROP TABLE`/`DROP VIEW` relation-target needs and bare `ALTER DATABASE`/`DROP DATABASE` database needs, with ordering and replay tests (ADR 0065 Open question 10).
- [x] Managed databases: `supportsManagedSchemas: true`; `managedSchemas` lists database names; the connection database is always managed and not listed; `checkManagedScope` diagnostics as ADR 0024 Decision 1 (Decision 10.3). Static record and CLI scope are proven; native two-database/driver acceptance remains below.
- [x] `DECLARE EXTERNAL TABLE [db.]name (…)` in the MySQL grammar, with MySQL column types, keys and `NOT NULL`; built as a family that later roadmaps extend (functions with MYO, the accounts and privileges roadmap's members with MYP).
- [ ] `toDatabaseSchema` honours `externals` and `onExternalUse`; `supportsExternals: true`; seeded externals in static replay (ADR 0036 amendment, ADR 0038).
- [ ] Driver: preflight and per-run externals check from `INFORMATION_SCHEMA` (ADR 0024 Decision 5, ADR 0038 Decision 2). Prove natively which keys InnoDB accepts as a foreign-key target, as ADR 0024 P2.

**Progress (2026-12-20): schemaDependencies and MYF-R3 done, managed databases and externals active.** The hook shares replay's foreign-key database resolution, keeps view needs before declaration, and processes rename sources/destinations left to right. The initial slice was reviewed APPROVE with no remaining findings; its pure proof was 17/17 focused dependency tests, 18/18 CLI load-order tests, 594 MySQL tests with 192 native tests explicitly skipped, and 238/238 MariaDB tests outside `native.test.ts`. **MYF-R3** now adds every `DROP TABLE`/`DROP VIEW` relation-target and bare `ALTER DATABASE`/`DROP DATABASE` replay-order edge (ADR 0065 Open question 10). Its independent review is APPROVE with no findings; the focused MySQL and CLI suites pass 19/19 each, covering multiple targets, reverse path order, real temporary-directory check/codegen and successful replay. MySQL/CLI typechecks and scoped lint/format are green. These tests prove the added edges, not every possible mirror-replay dependency; managed databases and externals remain open.

**Progress (2026-12-20): shared managed-scope rules done, MySQL enablement and externals active.** Core now has `ManagedSchemaRules` and `normalizeManagedSchemaRules`; CLI and PostgreSQL use them, with dialect-required list validation in the default `resolveConfig` and structural resolution for init/editor. `configValidationCapability = 1` makes VS Code refuse older workspace CLIs atomically, with a warning and bundled fallback. Editor discovery is explicitly structural: paths that never reach `loadDialectModule` perform no dialect-dependent managed-schema validation; regular schema providers retain the exact language service on `dialectError`, while mapping/down paths requiring the dialect stay disabled. The final independent review is APPROVE. Parent proof: 89/89 focused CLI tests, 10/10 core externals tests, 66/66 named PostgreSQL tests and 17/17 VS Code tests; the implementer's broad suites pass 342 CLI tests with 0 failures and 20 pre-existing environmental skips, and 430/430 core tests. All five typechecks, CLI/VS Code builds and scoped lint/format are green. No native or extension-host GUI tests ran. Real MySQL `supportsManagedSchemas`, managed-database acceptance and externals remain open.

**Progress (2026-12-20): real MySQL managed-database scope enabled.** The dialect declares `supportsManagedSchemas: true` and `{ noun: "Database", predefined: [] }`, while remaining experimental; MariaDB tests guard against capability leakage. Real-module CLI cases prove the default connection-plus-created databases scope, explicit `[]` as connection-only, refusal of a created unlisted database, acceptance of a listed created database, and refusal of a listed database no file creates. Independent review is APPROVE with no findings. Parent proof: 26/26 managed-schema CLI tests, 91/91 broader focused CLI tests, 7/7 MySQL package tests and 6/6 MariaDB package tests; MySQL passes 643 tests with 192 native tests explicitly skipped, and 238/238 named non-native MariaDB tests pass. MySQL, MariaDB and CLI typechecks, the MySQL build, and scoped lint/format are green. No native tests ran. This closes the static managed-database item only; native two-database/driver acceptance and every externals item remain open.

**Progress (2026-12-20): external-key and catalog native facts proven.** Raw MySQL 8.4.13.1 probes now cover composite primary/unique keys, cross-database targets, exact/permuted/leading-subset references, `DESC`, functional and mixed-functional uniques, non-unique indexes, invisible uniques, non-InnoDB and partitioned InnoDB tables, views, prefixes, unique table constraints and standalone `CREATE UNIQUE INDEX`. They also pin the exact `TABLES`, `COLUMNS`, `STATISTICS` and `TABLE_CONSTRAINTS` rows needed by the future external checker, including ordered parts, charsets/collations, `CREATE_OPTIONS`, `SUB_PART`, `EXPRESSION`, `COLLATION`, `IS_VISIBLE` and engine/table kind. Exact ordered full-column keys (including `DESC`, invisible with an explicit primary key, and standalone unique indexes) are accepted; permuted/leading-subset/non-unique/prefix/functional targets fail with errno 6125, and non-InnoDB/view targets with errno 1824; a partitioned InnoDB target with an exact unique key fails with errno 1506 (`CREATE_OPTIONS = "partitioned"`). A `NOT NULL` unique index that becomes the clustered primary key cannot be invisible (errno 3522). A non-lexical `u_ba (b, a)` proves that catalog comparison preserves key-part order rather than sorting column names. The same session asserts `restrict_fk_on_non_standard_key = 1` before the matrix and after the driver's `setUpSession`, without setting the variable. The full `libs/mysql/tests/native.test.ts` passes 205/205 and `libs/mysql-driver/tests/native.test.ts` passes 90/90, run serially; the focused probes pass 7/7 and 1/1, pure driver connection/profile tests 19/19, and restored MySQL package/conformance tests 170/170. Both package typechecks and scoped lint, format and diff checks are green. These are proof gates only: `DECLARE EXTERNAL TABLE`, `supportsExternals`, the driver checker and native two-database acceptance remain open.

**Progress (2026-12-20): external-key declaration contract decided.** The user selected **Option A, the ADR-minimal contract**: full-column ordered `PRIMARY KEY`/`UNIQUE` without names; named forms, `DESC`, prefixes, functional/mixed-functional parts and `USING` are refused in the declaration. At apply time, live index names, `COLLATION` and `IS_VISIBLE` are ignored because the declaration does not carry them, while identity, ordered columns/arity, uniqueness and full-column parts are compared, and only an unpartitioned InnoDB base table is accepted (`CREATE_OPTIONS` distinguishes partitioning). Live `DESC` and secondary invisible unique indexes can therefore satisfy a declaration. The broader native `PrimaryKey.properties.parts` + `DatabaseIndex` contract is explicitly not selected.

**Progress (2026-12-20): external declaration grammar and the S2a model are done; references and apply remain open.** The Option A grammar/AST slice is pushed at `dcd45405`. `toDatabaseSchema` now registers authored declarations under `externals.tables`, with folded column keys, explicit `NOT NULL`, and unnamed ordered full-column primary/unique keys; structural checks refuse multiple primary keys and unknown key columns. Unqualified declarations and declarations in managed databases are refused, undeclared qualified databases are exempt, and final namespace scope, case mismatches/collisions, duplicates and combined-document origins are diagnosed per declaration occurrence. Managed statements read external case membership but never mutate external declarations; MariaDB refuses a declaration AST even when it bypasses the grammar. The final independent review is APPROVE with no findings. Parent proof: 669/669 explicit pure MySQL tests, 241/241 explicit pure MariaDB tests, both typechecks, scoped lint/format/diff checks, and five independent blocker probes pass. No native tests ran. This does **not** close the combined `toDatabaseSchema`/`onExternalUse`/`supportsExternals` checkbox: foreign-key/view reference resolution and semantic lookup, the canonical writer, seeded replay, the callback, the public capability, the driver checker and native two-database acceptance remain open.

**Progress (2026-12-20): S2b external reference resolution and semantic parent lookup are done; writing and apply remain open.** Authored external tables now resolve as foreign-key parents in `CREATE TABLE` and `ALTER TABLE`, and as view `FROM` reads, only after their declaration is reached. Option A matching requires the exact ordered full-column primary/unique key and arity; wrong order, leading subsets, missing columns and nonunique keys are refused. Dated declaration events and live case-folded managed registries preserve source order, managed relation/view precedence and managed forward leniency across drops, renames, case variants, self-references and combined documents. Semantic resolution uses externals as parents only, never as entries in `SemanticSchemaResolution.relations`; managed statements still never mutate them. The final independent review is APPROVE with no findings. Parent proof after the last edit: 688/688 explicit pure MySQL tests and 241/241 explicit pure MariaDB tests, both typechecks, scoped lint/format/boundary/diff checks, and independent forward/drop/managed-precedence/self-reference probes pass. No native tests ran. The canonical writer, seeded replay, `onExternalUse`, public `supportsExternals`, driver checker and native two-database acceptance remain open, so the combined externals checkbox is still unchecked.

**Progress (2026-12-20): the S3 canonical external writer and validation gateway are done; seeds and apply remain open.** Valid Option A external models now write as `DECLARE EXTERNAL TABLE` in canonical table order, between `CREATE DATABASE` and managed tables/views, with declared column spellings, primary key first and UNIQUE model order preserved. A shared gateway enforces exact own-key shapes, rejects repeated key columns and malformed JSON without defects, preserves full `fromSchema` walk diagnostics, and gives canonicalization a limited external/namespace case check before omission. Canonical validates unsupported external objects and declaration round trips before omitting them; managed normalization is not tightened, closed profiles and lowering still refuse externals. The final independent review is APPROVE with no findings after the shape, diagnostic-preservation and case-scope revisions. Parent final proof: 196/196 focused external/MySQL/MariaDB tests and six independent case/malformed-namespace probes pass; the implementer's final full pure run passes 750 MySQL tests and 9/9 MariaDB external tests, with root TypeScript and scoped lint/format/boundary/diff checks green. No native tests ran. Seeded replay, `onExternalUse`, public `supportsExternals`, the driver checker and native two-database acceptance remain open, so the combined externals checkbox is still unchecked.

**Progress (2026-12-20): the internal live driver checker is done; preflight/apply integration and native acceptance remain open.** The non-exported checker reads `TABLES`, `COLUMNS` and ordered `STATISTICS` parts, compares identity, column type/nullability and exact ordered full-column unique keys, and refuses missing objects, views, non-InnoDB or partitioned tables, prefixes, functional/mixed parts, nonunique indexes and key permutations or leading subsets. Following the user's “Comparer si déclarée” decision, a complete declared charset/collation pair must exactly match the live pair with pair-aware diagnostics; an absent pair is unspecified and is neither compared nor inherited, while half pairs fail closed. Live index names, `STATISTICS.COLLATION` A/D and visibility remain ignored. The final independent review is APPROVE with no findings. Parent proof: 54/54 non-native driver tests, driver and root TypeScript checks, scoped/root format and lint, codegen boundaries, test groups and publishability checks pass. The additive native definitions subsequently pass **91/91** in the full `libs/mysql-driver/tests/native.test.ts` file, run serially with no other native MySQL/MariaDB validation. Connection-database rejection, identity-case/`lower_case_table_names`, active-profile handling, ADR 0038 attribution, preflight/per-run wiring and public `supportsExternals` remain open, so the driver checkbox is still unchecked.

**Progress (2026-12-20): seeded static replay and `onExternalUse` are done; public capability and apply remain open.** Per-call external table seeds are visible before statement 0, hidden under folded MySQL managed-namespace rules and restored after database drops; unqualified seeds stay invisible without diagnostics, and authored declarations replace exact-key seeds from their statement. Seed ingestion is total for plain JSON, validates each complete Option A table through the S3 writer/reparse/walk read-back proof before deduplication, and skips invalid entries atomically without partial results, references or callbacks. Final external order is visible seeds then authored declarations. The callback captures the canonical shape visible at each CREATE/ALTER foreign-key or view-`FROM` reference, including required referenced columns and the exact ordered key, with zero-based statement/document locations, source-order deduplication and success-only reporting; results and diagnostics are callback-independent. Closed MariaDB profiles ignore seeds and callbacks. The final independent review is APPROVE after folded-case, atomic-ingestion and semantic-read-back revisions. Parent proof: 114/114 focused pure MySQL/MariaDB tests, both package typechecks, scoped format/lint, codegen boundaries, test groups and diff checks pass. No native test ran. `supportsExternals` remains unset; CLI derivation, driver preflight/apply integration and native two-database acceptance remain open, so both combined externals checkboxes stay unchecked.

**Progress (2026-12-20): driver external preflight and repeat checks are implemented and pure-proven; native acceptance and public capability remain open.** The executor reads actual connection identity and `lower_case_table_names`, refuses connection-owned/duplicate/unsupported declarations before catalog reads, uses the active profile parser and a MySQL-only internal catalog capability, and keeps MariaDB closed. A broad `TABLES` candidate read avoids unproven SQL `LOWER()` identity semantics and applies the JavaScript fold as final authority; `COLUMNS`/`STATISTICS` select and filter exact resolved identities so case-variant rows cannot mix. Attribution uses connection-folded table identities, ASCII-folded column keys and ordered key columns. Progress direction/ID/checksum and next-migration selection precede preflight; fresh up runs retain ADR 0038 range reports, while non-fresh/down reports use truthful single-migration `no further statement was run` wording and preserve prior `appliedIds`, DDL, `currentId` and redaction. Repeat checks precede every history/progress write and migration statement, and no-op apply rechecks. External databases stay outside managed introspection/fingerprints and `DECLARE EXTERNAL` stays refused by the script allowlist. The final independent review is APPROVE, including main/`./testing` runtime-surface preservation and non-vacuous statement-recording whole-loop tests. Parent proof: 108/108 explicit pure MySQL/MariaDB/PostgreSQL driver tests, both driver typechecks, scoped format/lint, codegen boundaries, test groups, publishability and diff checks pass. The full updated `libs/mysql-driver/tests/native.test.ts` subsequently passes **91/91**, run serially with no other native MySQL/MariaDB validation; this covers the real checker and new identity call sites, not the still-missing native apply/resumption acceptance. CLI derivation and serial native identity/apply/resumption acceptance remain open, `supportsExternals` stays unset, and the driver checkbox remains unchecked.

**Progress (2026-12-20): CLI external-use derivation is done with a test-only capability wrapper; real generate and public enablement remain open.** `unionExternals` now merges table columns by the dialect-normalized `DatabaseColumn.key`, preserving first-seen order, while constraint merging retains exact ordered key columns and distinguishes `(a,b)` from `(b,a)`; PostgreSQL's `key === name` behavior is unchanged. Real MySQL static replay and `onExternalUse` drive the existing CLI up/down attribution through a test-local `{ ...dialect, supportsExternals: true }` wrapper, covering combined-document indexes, a middle checkpoint, compacted baselines, unreplayable-file fallback warnings, no-pending behavior, canonical locked shapes, folded columns and ordered keys. Production gating is unchanged and a test asserts MySQL's public flag is still undefined. The independent review is APPROVE, including lock/hash/digest coherence and mutation controls that fail with the old name-based union or sorted/set constraint handling. Parent proof: 149/149 explicit pure CLI/core/MySQL tests and root TypeScript, format, lint, boundary, test-group and publishability checks pass. No native test ran. Because MySQL lowering still refuses external objects, these tests hand-build a coherent lock rather than claiming real `generate` acceptance; the up/down lowering and lock-publication path, removal of the test wrapper, native two-database acceptance and public `supportsExternals` remain separate open gates.

**Progress (2026-12-24): external name-case coverage and broad-read count proofs are done; native measurement remains open.** Before `GET_LOCK`, the executor now case-checks external schema/table names from the desired model and every supplied migration's up and SQL-down reliance, not just desired names. This closes a reproduced public rollback bypass where an uppercase down-only reliance absent from desired previously ran with lock, catalog reads and writes; up-only and later-migration controls refuse too, while lowercase or absent reliance is not over-refused and setting-0/2 behavior is unchanged. Managed `declaredNames`/`reservedNames` inputs and runtime package surfaces remain unchanged. Statement-recording proofs pin successful broad `INFORMATION_SCHEMA.TABLES` reads at N+2 for an up run with N>0 pending migrations (preflight, N repeats and final no-op recheck), 1 for N=0, 2 for relied down and 0 for down without reliance; the read remains broad and uncached with no SQL `LOWER()` predicate or invented latency threshold. The final independent review is APPROVE. Parent proof: 116/116 explicit pure driver tests, both driver typechecks, scoped format/lint, boundaries, groups, publishability and diff checks pass. No native test ran for this delta; native catalog rows/latency and real apply/resumption measurement remain open, and `supportsExternals` stays unset.

**Progress (2026-12-24): MySQL external lowering and static FK type control are pure-proven; real CLI generate and native acceptance remain open.** Open-profile external tables now pass total shape/identity gates and strict Option A read-back before managed lowering; malformed JSON uses typed `EncodeError`, closed profiles and external functions remain refused with subset-aware diagnostics. Managed views may read external tables, external parents add no managed ordering edge, canonical snapshots omit externals while retaining managed FK references, and no `DECLARE EXTERNAL` or external CREATE/ALTER/DROP/RENAME SQL is emitted. The public procedure boundary refuses every target-bearing table/view/namespace/guard variant in the model where its endpoint operates, preventing opposite-model decoys and silent empty plans while preserving legitimate managed cross-model operations. Following the user's **Contrôle statique** decision, qualified external FK targets use the existing managed incompatible-type rules with managed-identical diagnostics, precedence and compatible controls. The final independent review is APPROVE after endpoint/model and identity-totality revisions, including a 102-combination JSON identity matrix with zero throws. Parent proof: 389/389 explicit pure MySQL/MariaDB tests and root TypeScript, format, lint, boundary, test-group and publishability checks pass. No native test ran. Real `generateMigration` files/locks, the dedicated native type-compatibility proof, wrapped verify/apply and final public enablement remain open.

**Acceptance:** a MySQL project with two managed databases and an external table referenced by a foreign key generates, applies, verifies and reports a changed external at apply, natively; a cycle between documents is refused as ADR 0062 Decision 4.
**Depends on:** MYF-01
**Design:** ADR 0065 Decision 10; ADRs 0024, 0038, 0062. Reuses PGA-02 and SLO-02.

### MYF-04 — Statement editing for rebase

- [x] Move `fillPoint` and `temporaryName` to core next to `statementCarrier`; PostgreSQL and SQLite import them (ADR 0065 Decision 2.3).
- [x] `libs/mysql/src/model/retarget.ts` for the `Undeclared<Kind>` failures MySQL reports, following PostgreSQL's.
- [x] `editStatements` and `carryStatements` through core's `statementEditor` and `statementCarrier`, with MySQL's trivia skipper and statement codec.
- [ ] `rebase` with a skip and a retarget on MySQL migrations, end to end.

**Progress (2026-12-19): shared constants done.** Core exports `fillPoint` and `temporaryName` beside `statementCarrier`; PostgreSQL and SQLite only changed their imports, with byte-identical values and output. Reviewer verdict: APPROVE with no findings. Parent-run pure proof: core 427/427; the named PostgreSQL carry/edit/migration/enum/package files 191/191; the named SQLite carry/edit/migration/lowering/rename files 80/80; D1 44/44 and libSQL 254/254; typechecks and scoped lint/format green. No package-wide PostgreSQL suite and no native suite was run. CLI-local `fillPoint` copies are outside ADR 0065 Decision 2.3's PostgreSQL/SQLite extraction.

**Progress (2026-12-20): MySQL retarget and editing hooks done, CLI rebase active.** MySQL now attaches additive `missing` identities, conservatively retargets supported direct targets and foreign-key parents, and registers `editStatements` and `carryStatements`; ambiguous `CHANGE`/`MODIFY` position or expression references are refused rather than guessed. The first review found a wrong-role column blocker, which a regression reproduced before the fix; the final independent review is APPROVE with no remaining findings. Parent proof: the four focused files pass 64/64; the MySQL suite passes 643 tests with 192 native tests explicitly skipped (`UNCUTSQL_MYSQL=off`); the 12 named non-native MariaDB root files pass 238/238. MySQL, CLI, MariaDB and mysql-driver typechecks and scoped lint/format are green. No native tests ran.

**Progress (2026-12-20): static DDL rebase proven, MYF-04 acceptance open.** `libs/cli/tests/rebase-mysql.test.ts` now proves real CLI skip and retarget on a renamed table, including the exact decision and SQL/stdout/down bytes, a negative retarget that writes nothing, lock and target preservation, `verify`, and a no-change `generate`; its independent review is APPROVE. The parent passes 134/134 tests across the five named rebase files that consume the shared fixture, with CLI typecheck and scoped lint/format green; existing PostgreSQL/SQLite config bytes are unchanged. **The final checkbox and milestone remain open:** the PostgreSQL skip/retarget scenarios in `libs/cli/tests/rebase.test.ts` use the `renamedColumn` fixture with an authored `INSERT`, which MySQL cannot parse before MYF-05, and authored data carry/regenerate belongs to MYF-09. The new DDL tests are not full PostgreSQL fixture parity or MYF-04 closure; closing MYF-04 at this static boundary would be a scope rescope requiring the user's decision.

**Acceptance:** the rebase tests that PostgreSQL runs for skip and retarget pass on MySQL fixtures; PostgreSQL and SQLite outputs unchanged.
**Depends on:** MYF-01
**Design:** ADR 0065 Decision 2.3; ADR 0037 Decision 3; ADR 0050 Decision 1.

### MYF-05 — Data statement subset and data flows

- [ ] Move data-flow helpers to core only where their behavior is preserved: `opaque` is identical, but `columnRefs`, `tables`, `same` and guard recognition differ in keying, normalization and implementation. Examine a core helper for structure steps from consecutive schemas under the same rule; every extraction keeps PostgreSQL's and SQLite's flows byte-identical (ADR 0065 Decision 2.5).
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
- [ ] CLI: the four `experimental` gates become explicit `supportsDataStatements` capability gates for MySQL and libSQL (Decision 5 and the MYF-R2 user decision); D1 stays refused until its driver and end-to-end behavior are proven and the capability is deliberately enabled. A libSQL native test confirms a finalized data migration applies.

**Acceptance:** a MySQL draft with an authored `UPDATE` finalizes and applies natively, and a rerun after a failure inside its group applies each row once; MariaDB still refuses data statements, in the CLI and in its driver.
**Depends on:** MYF-05
**Design:** ADR 0065 Decisions 4 and 5; ADR 0010 Decision 3; ADR 0046 Decision 2.

### MYF-07 — Type-change questions and guards

- [ ] `typeChange` for every pair of the modelled types: `classify`, `conversionKind: "implicit"`, `displayTypes`, `validateFallback` (ADR 0065 Decision 6.1–6.2), each pair and write path proven natively under the driver's session, as TCG-04 did. Under the MYF-R1 user decision, columns that refuse the `CHECK` guard get a conservative `generate` refusal naming the engine restriction and requiring an authored expand/fill/contract; no unguarded `MODIFY` is allowed for them.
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

- [ ] Define the core interface for `migratedOf`, `fillLine`, `fillSubjects` and `relaxedColumn`, with dialect adapters for their different core-model/AST inputs, key folding and name helpers (ADR 0065 Decision 2.4).
- [ ] Expand/fill/contract for MySQL: relaxed `ADD COLUMN … AFTER`, renames in expand, temporary names within 64 characters, contract step by step, fill as one group (Decision 8.1–8.4).
- [ ] Down tail with the `AUTO_INCREMENT` warning line (8.5).
- [ ] The type-change fallback through expand/fill/contract (Decision 6.5).
- [ ] Rebase, `regenerate` and stale drafts with authored data on MySQL; carry at the core fill point (8.6, ADR 0050).

**Acceptance:** the PostgreSQL data-migration scenarios of DMG-10 and DMG-19 pass on MySQL fixtures natively, up and down; a failed contract resumes forward.
**Depends on:** MYF-04, MYF-06, MYF-08
**Design:** ADR 0065 Decisions 2.4 and 8; ADRs 0047 and 0050.

### MYF-10 — Type limits

- [x] `maxLength` for `CHAR(n)` and `VARCHAR(n)`; none for the byte-limited text types; no non-finite numbers for `FLOAT` and `DOUBLE` (ADR 0065 Decision 9).
- [x] Check integer and `DECIMAL` limits through the contract, the Zod and Effect output, in `apps/demo/tests/codegen-mysql.test.ts`.

**Status (2026-12-19): done.** `CHAR` and `VARCHAR` now carry their code-point `maxLength`; zero lengths use the exact empty-text value domain, byte-limited text keeps no limit, and `FLOAT`/`DOUBLE` keep `nonFinite` absent. The demo generates Zod as well as Effect and checks the contract, integer and `DECIMAL` limits, code-point and zero-length boundaries, and refusal of `NaN` and both infinities. Native probes 4 and 4b pass for non-finite refusal and zero-length storage. `@uncutsql/mysql` passed 577 tests with 192 native tests explicitly skipped (`UNCUTSQL_MYSQL=off`); `apps/demo/tests/codegen-mysql.test.ts` passed all 3 tests, and typecheck, lint and format are green.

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
- [ ] Changesets for `@uncutsql/core`, `@uncutsql/cli`, `@uncutsql/mysql`, `@uncutsql/mysql-driver`, and the packages whose code moved. The managed-schema resolver change requires a breaking/minor, coordinated extension and bundled-CLI release — not a patch — and an extension-host GUI run before publication (`libs/cli/DEVELOPMENT.md`).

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
