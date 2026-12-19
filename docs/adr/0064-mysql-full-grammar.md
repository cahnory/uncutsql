# ADR 0064 — Full MySQL grammar, on the PostgreSQL path

**Accepted (2026-12-18)** ([MySQL syntax coverage roadmap](../roadmaps/mysql-syntax-coverage.md), MSC-01). The goal for MySQL becomes the one [ADR 0053](0053-full-grammar-and-statement-outcomes.md) set for SQLite and PostgreSQL: parse and model everything the engine accepts. This ADR decides how MySQL gets there. It takes the decisions already made for PostgreSQL and SQLite instead of reopening them, measures coverage the way [ADR 0055](0055-model-coverage.md) does, and orders the work in nine roadmaps that follow the PostgreSQL ones. It amends ADR 0053's scope ("experimental dialects are out of scope") for MySQL only. MSC-01 accepts it. Paths are relative to the repository root.

## Context

- **MySQL is a proof of concept.** ADRs [0009](0009-mysql-schema-subset.md), [0010](0010-mysql-migrations-and-driver.md), [0011](0011-mysql-semantic-resolution.md) and [0021](0021-mysql-index-types-and-view-characteristics.md) define a schema subset: tables, indexes, views, databases, a few `ALTER TABLE` actions. The dialect record sets `experimental: true` (`libs/mysql/src/dialect.ts`), so the CLI loads it only when a project opts in ([ADR 0040](0040-experimental-plugin-opt-in.md)). The README lists it under "Experimental dialects".
- **The engine is pinned.** MySQL 8.4 LTS, build 8.4.13.1, downloaded and checked by SHA-256 for native tests (ADR 0009 Decisions 1 and 7, `libs/mysql/tests/native/`). The pin covers a whole LTS line whose patches only fix bugs.
- **The first measure is committed (MSC-07, 2026-12-19).** The [MySQL report](../syntax-coverage/mysql.md) covers 84 sections, 978 forms, 2 458 positive probes and 325 rejection probes. MSC-06 proved every non-skipped check on the pinned server; 29 items covering 60 positive probes remain explicitly skipped. The report reads **18.6% parsed** (166 forms covered, 31 partial and 781 missing; 401 probes parse) and **18.1% modelled** (392 probes modelled, 3 blocked by setup and 6 defects); 289 rejection probes are refused. `libs/mysql/src` holds about 17 500 lines of TypeScript and `libs/postgresql/src` about 98 500, but the roadmaps start from this form-weighted measure, not from a coverage inferred from source size.
- **The dialect lacks what the PostgreSQL roadmaps build on.** PostgreSQL's dialect record has `toDataFlow`, `fitGuard`, `typeChange`, `carryStatements`, `editStatements`, `schemaDependencies`, `emptyDatabaseSchema`, externals and managed schemas (`libs/postgresql/src/dialect.ts`). MySQL's has none of them. ADR 0055 counts a data statement as modelled only when it lowers to data flows. The PostgreSQL roadmaps extend `diff`, `generate`, `extract`, the data-flow model and the guards form by form.
- **Most questions are already answered.** The PostgreSQL chain (ADRs 0054, 0056, 0057, the schema objects ADR, and the drafts for catalog objects, roles and privileges, and operational statements) and the SQLite grammar roadmap settled hundreds of questions: what "modelled" means for each kind of statement, how undecidable cases stay sound, which statements are refused for correctness, how the driver runs what cannot run in a transaction. Most of these questions come up again for MySQL with the same answer. The decision log (`.local/auto-run.md`) records the ones settled during the runs and the user's reviews.
- **MySQL differs where it matters.** DDL commits implicitly, so there is no transactional DDL (ADR 0010 Decision 3). `sql_mode` changes both what parses (`ANSI_QUOTES`, `PIPES_AS_CONCAT`) and what is stored (strict mode, `IGNORE`). Accounts are `user@host`. Routines are written with compound statements, and files that contain them usually use the client's `DELIMITER` command. MySQL has no `MERGE`, no `RETURNING`, no data-modifying `WITH`, no inheritance, no user-defined types and no sequences.
- **MariaDB composes MySQL.** `@uncutsql/mariadb` builds on the MySQL dialect through typed hooks ([ADR 0012](0012-mariadb-target.md) Decision 4). A form added to MySQL's grammar reaches MariaDB unless a hook refuses it.

## Decision 1 — Target

