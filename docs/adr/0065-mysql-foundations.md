# ADR 0065 — MySQL foundations

**Proposed (2026-12-18)** ([MySQL foundations roadmap](../roadmaps/mysql-foundations.md)). Before the first MySQL grammar roadmap, MySQL gains every capability that PostgreSQL's grammar roadmaps extend form by form: data flows, data statements in migrations, type-change and fit guards, statement editing for rebase, schema dependencies, externals and managed databases, the language service, type limits, `extract`, `adopt` and `compact`. This ADR lists the gaps, carries the PostgreSQL and SQLite decisions that close them, and decides where MySQL's engine forces a different answer. It applies [ADR 0064](0064-mysql-full-grammar.md) Decision 6. It amends [ADR 0010](0010-mysql-migrations-and-driver.md) Decision 3 (data statements run in transaction groups), Decision 6 (the record's members) and Decision 7 (the operations table), [ADR 0046](0046-data-statements-in-migrations.md) Decision 2.3 for MySQL (the refusal gate becomes a capability), and [ADR 0024](0024-postgresql-managed-scope-and-external-objects.md) Decision 1's "Other dialects" paragraph for MySQL. MYF-01 accepts it. Paths are relative to the repository root.

## Context

- **The record is a proof of concept.** `libs/mysql/src/dialect.ts` has `combineSchemas`, `encodeMigration`, `experimental`, `format`, `lowerMigration`, `normalizeSchema`, `parse`, `resolveSemanticSchema`, `supportsDropGuards` and `toDatabaseSchema`. The `Dialect` interface (`libs/core/src/dialect.ts`) also offers `toDataFlow`, `fitGuard`, `typeChange`, `editStatements`, `carryStatements`, `schemaDependencies`, `emptyDatabaseSchema`, `supportsExternals` and `supportsManagedSchemas`. PostgreSQL implements all of them; SQLite all but the last four (`emptyDatabaseSchema`, `schemaDependencies`, externals, managed schemas).
- **The CLI degrades without them, silently or by refusal.** Without `toDataFlow`, every data statement is `Opaque` with `opaque` rows (`Dialect.toDataFlow` doc) and ADR 0055 counts no data probe as modelled. Without `typeChange`, `generate` asks no type-change question and the MySQL lowering writes `MODIFY` with no guard (`libs/mysql/src/migration/alter.ts`): the engine converts silently where strict mode lets it, which breaks "protect data from the DBMS". Without `fitGuard`, every MayNotFit assignment is refused (ADR 0049 E5). Without `editStatements`, `rebase` cannot skip or retarget (`libs/cli/src/rebase.ts:267`). Without `schemaDependencies`, a schema directory loads in path order (`libs/core/src/schema-order.ts:105`). `managedSchemas` is refused by name (`libs/cli/src/plugins.ts:143`).
- **Data migrations are gated on maturity, not capability.** `generate` (`libs/cli/src/generate.ts:279`, `:300`), `finalize` (`libs/cli/src/finalize.ts:505`) and the draft check (`libs/cli/src/draft.ts:142`) refuse data statements when `dialect.experimental` is true (ADR 0046 Decision 2.3). MySQL stays experimental until MYS closes (ADR 0064 Decision 8), so this gate would block data migrations for the whole program.
- **The driver refuses data.** `libs/mysql-driver/src/script.ts` (`allowed`, lines 279–302) admits only database, table and view DDL and the guard forms. ADR 0046 Decision 2.3 gives the reason: the driver resumes per statement (ADR 0010 Decision 3), which breaks non-idempotent DML.
- **The driver has no `extract`, `adopt` or `compact`** (ADR 0010 Decision 7's table; `libs/mysql-driver/src/index.ts` exports `apply`, `checkpoint`, `rollback`). The reasons were: deparsed text outside the subset, no transaction to roll a replay back, no data dump.
- **There is no language service.** `@uncutsql/mysql` exports no `languageService` (`libs/mysql/package.json` has no `./language-service` entry). The VS Code extension warns "provides no UncutSQL language service" (`apps/vscode/src/extension.ts:88`), so a MySQL project gets no diagnostics, completion, rename, hovers or mapper types (ADRs 0006, 0018, 0025, 0036 Decision 6, 0043).
- **Codegen partly works.** The resolver sets `dialect: "mysql"` and foreign-key names (ADR 0059; `libs/mysql/src/semantic/schema.ts`, `keys.ts`), and the demo generates Kysely and Effect code for MySQL (`apps/demo/tests/codegen-mysql.test.ts`). Text domains carry no `maxLength` (`varchar: fixed(text)` in `libs/mysql/src/semantic/column-type.ts`), so ADR 0052's limits are missing. The query graph compiles for `"postgresql" | "sqlite"` only (`libs/query/src/schema.ts:77`, `libs/generator-query/src/graph.ts:83`).
- **What already holds.** Static replay and the statement outcomes (SCR-06, ADR 0036), drafts for structural edits (ADR 0045), pair checksums (ADR 0041), the lock wait (ADR 0039, `libs/mysql-driver/src/history.ts:500`), drop guards (ADR 0010 Decision 4), per-statement progress and resumption (ADR 0010 Decision 3), the experimental opt-in (ADR 0040), database facts (ADR 0059).
- **Engine facts that change answers.** MySQL 8.4:
  1. DDL commits implicitly, even when it fails; each DDL statement is atomic (ADR 0010 facts 1 and 2). `TRUNCATE TABLE` commits implicitly too (`implicit-commit.html`). `CREATE TEMPORARY TABLE` and `DROP TEMPORARY TABLE` do not (ADR 0010 fact 1; `drop-table.html`).
  2. InnoDB DML is transactional. The driver's introspection refuses every other engine (ADR 0010 Decision 7).
  3. The migration session runs under ADR 0009 Decision 1's strict `sql_mode`, set and read back by the driver (`libs/mysql-driver/src/connection.ts:188`–`:291`). Out-of-range numbers, too-long strings, invalid `ENUM` values and invalid dates fail loudly there. Rounding does not: `DECIMAL` scale, fractional seconds and float-to-integer conversions round with at most a note (to confirm natively at MYF-01, per type pair). `IGNORE` turns errors into clipping. The session `time_zone` is not set: a `TIMESTAMP` written from text is read in the session's zone.
  4. Single-table `UPDATE` evaluates `SET` assignments left to right: a later assignment reads the value an earlier one wrote. A multi-table `UPDATE` evaluates them in no guaranteed order (`update.html`). PostgreSQL and SQLite read the row before the statement.
  5. `ALTER TABLE … MODIFY` has no `USING` clause.
  6. `ENUM` and `SET` are column types, not named types. There are no sequences: `AUTO_INCREMENT` is a column property whose counter the model does not hold (ADR 0010 Decision 7), and `ALTER TABLE … AUTO_INCREMENT = n` takes a literal only.
  7. Identifiers are at most 64 characters.
  8. `SHOW CREATE TABLE` and `INFORMATION_SCHEMA` write expressions with charset introducers (`_utf8mb4'…'`) and backticks (ADR 0010 Decision 7).
- **MariaDB composes MySQL.** `@uncutsql/mariadb` reuses the MySQL dialect through hooks and `@uncutsql/mariadb-driver` is `mysqlExecutor(mariadbProfile)` (`libs/mariadb-driver/src/index.ts`). ADR 0064 Decision 9 keeps it working without new promises.

## Decision 1 — Capability gap and split

1. **MYF holds every capability a later MySQL roadmap extends per form.** The table below is the gap analysis. "Prerequisite" means a MySQL grammar roadmap's acceptance relies on it, as its PostgreSQL counterpart's did (ADR 0064 Decision 6). Every row is in MYF; nothing is deferred except the query graph target (Decision 13).

| Capability (ADR)                                                                                     | PostgreSQL           | SQLite       | MySQL today             | MySQL needs                                               | MYF milestone | Prerequisite                   |
| ---------------------------------------------------------------------------------------------------- | -------------------- | ------------ | ----------------------- | --------------------------------------------------------- | ------------- | ------------------------------ |
| Language service: analyze, lifetimes, completion, rename, subjects (0006, 0018, 0025, 0036 D6, 0043) | yes                  | yes          | none                    | `languageService` export                                  | MYF-02        | yes                            |
| Schema load order (0062)                                                                             | `schemaDependencies` | path order   | path order              | `schemaDependencies`                                      | MYF-03        | yes                            |
| Externals, managed scope, apply-time check (0024, 0038)                                              | yes                  | no           | no                      | managed databases, `DECLARE EXTERNAL TABLE`, driver check | MYF-03        | yes                            |
| Rebase: `editStatements`, `carryStatements` (0037, 0050)                                             | yes                  | yes          | no                      | both                                                      | MYF-04        | yes                            |
| Data statements and read/write sets (0046 D1)                                                        | yes                  | yes          | not parsed              | the ADR 0046 subset (Decision 3)                          | MYF-05        | yes                            |
| Data flows (0048, 0054 D2)                                                                           | `toDataFlow`         | `toDataFlow` | none                    | `toDataFlow`, left-to-right reads in core                 | MYF-05        | yes                            |
| Driver: data statements, resumption (0010 D3, 0046 D2)                                               | in the transaction   | authorizer   | refused                 | transaction groups (Decision 4)                           | MYF-06        | yes                            |
| Capability gate for data migrations (0046 D2.3, 0040)                                                | —                    | —            | refused as experimental | gate on `toDataFlow` (Decision 5)                         | MYF-06        | yes                            |
| Type-change questions and guards (0042)                                                              | `typeChange`         | `typeChange` | silent `MODIFY`         | `typeChange`, `CHECK` guards (Decision 6)                 | MYF-07        | yes                            |
| Fit guards, cost preview (0049)                                                                      | `fitGuard`, costs    | `fitGuard`   | refuse-all              | `fitGuard`, online-DDL costs (Decision 7)                 | MYF-08        | yes                            |
| "Migrate" answer, expand/fill/contract (0047)                                                        | yes                  | yes          | refused                 | MySQL layout (Decision 8)                                 | MYF-09        | yes                            |
| Type limits (0052)                                                                                   | yes                  | yes          | integers, decimals      | text lengths, non-finite (Decision 9)                     | MYF-10        | yes (types roadmap extends it) |
| `extract` (0031, 0062 D5)                                                                            | yes                  | yes          | not exported            | yes (Decision 10)                                         | MYF-11        | yes                            |
| `adopt` (0032), `compact` (0033), data in both (0046 D7)                                             | yes                  | yes          | not exported            | yes (Decision 11)                                         | MYF-12        | yes                            |
| `emptyDatabaseSchema`                                                                                | `public`             | none         | none                    | none (ADR 0010 D6 holds)                                  | —             | —                              |
| Drop guards, lock wait, progress, pair checksums, drafts, opt-in (0010 D4, 0039, 0041, 0045, 0040)   | yes                  | yes          | yes                     | nothing                                                   | —             | —                              |
| Codegen facts, Kysely, Zod, Effect (0051, 0059)                                                      | yes                  | yes          | yes                     | limits only (MYF-10)                                      | MYF-10        | no                             |
| Query graph target (0060, 0063)                                                                      | yes                  | yes          | no                      | its own ADR (Decision 13)                                 | Later         | no                             |

2. **One record, filled in place.** Each milestone adds its member to `libs/mysql/src/dialect.ts` when it is complete. The record keeps `experimental: true` (ADR 0064 Decision 8).
3. **MariaDB gains nothing by default.** `@uncutsql/mariadb`'s record lists its members explicitly and adds none of these. Its driver profile keeps refusing data statements (Decision 4.6). Its tests stay green (ADR 0064 Decision 9.2).

## Decision 2 — Shared before copied

Each milestone first moves what PostgreSQL or SQLite implemented and is not specific to them, keeping their output byte-identical (ADR 0064 Decision 3). The candidates found in the code, each moved by the milestone that first needs it:

1. **Script lifetimes** (MYF-02). `Lifetime`, `Space` and `space` in `libs/postgresql/src/script-lifetimes.ts` are generic over keys; SQLite's `libs/sqlite/src/script-lifetimes.ts` has an earlier variant without `born`. Both move to `@uncutsql/core` with the key fold as a parameter (PostgreSQL: none; SQLite: `uppercaseAscii`).
2. **Script diagnostics frame** (MYF-02). The pattern of `libs/postgresql/src/script-diagnostics.ts` and `libs/sqlite/src/script-diagnostics.ts`: replay the document, keep the precondition codes (a dialect regex) and ADR 0053's outcome codes, attach them to their statements. The frame moves to core; each dialect gives its precondition codes and its `declaredNames`.
3. **Fill point and temporary names** (MYF-04). `fillPoint` and `temporaryName` are defined twice, identically (`libs/postgresql/src/migration/phases.ts:19`, `:21`; `libs/sqlite/src/phases.ts:17`, `:50`). They move to core next to `statementCarrier` (`libs/core/src/statement-edits.ts`).
4. **Migrated subjects and fill lines** (MYF-09). SQLite's `migratedOf` and `fillLine` (`libs/sqlite/src/phases.ts`) read only `DatabaseMigration`; PostgreSQL's `fillSubjects` and `relaxedColumn` read only core types apart from name helpers. The core part moves; name spelling stays per dialect.
5. **Data-flow helpers** (MYF-05). The `opaque`, `columnRefs`, `tables` and `same` helpers repeated in `libs/postgresql/src/model/data-flow.ts` and `libs/sqlite/src/data-flow.ts`, and the recognition of a generated guard by encoding it again and comparing parsed shapes. A core helper that derives a statement's structure steps from the schemas before and after it and its renames is examined at MYF-05; it moves only if PostgreSQL's and SQLite's steps stay byte-identical.
6. **Not shared, by design.** Expression lowering to `ValueExpression`, name resolution, costs, cast tables and the type-change predicates read each dialect's AST and engine; each dialect keeps its own, as ADR 0064 Decision 3.2 allows. MySQL's `retargetStatement` follows PostgreSQL's `libs/postgresql/src/model/retarget.ts`; it is written for MySQL's AST.

## Decision 3 — Data statements and data flows

1. **The ADR 0046 subset first.** MYF-05 parses, resolves and lowers the forms ADR 0046 Decision 1 gave PostgreSQL before its queries roadmap: single-table `UPDATE t [AS a] SET … [WHERE …]`, `DELETE FROM t [WHERE …]`, `INSERT INTO t [(columns)] VALUES (…), …`, and `TRUNCATE [TABLE] t`. Expressions are those the MySQL expression codec reads today. Every other form of these statements (multi-table, `IGNORE`, `ON DUPLICATE KEY UPDATE`, `REPLACE`, `ORDER BY … LIMIT`, `INSERT … SELECT`, `SET` syntax of `INSERT`, row alias) stays "not supported yet" and belongs to the queries roadmap, which owns the report sections `INSERT`, `UPDATE`, `DELETE` and `TRUNCATE` (ADR 0064 Decision 7). An ADR 0046 Decision 1 form that MYF does not parse falls to MYQ-04. MYF moves those sections' figures; the queries roadmap counts what is left at its first milestone. This mirrors the PostgreSQL order: DMG-03 before PGQ.
2. **Reporting.** `toDatabaseSchema` calls `onDataStatement` with read and write sets, `overwrites`, `print` and `condition`, as ADR 0046 Decision 1.4 describes. `TRUNCATE` reports `kind: "truncate"`.
3. **`toDataFlow`.** It returns the flows of every statement, at least one per statement (ADR 0048 Decision 3, ADR 0054 Decision 2). Every structural statement the dialect models gets its structure steps: `TableCreated`, `TableDropped`, `TableRenamed` (each pair of a `RENAME TABLE`), `ColumnAdded`, `ColumnDropped`, `ColumnRenamed`, `ColumnConverted` for a `MODIFY` or `CHANGE` that changes the type, `ColumnRecomputed` for a changed generated column. A database drop drops its tables.
4. **Defaults and `AUTO_INCREMENT`.** A column's default content is its literal default, `now` for `CURRENT_TIMESTAMP`, or `Opaque` for an expression default. An `AUTO_INCREMENT` column's content in an inserted row is `identityCall`, as PostgreSQL's `sequenceValue` (`libs/postgresql/src/model/data-flow.ts:184`).
5. **Left-to-right `SET` (engine fact 4).** In a single-table `UPDATE`, a read of a column that an earlier assignment of the same statement wrote reads the new value. The dialect states it with `ValueExpression.Column.version` (`libs/core/src/data-flow.ts:30`), which no dialect sets today. Core's composition (`libs/core/src/net-flow.ts:612`), the overwrite check and the domains read `version`. This is the "dialect fact" ADR 0048 Decision 4 foresaw ("`SET a = b, b = a` swaps in PostgreSQL and SQLite and not in MySQL"). The queries roadmap decides the multi-table `UPDATE`, whose order MySQL does not guarantee.
6. **Side writes.** Foreign keys with `ON DELETE` and `ON UPDATE` actions produce side writes through core's `firedSideWrites`, as PostgreSQL does (DMG-18). Triggers wait for the schema objects roadmap.
7. **Externals.** `toDataFlow` takes the same `externals` option as `toDatabaseSchema` (Decision 10's prerequisite from MYF-03).

## Decision 4 — The driver runs data statements in transaction groups

Amends ADR 0010 Decision 3 and ADR 0046 Decision 2.3.

1. **Groups.** The driver splits a migration file into steps. A run of consecutive statements that do not commit implicitly (data statements, and the temporary-table guard forms of item 5) is one **group**. Every other statement is a step of its own, as today.
2. **A group commits with its progress.** The driver runs `START TRANSACTION`, the group's statements, the `UPDATE` of the progress row to the group's last statement, then `COMMIT`. A failure rolls back the whole group: `statements_done` stays before the group, and the next `apply` reruns it. Non-idempotent DML is therefore safe, which was ADR 0046 Decision 2.3's objection.
3. **No inspection inside a group.** A group changes no structure, so the live model and fingerprint are read once after it, not per statement. The progress row keeps the state of Decision 3's per-statement protocol.
4. **Resumption.** A progress row always ends at a step boundary. Case 2 of ADR 0010's resumption rule (the lost progress update) applies to DDL steps only; a group's progress update cannot be lost apart from its statements.
5. **Guard forms in a group.** If a fit guard is ever written (Decision 7.3), it is `CREATE TEMPORARY TABLE __uncutsql_guard_<n> …`, an `INSERT … SELECT` that fails on a violation, then `DROP TEMPORARY TABLE`, all inside the group (engine fact 1). The allowlist admits exactly these forms.
6. **The allowlist grows with the parser** (ADR 0046 Decision 2.1). `allowed` admits the forms of Decision 3.1 and nothing more; each later roadmap adds its forms. The driver profile (`libs/mysql-driver/src/profile.ts`) gains whether data statements are allowed; `mysqlProfile` says yes, `mariadbProfile` says no.
7. **Reserved names.** The temporary names of ADR 0047 Decision 3 (`__uncutsql_old_<name>`) and the guard names are the only `__uncutsql_` identifiers the allowlist admits outside today's guard forms.
8. **Messages.** A group failure says which statements rolled back: "Migration 3 stopped at statement 6 of 9 (…): …. Statements 5–6 were rolled back with their group; statements 1–4 are committed. Fix the cause, then run apply again to resume at statement 5."

## Decision 5 — Data migrations are gated on capability

Amends ADR 0046 Decision 2.3.

1. The four sites that refuse data statements because `dialect.experimental` is true (`libs/cli/src/generate.ts:279`, `:300`, `libs/cli/src/finalize.ts:505`, `libs/cli/src/draft.ts:142`) refuse them because `dialect.toDataFlow` is absent. The message stays "data statements are not supported yet for <dialect>".
2. Maturity stays the opt-in's business (ADR 0040): a project still accepts MySQL with `experimentalDialect: "mysql"`.
3. Consequences outside MySQL: DuckDB, D1 and MariaDB have no `toDataFlow` and keep refusing. libSQL has `toDataFlow` and `fitGuard` (`libs/libsql/src/dialect.ts`) and gains data migrations through the shared SQLite paths, which ADR 0046 Decision 2.2 already covers for its driver. Open question 2.

## Decision 6 — Type changes and their guards

Applies ADR 0042 to MySQL.

1. **`typeChange`.** `classify`, `conversionKind`, `displayTypes` and `validateFallback` for every pair of the types the dialect models (ADR 0009 Decision 4's list; the types roadmap extends it). `conversionKind` is `implicit`: `MODIFY` converts without a cast (engine fact 5).
2. **Classification under the migration session.** A conversion that strict mode refuses is `may_fail`; one that rounds, truncates fractional seconds or drops trailing spaces is `may_lose`. Each pair is proven on the pinned server, as TCG did (ADR 0042 "Native probes"), with probes in `libs/mysql/tests/native/`.
3. **The guard is a `CHECK` constraint, added first.** As drop guards (ADR 0010 Decision 4), a type-change guard is `ALTER TABLE t ADD CONSTRAINT __uncutsql_guard_<n> CHECK (<predicate>)`, in phase 1. Adding it validates every row; once added, it refuses a concurrent write that would break the conversion until the conversion runs. The converting statement drops it in the same `ALTER TABLE`: `ALTER TABLE t DROP CHECK __uncutsql_guard_<n>, MODIFY c <type>`, one atomic statement. PostgreSQL's scratch guard under `ACCESS EXCLUSIVE` (ADR 0042) has no MySQL equivalent across implicit commits. To confirm natively at MYF-01: that MySQL accepts the combined statement, and which columns refuse a `CHECK` (`AUTO_INCREMENT`, columns with referential actions); a refusal there returns rescope with options.
4. **Predicates.** The loss predicate is the exact round trip of ADR 0042 ("Exact round trip when the reverse conversion is not faithful"); the failure predicate is the convertibility test. Both are written in MySQL `CAST` and comparisons and proven on the server.
5. **Fallback (engine fact 5).** With no `USING`, a fallback becomes `UPDATE t SET c = <literal> WHERE NOT <convertible>` in a group before the guarded `MODIFY`, when the literal is a valid value of both the source and the target type. Otherwise the conversion goes through the expand/fill/contract layout of Decision 8 with a generated fill. Open question 4.
6. **Conversions that read the session** (ADR 0042, same heading): `DATETIME` ↔ `TIMESTAMP` and text → `TIMESTAMP` read the session `time_zone` and are refused at `generate`, naming the conversion. The author writes `CONVERT_TZ`.
7. **`ENUM` and `SET`.** Removing a label is `may_fail`; appending one is lossless; reordering keeps values and is lossless. Label renames, which MySQL cannot do in place, are left to the types roadmap.
8. **Down.** Down conversions are classified the same way (`libs/core/src/migration.ts:310`).

## Decision 7 — Fit guards and cost preview

Applies ADR 0049 to MySQL.

1. **`fitGuard` reasons under the migration session.** The hook reasons on the driver's strict `sql_mode` (engine fact 3), the only mode a migration runs under. As SQLite counts `STRICT` only where every engine enforces it (ADR 0042, "STRICT typing counts…"), MySQL counts strictness only because the driver sets it.
2. **Answers.** A misfit that strict mode refuses is `NoGuardNeeded`. A coercion that leaves no trace (rounding, fractional seconds, trailing spaces, float to integer) is `NoGuardPossible` with the coercion named. A text written into a `TIMESTAMP` is `NoGuardPossible` ("read in the session's time_zone"), as PostgreSQL's `readsZone`. A write whose statement has `IGNORE` is `NoGuardPossible` ("IGNORE stores a clipped value instead of failing"); the queries roadmap sets the table option `mysql:statement IGNORE`, as SQLite sets `sqlite:statement OR` (`libs/sqlite/src/fit-guard.ts`). Each reason and answer is listed in `libs/mysql/DEVELOPMENT.md` (ADR 0049 E9).
3. **Guard form.** If no reason answers `Guard`, as for PostgreSQL and SQLite (ADR 0049 E9 result), no guard form is built. If one does, it is Decision 4.5's temporary-table form.
4. **Costs (ADR 0049 Decision 7).** The dialect sets `costs` on structure flows from MySQL's online DDL: `Rewrite` for a table copy or an in-place rebuild, `IndexBuild`, `Scan` for an added `CHECK`, `NOT NULL` or foreign key, and `Lock` with MySQL's metadata lock mode for the statement's duration. Which `ALTER TABLE` actions are `INSTANT`, `INPLACE` or `COPY` in 8.4 comes from `innodb-online-ddl-operations.html` and is confirmed natively per action at MYF-08.

## Decision 8 — The "migrate" answer on MySQL

Applies ADR 0047 to MySQL; adds its MySQL row to Decision 4.

1. **Layout.** Expand, fill, contract as ADR 0047 Decision 2, with the same classification of change kinds. New columns are added relaxed, at their final position with `AFTER`, so the contract's renames leave the column order the model expects.
2. **No single transaction (engine fact 1).** Expand's statements commit one by one, the fill is one group (Decision 4), contract's statements commit one by one. Other sessions see the relaxed schema during the run. A contract statement that fails (an unfilled `NOT NULL`) stops the migration with expand and the fill committed; the next `apply` resumes at it, forward only, as ADR 0010 Decision 3. "Contract is itself a guard" holds; "one file, one transaction" does not.
3. **Temporary names.** `__uncutsql_old_<name>` (ADR 0047 Decision 3) is refused at `generate` when it exceeds 64 characters (engine fact 7), as PostgreSQL refuses names over 63.
4. **Renames.** `RENAME COLUMN` and `RENAME TABLE` exist in MySQL 8.4, so kept objects are renamed in expand, as PostgreSQL does.
5. **Down tail (ADR 0047 Decision 6).** PostgreSQL copies a sequence position when it re-creates a table (item (j)). MySQL cannot copy an `AUTO_INCREMENT` counter without dynamic SQL (engine fact 6). A re-created table's counter restarts after its highest kept value, and the down file says so in a warning line. Open question 5.
6. **Rebase (ADR 0050).** `carryStatements` inserts at the core fill point (Decision 2.3). A carried statement runs in its group.

## Decision 9 — Type limits

Applies ADR 0052 to MySQL.

1. `CHAR(n)` and `VARCHAR(n)` give `maxLength: n` in code points: MySQL counts characters, and a `utf8mb4` character is one code point.
2. `TINYTEXT`, `TEXT`, `MEDIUMTEXT` and `LONGTEXT` limit bytes, not characters. They get no `maxLength` (open question 6).
3. `FLOAT` and `DOUBLE` keep no non-finite number: MySQL refuses `NaN` and infinities. Their domain says so (ADR 0052 Decision 4).
4. Integer ranges (signed and `UNSIGNED`) and `DECIMAL` precision and scale are already stated; MYF-10 checks them against the contract and the Zod and Effect output.

## Decision 10 — Language service, schema dependencies, externals and managed databases

1. **Language service.** `@uncutsql/mysql` exports `languageService` from its entry point and from `./language-service`, as PostgreSQL does: `analyze` with precondition and outcome diagnostics (ADR 0036 Decisions 3 and 6), lifetimes, declarations, references and rename (ADR 0018), symbols, the parse result (ADR 0043 Decision 3a), declaration subjects (ADR 0043 Decision 2), `complete` and `name` (ADR 0025). Backticks quote inserted names. The speed budget is ADR 0025 Decision 6's.
2. **Schema dependencies (ADR 0062 Decision 2, adapted).** A MySQL document declares and needs keys of two kinds: `relation` (tables and views share one name space per database) and `database`. Needs: a foreign key's referenced table, a view's tables and views, `CREATE INDEX` and `ALTER TABLE` targets, a qualified name's database. A need declared earlier in the same document is left out.
3. **Managed databases (ADR 0024 Decision 1, adapted).** `managedSchemas` lists database names. The connection database plays `public`'s part: it holds the history tables and unqualified objects, it is always managed, and it is not listed. The default scope is the connection database plus every database the schema files create. `supportsManagedSchemas: true`.
4. **Externals (ADR 0024 Decisions 2 to 5, ADR 0038).** `DECLARE EXTERNAL TABLE [db.]name (…)` with MySQL column types, keys and `NOT NULL`, read by the MySQL grammar. The `DECLARE EXTERNAL` family is built so that later roadmaps add members without new machinery: external functions come with the schema objects roadmap (stored functions), and the accounts and privileges roadmap (ADR 0071) builds on this decision and on item 3. `DECLARE EXTERNAL` is tooling syntax outside the coverage count (ADR 0064, "Carried" table). `toDatabaseSchema` honours `externals` and `onExternalUse`; `supportsExternals: true`. The driver's preflight and per-run check read `INFORMATION_SCHEMA` (`TABLES`, `COLUMNS`, `STATISTICS`, `TABLE_CONSTRAINTS`): a compatible table exists with each declared column, type (`COLUMN_TYPE`), `NOT NULL` and key. Which keys InnoDB accepts as a foreign-key target is confirmed natively at MYF-03, as ADR 0024 P2 did for PostgreSQL.

## Decision 11 — `extract`

Applies ADR 0031 and ADR 0062 Decision 5 to MySQL. Amends ADR 0010 Decision 7's table.

1. **Executor contract** unchanged (`ExtractOptions`, `ExtractResult`, `libs/core/src/executor.ts`).
2. **Scope.** The managed databases (Decision 10.3). Objects the model does not hold yet are listed as `unsupported` omissions with their kind, and their dependents as `dependent` (ADR 0031 Decision 3); each later roadmap shortens the list.
3. **Canonical text (ADR 0031 Decision 6, adapted).** The driver reads the expressions the canonical model reduces to presence (defaults, generated columns, checks, functional index parts, view definitions) from `INFORMATION_SCHEMA` or `SHOW CREATE`, relativized to the connection database as the fingerprint is (`libs/mysql-driver/src/catalog.ts`). `@uncutsql/mysql` exports `restoreDefinitions` and `schemaParts`. A text the grammar cannot read yet (an introducer before the types roadmap, engine fact 8) is an `unsupported` omission naming the object, never an approximation.
4. **Layout.** One part per table, in load order (ADR 0062 Decision 5); a database's parts under a directory named after it.
5. **Self-check** as ADR 0031 Decision 6: the joined parts replay to the inspected model.
6. **Snapshot.** `START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY`. The data dictionary is not versioned, so a concurrent DDL can fail the self-check; the user runs `extract` again, as with PostgreSQL's H3.

## Decision 12 — `adopt` and `compact`

Applies ADRs 0032, 0033 and 0046 Decision 7 to MySQL. Amends ADR 0010 Decision 7's table.

1. **No rolled-back replay (engine fact 1).** PostgreSQL replays in one transaction that it rolls back (ADR 0032 Decision 1). MySQL commits each DDL, so the replay database is created, used and dropped.
2. **Replay database.** In order: the `replayDatabase` option, an empty database URL on a MySQL 8.4 server (no table, view, routine or event); else, for `adopt`, `__uncutsql_replay_` plus 16 hex digits of the SHA-256 of the target database's name, on the target's server, dropped first if left over and dropped when the run ends. A chain that creates databases cannot replay on the target's server, whose databases have those names: `adopt` then requires `replayDatabase` on another server, and says so. `compact` has no target and always requires `replayDatabase`, as PostgreSQL's (ADR 0032 Decision 1).
3. **Replay** runs the prefix through the driver's statement loop (Decision 4's groups included), without history.
4. **Comparison** with the target: canonical model, then fingerprint, both relativized to their connection database, as `verifyApplied` does (`libs/mysql-driver/src/index.ts`). Differences are named per object (ADR 0032 Decision 4).
5. **History initialization** as ADR 0032 Decision 5, in one transaction on the target.
6. **`compact` with data** (ADR 0033, ADR 0046 Decision 7): the baseline holds the structure and the rows of the replayed prefix, written as `INSERT` statements of Decision 3.1's form, in foreign-key order. `AUTO_INCREMENT` counters are not copied (Decision 8.5).
7. **Privileges.** `CREATE` and `DROP` on the replay database; the message names the missing privilege and `--replay-database` as the remedy, as ADR 0032 Decision 1.

## Decision 13 — What MYF leaves out

1. **The query graph target** (`@uncutsql/query`, `@uncutsql/generator-query`, ADRs 0060 and 0063) for MySQL needs its own decisions: placeholders, no `RETURNING`, JSON aggregation, `NULLS LAST`, collations, `FOR UPDATE OF`, `GET_LOCK` for advisory locks. No grammar roadmap relies on it. It is listed under "Later" with its own ADR, and the query ADRs are still moving (PRs on `feat/query-*`).
2. **MariaDB parity.** Not a target (ADR 0064 Decision 9).

## Carried from PostgreSQL and SQLite

| Decision                                                                            | MySQL          | Notes                                                                                                                     |
| ----------------------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------- |
| ADR 0006, 0018, 0025: language service, rename, completion                          | same           | Decision 10.1.                                                                                                            |
| ADR 0036 D3, D6: preconditions and outcomes in the editor                           | same           | Decision 10.1; frame moved to core (Decision 2.2).                                                                        |
| ADR 0037 D1–D8: rebase, `regenerate`, decisions, shared databases                   | same           | Needs `editStatements` (MYF-04).                                                                                          |
| ADR 0038: externals at up and down, preflight                                       | same           | Decision 10.4.                                                                                                            |
| ADR 0039: lock wait                                                                 | same           | Done (`libs/mysql-driver/src/history.ts:500`).                                                                            |
| ADR 0040: experimental opt-in                                                       | same           | Kept; no longer gates data migrations (Decision 5).                                                                       |
| ADR 0041: up/down pairs, pair checksum                                              | same           | Done.                                                                                                                     |
| ADR 0043 D1–D7: mapper types in the editor                                          | same           | Needs subjects and the parse result (MYF-02).                                                                             |
| ADR 0044: editor status items                                                       | same           | Nothing MySQL-specific.                                                                                                   |
| ADR 0045: drafts and finalize                                                       | same           | Structural drafts work today; data drafts with MYF-06.                                                                    |
| ADR 0046 D1: parser coverage                                                        | adapted        | The MySQL subset (Decision 3.1); no `ON CONFLICT` in MySQL, its upsert belongs to the queries roadmap.                    |
| ADR 0046 D1.4: read/write sets via `onDataStatement`                                | same           | Decision 3.2.                                                                                                             |
| ADR 0046 D2.1: allowlist grows with the parser                                      | same           | Decision 4.6.                                                                                                             |
| ADR 0046 D2.3: experimental dialects refuse data                                    | adapted        | Gate on `toDataFlow` (Decision 5); the resumption objection is answered by groups (Decision 4).                           |
| ADR 0046 D3–D6: statement keys, loss questions, down analysis                       | same           |                                                                                                                           |
| ADR 0046 D7: data in `compact` and `adopt`                                          | same           | Decision 12.6.                                                                                                            |
| ADR 0047 D1, D3, D5: three answers, temporary names, structural loss check          | same           | 64-character limit (Decision 8.3).                                                                                        |
| ADR 0047 D2: expand/fill/contract in one transaction                                | adapted        | Implicit commits: steps commit one by one, fill in one group (Decision 8.2).                                              |
| ADR 0047 D4: dialect rows                                                           | adapted        | MySQL row: relaxed `ADD COLUMN … AFTER`, renames in expand (Decision 8).                                                  |
| ADR 0047 D6 (j): sequence position copy in down                                     | not applicable | No sequences; the counter is not modelled and cannot be copied without dynamic SQL (Decision 8.5).                        |
| ADR 0048 D1–D3, D5–D9: data-flow model, vocabulary, correspondence, checks, testing | same           | Decision 3.                                                                                                               |
| ADR 0048 D4: composition reads the row before the statement                         | adapted        | Single-table `UPDATE` reads left to right: `version` (Decision 3.5).                                                      |
| ADR 0049 D1, D3–D6: two checks, placement, guards at finalize, folding, quality     | same           |                                                                                                                           |
| ADR 0049 D2: fit guard hook and reasons                                             | adapted        | Reasons under the driver's strict session; `IGNORE` table option like SQLite's `OR` verb (Decision 7).                    |
| ADR 0049 D7: cost preview                                                           | adapted        | Online DDL algorithms and metadata locks instead of PostgreSQL lock modes (Decision 7.4).                                 |
| ADR 0050: rebase of data migrations, carry                                          | same           | Core fill point (Decision 2.3).                                                                                           |
| ADR 0042: questions, answers, exact round trip                                      | same           | Decision 6.2, 6.4.                                                                                                        |
| ADR 0042: guard under lock before the conversion                                    | adapted        | `CHECK` added first, dropped by the converting `ALTER TABLE` (Decision 6.3).                                              |
| ADR 0042: fallback in the conversion's `USING`                                      | adapted        | No `USING`: `UPDATE` before `MODIFY`, or expand/fill/contract (Decision 6.5).                                             |
| ADR 0042: conversions that read the session are refused                             | same           | `TIMESTAMP` and `time_zone` (Decision 6.6).                                                                               |
| SQLite (ADR 0042): `STRICT` counts only where every engine enforces it              | same           | Strictness counts because the driver sets it (Decision 7.1).                                                              |
| SQLite (ADR 0049): verb as a table option (`sqlite:statement OR`)                   | same           | `mysql:statement IGNORE`, set by the queries roadmap.                                                                     |
| ADR 0049 E9 result: no reason answers `Guard`                                       | same           | Expected; the temporary-table form is built only if one does (Decision 7.3).                                              |
| ADR 0052 D1–D4, D6, D7: limits, operations, non-finite, mapper option               | same           |                                                                                                                           |
| ADR 0052 D5: SQLite records the declared text length                                | adapted        | MySQL states `CHAR`/`VARCHAR` lengths in characters; byte-limited types get none (Decision 9).                            |
| ADR 0059: database facts                                                            | same           | Done.                                                                                                                     |
| ADR 0062 D1, D3–D5: dependency order, cycles, `extract` layout                      | same           |                                                                                                                           |
| ADR 0062 D2: what a PostgreSQL document declares and needs                          | adapted        | Keys `relation` and `database` (Decision 10.2).                                                                           |
| ADR 0024 D1: managed schemas, `public` always managed                               | adapted        | Databases; the connection database plays `public` (Decision 10.3).                                                        |
| ADR 0024 D2: `DECLARE EXTERNAL TABLE`, `FUNCTION`                                   | adapted        | Tables now; functions with stored functions (schema objects roadmap).                                                     |
| ADR 0024 D3–D6: model, introspection, apply-time check, codegen                     | same           | `INFORMATION_SCHEMA` reads (Decision 10.4).                                                                               |
| `emptyDatabaseSchema` with the predefined namespace                                 | not applicable | ADR 0010 Decision 6 holds: the connection database is not a named namespace.                                              |
| ADR 0030: non-transactional steps                                                   | not applicable | Every MySQL DDL step is already non-transactional (ADR 0010 Decision 3); online DDL clauses belong to the tables roadmap. |
| ADR 0031 D1–D5, D7–D10: `extract`                                                   | same           | Decision 11.                                                                                                              |
| ADR 0031 D6: canonical text from `pg_get_*def`                                      | adapted        | `INFORMATION_SCHEMA`/`SHOW CREATE`; an unreadable text is an omission (Decision 11.3).                                    |
| ADR 0031 D9: invariant 7 on the corpus                                              | adapted        | No MySQL corpus: the syntax coverage setups and the demo schemas.                                                         |
| ADR 0032 D1: replay in a rolled-back transaction                                    | adapted        | Created and dropped replay database (Decision 12.1–12.2).                                                                 |
| ADR 0032 D2–D6, ADR 0033: replay, comparison, history, `compact`                    | same           | Decision 12.                                                                                                              |
| ADR 0034: end-to-end adoption on Hoppscotch                                         | adapted        | A MySQL adoption scenario in the demo, no new application.                                                                |
| Decision log, MCV B: attached schemas opaque in replay, driver refuses              | not applicable | MySQL has no `ATTACH`; another database is managed or external (Decision 10).                                             |

## Code this relies on

Checked against `origin/main` at `5844b947` on 2026-12-18.

- **Interface:** `Dialect`, `TypeChangeSupport`, `FitGuardRequest`, `FitGuardAnswer`, `DocumentDependencies`, `StatementEdit`, `CarriedSource` in `libs/core/src/dialect.ts`; `ExecutorCapabilities` with optional `adopt`, `compact`, `extract`, `rollback` in `libs/core/src/executor.ts`.
- **Records:** `libs/mysql/src/dialect.ts`, `libs/postgresql/src/dialect.ts`, `libs/sqlite/src/dialect.ts`, `libs/libsql/src/dialect.ts` (has `toDataFlow`, `fitGuard`, `experimental`), `libs/mariadb/src/dialect.ts` (imports MySQL's record), `libs/duckdb/src/dialect.ts`, `libs/d1/src/dialect.ts`.
- **CLI gates:** `libs/cli/src/generate.ts:279`, `:300`; `libs/cli/src/finalize.ts:505`; `libs/cli/src/draft.ts:142` (experimental refusals); `libs/cli/src/plugins.ts:143` (managed schemas), `:164` (language service from the dialect module); `libs/cli/src/rebase.ts:267` (`editStatements`).
- **Core:** `statementEditor` and `statementCarrier` in `libs/core/src/statement-edits.ts`; `ValueExpression.Column.version` in `libs/core/src/data-flow.ts:30`, unused by `libs/core/src/net-flow.ts`; `CostItem` in `libs/core/src/data-flow.ts:94`; `schemaDependencies` use in `libs/core/src/schema-order.ts:105`; `replayProbe` in `libs/core/src/replay-probe.ts`.
- **Duplicates to move:** `fillPoint`, `temporaryName` in `libs/postgresql/src/migration/phases.ts` and `libs/sqlite/src/phases.ts`; `space` and `Lifetime` in `libs/postgresql/src/script-lifetimes.ts` and `libs/sqlite/src/script-lifetimes.ts`; `scriptDiagnostics` in both dialects' `script-diagnostics.ts`.
- **PostgreSQL models to follow:** `libs/postgresql/src/{edit-statements,fit-guard,language-service,schema-dependencies,script-diagnostics,script-lifetimes,extract}.ts`, `src/model/{data-flow,data-flow-costs,data-resolution,retarget}.ts`, `src/migration/{type-change,casts,phases}.ts`; `libs/postgresql-driver/src/{extract,replay,compact,externals,differences,omissions}.ts`.
- **MySQL driver:** `allowed` in `libs/mysql-driver/src/script.ts:279`; the statement loop, `verifyApplied` and the "adopt is not available for MySQL" refusal in `libs/mysql-driver/src/index.ts`; `MysqlDriverProfile` in `libs/mysql-driver/src/profile.ts`; session settings in `libs/mysql-driver/src/connection.ts`; fingerprint in `src/catalog.ts`; resumption in `src/progress.ts`.
- **MySQL dialect:** `libs/mysql/src/semantic/column-type.ts` (`varchar: fixed(text)`), `libs/mysql/src/migration/alter.ts` (`MODIFY`, `CHANGE`), `libs/mysql/tests/native/` (pinned server).
- **Editor and codegen:** `apps/vscode/src/extension.ts:88`; `libs/query/src/schema.ts:77`, `libs/generator-query/src/graph.ts:83`; `apps/demo/tests/codegen-mysql.test.ts`.

## Consequences

- Every MySQL grammar roadmap can require replay, `diff`, `generate`, `extract`, data flows and guards per form, as its PostgreSQL counterpart did.
- MySQL data migrations become safe to resume: a group rolls back as a whole. A migration with data still commits DDL step by step, and a failed contract leaves expand and the fill committed (Decision 8.2). The README says so.
- Type changes stop converting silently. Some MySQL projects that generated a `MODIFY` before now get a question, a guard or a refusal.
- libSQL gains data migrations (Decision 5.3).
- PostgreSQL and SQLite code moves into core in several milestones, under ADR 0064 Decision 3.3's byte-identical rule.
- `@uncutsql/mysql-driver` gains three operations and a profile field; `@uncutsql/mariadb-driver` inherits the operations through `mysqlExecutor` and keeps refusing data statements by its profile.

## Rejected alternatives

- **Grammar first, capabilities later.** ADR 0064 rejected it: the grammar roadmaps would close without data flows or guards and reopen.
- **Data statements wait entirely for the queries roadmap.** The data-migration pipeline (drafts, finalize, groups, fit guards, rebase carry) could not be proven end to end in MYF, and the queries roadmap would carry two scopes. PostgreSQL's order was the same: the data migrations roadmap parsed a subset before the queries roadmap.
- **Keep per-statement resumption for DML.** A rerun `UPDATE x = x + 1` applies twice. ADR 0046 refused MySQL data for that reason.
- **One transaction per migration with DDL refused.** It would forbid every structural migration.
- **Drop `experimental` early to unlock data migrations.** ADR 0064 Decision 8 ties the flag to the measure.
- **Scratch-table type-change guard right before `MODIFY`.** A row written between the guard and the conversion escapes it; the `CHECK` closes that window.
- **Set `time_zone` in the migration session.** It would hide the dependency instead of stating it, and change what applications see in `TIMESTAMP` defaults written by migrations. PostgreSQL also refuses instead of fixing `TimeZone`.
- **Copy PostgreSQL helpers into `libs/mysql`.** ADR 0064 Decision 3.2.

## Open questions

1. **How data statements run in the driver.** Options: (a) transaction groups that commit with their progress row (Decision 4); (b) per-statement progress as today, data statements accepted; (c) data statements refused in MySQL. Answer: (a): it is the only option that keeps resumption exact without refusing data. Open to the user's review.
2. **The gate for data migrations.** Options: (a) `toDataFlow` present (Decision 5), which also opens them to libSQL; (b) a new `Dialect.supportsDataStatements` flag set by MySQL only; (c) keep `experimental` as the gate and refuse MySQL data until MYS. Answer: (a): maturity is the opt-in's job (ADR 0040), the capability is what the four sites need, and libSQL's driver already admits the statements. Open to the user's review.
3. **Type-change guard form.** Options: (a) a `CHECK` added first and dropped by the converting `ALTER TABLE` (Decision 6.3); (b) a scratch check right before the `MODIFY`; (c) `LOCK TABLES` around guard and conversion. Answer: (a): it keeps writes out until the conversion, as the drop guards do. (c) is unproven across implicit commits (ADR 0010 Decision 4). To confirm natively at MYF-01. Open to the user's review.
4. **Fallback without `USING`.** Options: (a) `UPDATE` to the literal before the guarded `MODIFY` when the literal is valid in both types, expand/fill/contract otherwise (Decision 6.5); (b) always expand/fill/contract; (c) refuse fallback on MySQL. Answer: (a): the common case stays one in-place conversion; (c) would be a new refusal, which only the user may decide (ADR 0042, Rejected). Open to the user's review.
5. **`AUTO_INCREMENT` counter of a re-created table.** Options: (a) not copied, with a warning line in the down file (Decision 8.5); (b) a driver step that reads and sets the counter; (c) refuse such downs. Answer: (a): (b) puts behaviour outside the SQL, against "SQL is the source of truth", and (c) refuses a down that keeps every row. Open to the user's review.
6. **Byte-limited text types.** Options: (a) no `maxLength` for `TINYTEXT` … `LONGTEXT` (Decision 9.2); (b) a conservative character limit (bytes divided by four), which refuses valid values; (c) a byte limit in the contract. Answer: (a): strict mode refuses a too-long value loudly, and (c) changes the contract for one dialect. Open to the user's review.
7. **Adopt with declared databases.** Options: (a) a scratch database on the target's server, and `--replay-database` on another server required when the chain creates databases (Decision 12.2); (b) always require `--replay-database`; (c) rename declared databases during replay. Answer: (a): the common single-database project needs no flag; (c) rewrites the migrations being verified. Open to the user's review.