1. **100% of MySQL 8.4.** The MySQL dialect parses every form MySQL 8.4 accepts and runs, as the MySQL syntax coverage catalog lists them, and models every one. "Accepts and runs" is ADR 0053 Decision 1.1: a form the grammar reads but the pinned server refuses to run is not a target (for example, forms that need an engine the build does not include).
2. **ADR 0053 applies to MySQL.** Its Decisions 1 to 6 (typed canonical AST, no generic fallback, statement classes, `NotModelledYet`, session and transaction statements, operational statements, opaque statements) hold for MySQL as written. Its scope sentence is amended: MySQL joins SQLite and PostgreSQL. MariaDB, DuckDB, Cloudflare D1 and libSQL stay experimental.
3. **Closing.** Each MySQL roadmap closes when its report sections read 100% parsed and 100% modelled, refused by design included (ADR 0055 Decision 3.4).
4. **One line.** The target is the pinned 8.4 LTS line. ADR 0007 Decision 3 and ADR 0009 Decision 1 hold: no version contract, no 9.x innovation forms. A later LTS line is a separate decision.

## Decision 2 — Carried decisions

1. **Same question, same answer.** A question settled for PostgreSQL or SQLite is settled the same way for MySQL. The sources are ADRs 0036 to 0063, the PostgreSQL schema objects ADR, the PostgreSQL catalog objects, roles and privileges, and operational drafts, the SQLite grammar roadmap and the decision log.
2. **Cite, don't restate.** A MySQL ADR cites the decision it carries ("as ADR 0056 Decision 5.6") instead of rewording it. Each MySQL ADR has a "Carried from PostgreSQL and SQLite" table: every decision of its counterpart, marked **same**, **adapted** (with the engine fact that forces the change) or **not applicable** (with the reason).
3. **Departures name their cause.** A MySQL ADR decides anew only where MySQL behaves differently. Each departure names the decision it leaves and the engine fact behind it.
4. **New questions are flagged.** A question neither PostgreSQL nor SQLite raised is decided in the MySQL ADR and listed under "Open questions", with the options and the answer, for the user's review. The run does not stop for it.
5. **Later PostgreSQL decisions flow in.** The PostgreSQL drafts are not accepted yet. When a PostgreSQL ADR changes a decision a MySQL ADR carries, the MySQL ADR follows it at its next milestone, unless the change came from a PostgreSQL-only fact.

## Decision 3 — Shared before copied

1. When a MySQL milestone needs logic that PostgreSQL implemented inside `libs/postgresql` and that is not PostgreSQL-specific, the milestone first moves it to `@uncutsql/core` or `@uncutsql/codec`, and both dialects use it. The codec expression engine set the precedent (PR #33). Candidates are data-flow lowering helpers, query result typing, fit-guard plumbing, statement editing for rebase, schema dependency collection, the probe replay helpers, the extract layout.
2. No copy of a PostgreSQL helper into `libs/mysql`. Small helpers live once per package as today.
3. The move is part of the MySQL milestone that needs it. It is not a separate refactor roadmap, and it keeps PostgreSQL's behaviour and output byte-identical.

## Decision 4 — Statement classes for MySQL

ADR 0053 Decision 2's classes apply. MySQL's members, until each area ADR refines its own:

| Class                   | MySQL members                                                                                                                                                                                                                                                                                                                     |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Structural              | `CREATE`, `ALTER`, `DROP`, `RENAME` of databases, tables, columns, constraints, indexes, views, triggers, stored procedures and functions, events                                                                                                                                                                                 |
| Data                    | `SELECT`, `TABLE`, `VALUES`, `WITH`, `INSERT`, `REPLACE`, `UPDATE`, `DELETE`, `TRUNCATE`, `CREATE TABLE … SELECT` (its data part), `DO`, `LOCK TABLES` and `UNLOCK TABLES` (as PostgreSQL `LOCK`), `LOAD DATA`, `LOAD XML`, `INTO OUTFILE`, `INTO DUMPFILE` and `HANDLER` (as PostgreSQL `COPY` and cursors, ADR 0072)            |
| Session and transaction | `START TRANSACTION`, `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `RELEASE SAVEPOINT`, `ROLLBACK TO`, `SET TRANSACTION`, `XA`, `SET` of session variables, `SET NAMES`, `SET CHARACTER SET`, `USE`, `SHOW`, top-level `GET DIAGNOSTICS`, `SIGNAL` and `RESIGNAL` (ADR 0069)                                                        |
| Operational             | `ANALYZE`, `CHECK`, `CHECKSUM`, `OPTIMIZE`, `REPAIR TABLE`, `EXPLAIN`, `DESCRIBE`, `HELP`, `PREPARE` with literal text, `DEALLOCATE`, `CACHE INDEX`, `LOAD INDEX INTO CACHE`, `FLUSH`, `KILL`, `RESET`, `PURGE BINARY LOGS`, `BINLOG`, `SHUTDOWN`, `RESTART`, `IMPORT TABLE`, `LOCK INSTANCE FOR BACKUP`                          |
| Environment             | users, roles, `GRANT`, `REVOKE`, `SET DEFAULT ROLE`, `SET ROLE`, `SET PASSWORD`, tablespaces, logfile groups, servers, resource groups, plugins, components, spatial reference systems, loadable functions, `SET GLOBAL`, `SET PERSIST`, `RESET PERSIST`, replication and group replication statements, `CLONE`, `ALTER INSTANCE` |
| Opaque                  | `CALL`, `EXECUTE`, `PREPARE … FROM @variable`                                                                                                                                                                                                                                                                                     |

1. **`USE` is modelled.** It changes how later unqualified names resolve, as PostgreSQL's `search_path` does (ADR 0053 Decision 4.3). The operational ADR (ADR 0072) owns it; until then it is `NotModelledYet`.
2. **`sql_mode` is a setting that changes how later statements are read** (ADR 0053 Decision 4.3). The dialect reads every statement under the mode the driver sets. A `SET sql_mode` that turns on a mode changing how SQL is read (`ANSI_QUOTES`, `PIPES_AS_CONCAT`) is refused by design, as the PostgreSQL operational draft refuses `standard_conforming_strings = off`. The types and expressions ADR (ADR 0068) decides the reading rule. The operational ADR (ADR 0072) models every other `sql_mode` change, such as strict mode, which the fit guards read.
3. **Implicit commits are modelled.** A statement that commits implicitly in MySQL ends the open transaction in replay too, so a later `COMMIT` or `ROLLBACK` has no transaction to end and is `UnmatchedTransaction`, naming the statement that committed (ADR 0053 Decision 4.2 applied to the engine's behaviour; ADR 0072 decides the details). ADR 0010 Decision 3 keeps deciding how the driver runs such statements. The operational ADR lists the statements and their codes.
4. **Classes are provisional where marked.** The server objects (ADR 0070) and accounts (ADR 0071) ADRs decide whether their statements stay environment or become structural, as the PostgreSQL catalog objects and roles drafts did for theirs.

## Decision 5 — Measure

1. A MySQL catalog in `apps/syntax-coverage`, with forms and probes like the SQLite and PostgreSQL catalogs. Every probe is proven on the pinned 8.4.13.1 server first (`pnpm coverage:syntax --native`), with the downloader the MySQL tests already use.
2. The report `docs/syntax-coverage/mysql.md` has the Parsed and the Modelled columns from its first version (ADR 0055 applied as is), and `pnpm coverage:syntax --check` covers it.
3. Every MySQL report section has one owning roadmap. The MySQL syntax coverage roadmap fixes the section list and the owners.

## Decision 6 — Foundations first

Before the first grammar roadmap, MySQL gains the dialect capabilities that replay, modelling and the per-form work of the later roadmaps rely on: data-flow lowering, fit and type-change guards, type limits, statement editing for rebase, schema dependencies, `extract`, the language service, code generation and the rest ADR 0065 lists. Each MySQL grammar roadmap then has the same acceptance as its PostgreSQL counterpart: a form is done when replay, `diff`, `generate`, `extract`, the data-flow model and the guards all handle it.

## Decision 7 — Order of the work

| #   | Roadmap                                                                   | ADR                                               | Prefix | Follows                                         |
| --- | ------------------------------------------------------------------------- | ------------------------------------------------- | ------ | ----------------------------------------------- |
| 0   | [MySQL syntax coverage](../roadmaps/mysql-syntax-coverage.md)             | this ADR                                          | MSC    | the coverage harness (#55), ADR 0055            |
| 1   | [MySQL foundations](../roadmaps/mysql-foundations.md)                     | [0065](0065-mysql-foundations.md)                 | MYF    | the PostgreSQL adoption and data migration work |
| 2   | [MySQL queries](../roadmaps/mysql-queries.md)                             | [0066](0066-mysql-queries-and-data-statements.md) | MYQ    | ADR 0054                                        |
| 3   | [MySQL tables](../roadmaps/mysql-tables.md)                               | [0067](0067-mysql-tables.md)                      | MYT    | ADR 0056                                        |
| 4   | [MySQL types and expressions](../roadmaps/mysql-types-expressions.md)     | [0068](0068-mysql-types-and-expressions.md)       | MYE    | ADR 0057                                        |
| 5   | [MySQL schema objects](../roadmaps/mysql-schema-objects.md)               | [0069](0069-mysql-schema-objects.md)              | MYO    | PostgreSQL schema objects                       |
| 6   | [MySQL server objects](../roadmaps/mysql-server-objects.md)               | [0070](0070-mysql-server-objects.md)              | MYC    | PostgreSQL catalog objects                      |
| 7   | [MySQL accounts and privileges](../roadmaps/mysql-accounts-privileges.md) | [0071](0071-mysql-accounts-and-privileges.md)     | MYP    | PostgreSQL roles and privileges                 |
| 8   | [MySQL operational](../roadmaps/mysql-operational.md)                     | [0072](0072-mysql-operational-statements.md)      | MYS    | PostgreSQL operational                          |

1. The order is PostgreSQL's, so each MySQL roadmap starts after its PostgreSQL counterpart has settled its questions.
2. Each roadmap runs on a branch stacked on the previous one, as the PostgreSQL chain does. A form whose setup needs a later roadmap's objects stays "blocked by setup" and belongs to that roadmap (ADR 0056 Decision 11.3). Each roadmap takes what earlier ones left to it by name.
3. A MySQL roadmap may start before the PostgreSQL roadmap it follows has finished, but not before that roadmap's ADR is accepted. Its open questions are then the PostgreSQL ones plus the MySQL-only ones.
4. Each area ADR is Proposed until its roadmap's first milestone. That milestone checks its claims against the code as it is then, counts its forms and probes from the MySQL report, and accepts it.

## Decision 8 — Experimental status

1. MySQL stays experimental, with `experimental: true` and the README banner, until the operational roadmap closes the report at 100% parsed and 100% modelled. Its last milestone removes the flag (the driver's too) and moves MySQL next to SQLite and PostgreSQL in the README. A project that kept `experimentalDialect: "mysql"` gets the message ADR 0040 decides for a plugin that is no longer experimental.
2. Until then, user-facing documents describe the MySQL forms not covered yet as "not yet".

## Decision 9 — MariaDB

1. **MariaDB is not a target.** It stays experimental and keeps composing MySQL through ADR 0012's hooks.
2. **Its tests keep passing.** A MySQL milestone that adds a form keeps `@uncutsql/mariadb`'s tests and native tests green. Where MariaDB does not accept the form or means something else by it, MariaDB's hook refuses it with "is not supported yet". No milestone adds MariaDB-specific forms.
3. **No dual work.** The MySQL roadmaps do not measure MariaDB coverage and do not add a MariaDB catalog.

## Decision 10 — Parser speed

Each MySQL roadmap records `pnpm bench:dialects` at its first and last milestone, and its first milestone sets the budget it must stay within (ADR 0053 Decision 7.3). `pnpm bench:dialects` measures MySQL from MSC-01, so every MySQL roadmap has a baseline.

## Carried from PostgreSQL and SQLite

| Decision                                                                      | MySQL          | Notes                                                                                                                                      |
| ----------------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| ADR 0053 D1, full coverage: typed, canonical, measured, rejection probes      | same           | Decision 1.                                                                                                                                |
| ADR 0053 D2, statement classes                                                | adapted        | Same classes; MySQL members in Decision 4. MySQL `DO` evaluates expressions and is data, not PostgreSQL's opaque `DO`.                     |
| ADR 0053 D3, `NotModelledYet`, parsing before modelling                       | same           |                                                                                                                                            |
| ADR 0053 D4, session and transaction statements, rollback modelled            | adapted        | Implicit commits end the transaction in replay (Decision 4.3); `USE` and `sql_mode` are settings that change reading (Decisions 4.1, 4.2). |
| ADR 0053 D5, operational statements                                           | same           |                                                                                                                                            |
| ADR 0053 D6, opaque statements                                                | same           | `CALL`, `EXECUTE`, dynamic `PREPARE`.                                                                                                      |
| ADR 0053 D7, order and speed budget                                           | same           | PostgreSQL's order (Decision 7), budget per roadmap (Decision 10).                                                                         |
| ADR 0055, model coverage: definition, computation, report, closing rule       | same           | From the first MySQL report (Decision 5).                                                                                                  |
| Syntax coverage harness: probes proven on the engine, `--native`, digest      | same           | The pinned server comes from ADR 0009 Decision 7.                                                                                          |
| SQLite grammar roadmap: one roadmap tests the method before the large dialect | not applicable | The method is proven; MySQL follows the PostgreSQL split.                                                                                  |
| PostgreSQL chain: ADR Proposed, accepted by the roadmap's first milestone     | same           | Decision 7.4.                                                                                                                              |
| PostgreSQL chain: stacked branches, leftovers handed to a named later roadmap | same           | Decision 7.2.                                                                                                                              |
| `DECLARE EXTERNAL …` is tooling syntax outside the count                      | same           | The schema objects ADR decides whether `DELIMITER` joins it.                                                                               |
| Semantic refusals stricter than the engine are fine when the form parses      | same           | For example data-fit guards against silent coercion.                                                                                       |

## Code this relies on

Checked against `origin/main` at `5844b947` on 2026-12-18.

- **MySQL dialect record:** `libs/mysql/src/dialect.ts` has `combineSchemas`, `encodeMigration`, `experimental: true`, `format`, `lowerMigration`, `name: "mysql"`, `normalizeSchema`, `parse`, `resolveSemanticSchema`, `supportsDropGuards`, `toDatabaseSchema`, and nothing else.
- **PostgreSQL dialect record:** `libs/postgresql/src/dialect.ts` adds `carryStatements`, `editStatements`, `emptyDatabaseSchema`, `fitGuard`, `schemaDependencies`, `supportsExternals`, `supportsManagedSchemas`, `toDataFlow` and `typeChange`. The interface is `Dialect` in `libs/core/src/dialect.ts`.
- **Pinned server:** `libs/mysql/tests/native/` downloads the 8.4.13.1 archive and checks it by SHA-256 (ADR 0009 Decision 7).
- **Measure:** `apps/syntax-coverage` has `catalogs/sqlite` and `catalogs/postgresql`, the native checks `src/sqlite-native.ts` and `src/postgresql-native.ts`, and `replayProbe` in `libs/core/src/replay-probe.ts`.
- **MariaDB composition:** `libs/mariadb/src/dialect.ts` imports `dialect` from `@uncutsql/mysql` and reuses its `combineSchemas`.
- **Experimental opt-in:** `experimental` on the dialect record, read by the CLI's loader (ADR 0040).

## Consequences

- MySQL gets the PostgreSQL design for the price of its differences. Most of each MySQL ADR is a table of carried decisions, and most of each roadmap is wiring the MySQL grammar to shared code.
- The PostgreSQL drafts become load-bearing for MySQL before they are accepted. A change to one may reach a MySQL ADR (Decision 2.5).
- Moving shared logic into core and codec touches PostgreSQL code during MySQL milestones. Decision 3.3 keeps those changes behaviour-neutral, and PostgreSQL's tests guard them.
- MariaDB grows with MySQL where its hooks allow it, without promising anything.
- The README keeps MySQL among the experimental dialects for the whole program.

## Rejected alternatives

- **Restating every carried decision in the MySQL ADRs.** Two texts of one decision drift; a citation follows the source.
- **One MySQL ADR for the whole program.** The PostgreSQL ADRs are large because each area has many decisions. A single MySQL ADR would mix nine scopes and could not be accepted one roadmap at a time.
- **Grammar first, foundations later.** The grammar roadmaps would close at 100% modelled without data flows, guards or `extract` for the forms they add, and would have to be reopened.
- **Copying PostgreSQL helpers into the MySQL dialect.** Faster per milestone, then two copies to fix for every bug.
- **Targeting MySQL and MariaDB together.** MariaDB diverges in grammar and behaviour (ADR 0012 Decision 3). One target at a time keeps the measure honest.
- **Dropping the experimental flag as soon as MySQL is useful.** ADR 0040's flag tells users the dialect is incomplete; it goes when the measure says so.

## Open questions

1. **MariaDB under a growing MySQL grammar.** Options: (a) MariaDB inherits every new form unless a hook refuses it; (b) MariaDB pins MySQL's current grammar and stops inheriting; (c) MariaDB joins the program. Answer: (a), with Decision 9.2's rule, because the hooks exist for this and MariaDB stays experimental. Open to the user's review.
2. **When the experimental flag goes.** Options: (a) when the whole report is at 100%; (b) after the foundations and queries roadmaps, when data migrations work; (c) per feature. Answer: (a) (Decision 8). Open to the user's review.
3. **The target line.** Options: (a) 8.4 LTS only; (b) 8.4 and the latest 9.x innovation release. Answer: (a), as ADR 0009 Decision 1 argued: innovation releases make a poor pin. Open to the user's review.
