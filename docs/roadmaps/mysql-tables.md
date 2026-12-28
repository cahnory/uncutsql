# MySQL tables roadmap

## Goal and scope

Tables are what MySQL schemas are made of, and the MySQL dialect reads only ADR 0009's subset of them: InnoDB tables with the charset options, named indexes, a list of `ALTER TABLE` actions, `DROP TABLE` and `RENAME TABLE` without options. Real schemas use table options, `MyISAM` and `MEMORY` tables, partitioning, invisible columns, `FULLTEXT` indexes, temporary tables, `CREATE TABLE … LIKE` and the `DROP INDEX` statement, and `inspect` refuses a database that holds any of them.

This roadmap brings these MySQL report sections to 100% parsed and 100% modelled, as [ADR 0067](../adr/0067-mysql-tables.md) decides and [ADR 0055 Decision 3.4](../adr/0055-model-coverage.md#decision-3--where-it-is-reported) measures: `CREATE TABLE`, `CREATE TABLE: column definitions`, `CREATE TABLE: constraints and indexes`, `CREATE TABLE: table options`, `CREATE TABLE: partitioning`, `ALTER TABLE: columns`, `ALTER TABLE: indexes and constraints`, `ALTER TABLE: options, ALGORITHM and LOCK`, `ALTER TABLE: partitions`, `RENAME TABLE and DROP TABLE` and `CREATE INDEX and DROP INDEX`. Forms and probes are counted at MYT-01 from the [MySQL report](../syntax-coverage/mysql.md). It also makes the partitioned-table setups replay, which block the partition selection probes of the queries roadmap ([ADR 0066](../adr/0066-mysql-queries-and-data-statements.md) Decision 3.5). It is the fourth step of [ADR 0064 Decision 7](../adr/0064-mysql-full-grammar.md#decision-7--order-of-the-work) and follows the [PostgreSQL tables roadmap](postgresql-tables.md) (PGT), whose decisions and code it reuses.

Probes that stay with a later roadmap (ADR 0067 Decision 11):

- Types and expressions (ADR 0068): spatial columns and `SRID`, hence the `SPATIAL` index probes (blocked by setup); multi-valued key parts and `->`/`->>` in key parts and generated columns, `EXTRACT` in partitioning expressions, typed literals in defaults (the table form is modelled here; the probe parses once ADR 0068 adds the expression). Counted at MYT-01.
- Server objects (ADR 0070): probes whose setup creates a general tablespace, installs a full-text parser plugin or needs a keyring for `ENCRYPTION = 'Y'`.
- Schema objects (ADR 0069): a table with triggers renamed across databases.

Decided 2026-12-18 (Claude, under ADR 0064 Decision 2; open to the user's review):

- **PostgreSQL's answers hold.** Everything is modelled; every structural property is in the model and `generate` writes only what is not the default; server-level names (tablespaces, directories, parser plugins) are recorded as written; temporary tables stay outside the structure; `IF EXISTS` has no effect on a missing object; "never assume a constraint that may not hold" (ADR 0067, carried table).
- **Forms MySQL parses and ignores are refused on purpose** with a new code, `IgnoredByEngine`, counted as refused by design: inline `REFERENCES`, foreign keys on engines without them, `MATCH FULL | PARTIAL`, `USING HASH` on InnoDB (ADR 0067 Decision 3). **The new code needs the user's approval.**
- **Every enabled storage engine is modelled** with what it guarantees, non-transactional writes included (Decision 5).
- **Partitions are part of their table,** a table option, not tables as in PostgreSQL; `generate` repartitions in place and never writes `DROP PARTITION` (Decision 6).
- **`ALGORITHM` and `LOCK` have no structural effect;** the cost preview reads them, `generate` writes neither (Decision 7.3).
- **`DROP TABLE … RESTRICT | CASCADE` has no effect,** as in MySQL (Decision 9.2).
- **`DISCARD` and `IMPORT TABLESPACE` are modelled; the driver refuses them,** as PostgreSQL's `FINALIZE` (Decision 7.5).

## Architectural invariants

1. **The engine is the reference.** A form is in scope when MySQL 8.4 accepts and runs it on the pinned 8.4.13.1 server with the driver's session settings. The catalog lists the forms; a probe added to it is checked on the server first (`pnpm coverage:syntax --native`). Refusals mirror MySQL's, with its messages; the stricter ones are named in ADR 0067 Decision 3.
2. **Typed and canonical.** Every form parses to a typed AST node whose codec encodes it back canonically. No generic fallback reads an unknown action, option or clause as tokens.
3. **Never ignored, sound before exact.** Every parsed statement gets its ADR 0053 class and its effect in replay, `diff`, `generate` and the data-flow model. A property the model does not hold is never dropped silently; a check never assumes a constraint, a bound or a rollback holds when it may not (ADR 0056 Decision 8, ADR 0067 Decisions 5.3 and 6.4).
4. **Defaults as the catalog shows them.** A property is absent when MySQL's catalog shows no trace of it (ADR 0067 Decision 2.3); for schemas that use none of the new forms, generator output stays byte-identical, and the demo's checks show it.
5. **Shared before copied.** Logic PGT wrote in `libs/postgresql` that MySQL needs (union reads of several tables, temporary-table entries, constraint scan costs) moves to `@uncutsql/core` in the milestone that needs it, with PostgreSQL's output byte-identical (ADR 0064 Decision 3).
6. **One language.** No statement is refused because of the file it is in (ADR 0036 Decision 2.1).
7. **The report is current.** A change to what parses or what replay models regenerates `docs/syntax-coverage/mysql.md` in the same task; `pnpm coverage:syntax --check` fails otherwise.
8. **MariaDB stays green.** `@uncutsql/mariadb` and its driver's tests pass; where MariaDB means something else by a form (inline `REFERENCES`, `USING HASH`, `IF EXISTS`), its hook keeps its behaviour or refuses with "is not supported yet" (ADR 0064 Decision 9).
9. **Parser speed has a budget,** set at MYT-01 from `pnpm bench:dialects` and checked at MYT-09 (ADR 0064 Decision 10).
10. **No backward compatibility.** A changed message, AST shape, model key or flow contract replaces the old one.
11. **Catalogs are not bent to the measure.** A setup may be rewritten only to an equivalent the server still runs (checked with `--native`); a probe is never removed or simplified to make it parse or model.

## Milestones

| ID     | Owner         | Depends on     | Deliverable                                                                 | Relative effort | Status  |
| ------ | ------------- | -------------- | --------------------------------------------------------------------------- | --------------- | ------- |
| MYT-01 | Docs / MySQL  | —              | ADR 0067 accepted, speed budget, form counts, native facts                  | Low–medium      | ⬜ Todo |
| MYT-02 | MySQL         | MYT-01         | Statements and actions: every `ALTER TABLE` action, drops, renames, indexes | Medium          | ⬜ Todo |
| MYT-03 | Core / MySQL  | MYT-02         | Table properties, temporary tables, `diff` and `generate`                   | Medium–high     | ⬜ Todo |
| MYT-04 | MySQL         | MYT-03         | Column, index and constraint properties; `IgnoredByEngine`                  | Medium          | ⬜ Todo |
| MYT-05 | Core / MySQL  | MYT-03, MYT-04 | Storage engines in replay and data flows                                    | Medium–high     | ⬜ Todo |
| MYT-06 | MySQL         | MYT-03, MYT-04 | Partitioning and partition actions                                          | High            | ⬜ Todo |
| MYT-07 | MySQL         | MYT-04..06     | `CREATE TABLE … LIKE`                                                       | Low             | ⬜ Todo |
| MYT-08 | Driver / CLI  | MYT-03..07     | `inspect`, fingerprint, `extract`, allowlist, session                       | Medium–high     | ⬜ Todo |
| MYT-09 | Harness / all | MYT-02..08     | Rejection probes, 100%, documentation, release                              | Medium          | ⬜ Todo |

```mermaid
flowchart TD
    T1[MYT-01 ADR 0067] --> T2[MYT-02 Statements and actions]
    T2 --> T3[MYT-03 Table properties]
    T3 --> T4[MYT-04 Column, index, constraint properties]
    T3 & T4 --> T5[MYT-05 Storage engines]
    T3 & T4 --> T6[MYT-06 Partitioning]
    T4 & T5 & T6 --> T7[MYT-07 LIKE]
    T7 --> T8[MYT-08 Driver]
    T8 --> T9[MYT-09 Rejection probes, 100%, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### MYT-01 — ADR 0067 accepted, speed budget, form counts, native facts

- [ ] Check ADR 0067 against the code as it is then (after MYF and MYQ): the codecs and their named rejections, `UnsupportedTableOption` in `migration/lower.ts` and `migration/alter.ts`, `IgnoredIfNotExists` in `database.ts`, the driver's `inspect` refusals and `allowed`, `schemaDependencies` (MYF-03), the cost preview (MYF-08), the temporary tables MYF-06 uses for guards. Correct "Code this relies on" where it is wrong.
- [ ] Count the forms and probes of the eleven sections from the MySQL report, and the probes left to ADR 0068, 0069 and 0070 (Goal and scope). Write the counts here and in ADR 0067's Context.
- [ ] Prove natively, with probes in `libs/mysql/tests/native/`, the facts ADR 0067 marks "confirmed natively": `SHOW ENGINES` on the pinned server (Decision 1.5); for each table option, whether a written default value stays in `CREATE_OPTIONS` (Decision 2.3); which forms the server drops without effect (`COLUMN_FORMAT`, `STORAGE`, index `KEY_BLOCK_SIZE` and `INDEX DIRECTORY` on InnoDB, `MATCH`, `DISABLE KEYS` on MyISAM) (Decisions 2.5, 3.1); a foreign key on a temporary table and on MyISAM (Decisions 2.7, 3.1); the privilege `SET SESSION sql_generate_invisible_primary_key` needs (Decision 2.8); `SECONDARY_ENGINE`, `SECONDARY_LOAD` without a secondary engine (Decision 7.6); `ALTER TABLE t` with no action; `[NOT] ENFORCED` on a non-`CHECK` constraint; what `LIKE` copies (Decision 11.1).
- [ ] Complete ADR 0067's refusals table, each row with its existing code and MySQL error, confirmed natively. A refusal no existing code fits returns rescope.
- [ ] Confirm ADR number 0067 is free on fetched `origin/main` and `origin/roadmap/*` refs.
- [ ] If a finding contradicts a decision, return rescope; a false fact with only one option that applies the ADR's principles without new code is corrected in place (decision log, PGT-01).
- [ ] Mark ADR 0067 **Accepted** with the date, linking this roadmap, once the user has answered on `IgnoredByEngine` (or with that question kept open and the code approved provisionally, as PGT did).
- [ ] Record `pnpm bench:dialects` for MySQL and set the speed budget in `libs/mysql/DEVELOPMENT.md`, as PGT-01 did.

**Acceptance:** ADR 0067 is Accepted, cites existing paths and records the native facts; the counts and the budget are recorded.
**Depends on:** —
**Design:** ADR 0067, ADR 0064 Decisions 7.4 and 10; reuses PGT-01's checklist.

### MYT-02 — Statements and actions: every `ALTER TABLE` action, drops, renames, indexes

- [ ] Every `ALTER TABLE` action of MySQL 8.4 parses to a typed node: `ADD [COLUMN] (…)`, unnamed `ADD INDEX | KEY`, `ADD FULLTEXT | SPATIAL`, `ALTER COLUMN … SET VISIBLE | INVISIBLE`, `ALTER INDEX … VISIBLE | INVISIBLE`, `ALTER CHECK | CONSTRAINT … [NOT] ENFORCED`, `DROP CHECK | CONSTRAINT`, `CONVERT TO CHARACTER SET`, `ORDER BY`, `FORCE`, `ENABLE | DISABLE KEYS`, `DISCARD | IMPORT TABLESPACE`, `ALGORITHM`, `LOCK`, `WITH | WITHOUT VALIDATION`, `RENAME [TO | AS]`, table options, partition actions (parsed here, modelled at MYT-06), `SECONDARY_LOAD | UNLOAD` as MYT-01 found them. MySQL's rule that standalone actions stand alone is in the grammar. The `notSupportedYet` fallback for unknown actions goes.
- [ ] Replay: the actions with no structural effect (ADR 0067 Decision 2.5), `DROP CONSTRAINT` of any kind by name (Decision 8.2, moved from MariaDB's profile to MySQL's grammar) with its retarget in `model/retarget.ts` (deferred from MYF-00), `CONVERT TO CHARACTER SET` column by column with MYF-07's type-change guards (Decision 7.7), unnamed indexes with MySQL's derived names (Decision 8.4, reuses `model/indexes.ts`), `DISCARD | IMPORT TABLESPACE` as a discarded mark and opaque rows (Decision 7.5).
- [ ] `CREATE [UNIQUE | FULLTEXT | SPATIAL] INDEX … [ALGORITHM | LOCK]`; new statement `DROP INDEX name ON t [ALGORITHM | LOCK]`, `DROP INDEX \`PRIMARY\``; both as the matching `ALTER TABLE` actions, with ADR 0010 fact 5's generated-key rules (Decision 7.4).
- [ ] `DROP [TEMPORARY] TABLE [IF EXISTS] … [RESTRICT | CASCADE]` (Decisions 7.2, 9.1, 9.2); `RENAME TABLE` of views and across databases, swaps in one statement (Decision 9.3; reuses PGT-03-6's cross-schema rename candidates).
- [ ] The language service highlights, outlines and completes inside each action (MYF-02's service).

**Acceptance:** the report shows `RENAME TABLE and DROP TABLE` and `CREATE INDEX and DROP INDEX` covered and modelled except their `FULLTEXT`/`SPATIAL` and engine probes (MYT-04, MYT-05) and the ADR 0068 probes; every probe of `ALTER TABLE: columns`, `ALTER TABLE: indexes and constraints` and `ALTER TABLE: options, ALGORITHM and LOCK` parses. A native test per new replay rule compares the catalog with MySQL's.
**Depends on:** MYT-01
**Design:** ADR 0067 Decisions 2.5, 7, 8.2, 8.4, 9; reuses PGT-02 (several actions, `IF EXISTS`, lists).

### MYT-03 — Table properties, temporary tables, `diff` and `generate`

- [ ] Model: the table properties of ADR 0067 Decision 2.1 as `mysql:` keys of `DatabaseTable.options`, absent as the catalog shows (Decision 2.3), canonical values and MySQL's value checks (Decision 2.2); the table comment in core's `comment`. Record the keys and each option's default rule in `libs/mysql/DEVELOPMENT.md` ("Table properties"). `fromDatabaseSchema`, `canonicalDatabaseSchema` and the native catalog snapshot cover each one.
- [ ] `CREATE TABLE` with every table option, `ALTER TABLE` with every table option, `CREATE TABLE … SELECT` with the same effect (Decision 2.6, ADR 0066 Decision 7.6); tablespaces and directories recorded as written (Decision 4.1); `AUTO_INCREMENT = n` with no structural effect.
- [ ] Temporary tables (Decision 2.7): `CREATE TEMPORARY TABLE` on a temporary entry, shadowing of a permanent table of the same name, `DROP TEMPORARY TABLE`, renames, no implicit commit; `ALTER TABLE`, `CREATE INDEX`, `DROP INDEX` stay `UnsupportedTemporaryTable`. Move PostgreSQL's temporary-table logic to core first if MySQL needs the same code (invariant 5).
- [ ] The generated invisible primary key rule, off by default, ready for the operational roadmap's `SET` (Decision 2.8).
- [ ] `generate`: `TableOptionsChanged` lowers to table options in phase 7's `ALTER TABLE`; new tables write their options; `UnsupportedTableOption` only for unknown keys and wrong shapes (Decision 2.4, ADR 0010 amended). Migration fixtures per option, up and down, applied natively.

**Acceptance:** the report shows `CREATE TABLE: table options` and `ALTER TABLE: options, ALGORITHM and LOCK` covered and modelled except the engine probes (MYT-05) and the later-roadmap setups; the `TEMPORARY` forms of `CREATE TABLE` and `RENAME TABLE and DROP TABLE` covered and modelled. The demo's checks show generated migrations unchanged.
**Depends on:** MYT-02
**Design:** ADR 0067 Decisions 2, 4; reuses PGT-03 (`TableOptionsChanged` lowering, `UnsupportedTableOption` narrowing, temporary entries).

### MYT-04 — Column, index and constraint properties; `IgnoredByEngine`

- [ ] Column entries: `VISIBLE | INVISIBLE` (a table keeps a visible column, 4028), `COMMENT` (core `comment`), `COLUMN_FORMAT`, `STORAGE`, `ENGINE_ATTRIBUTE`, `SECONDARY_ENGINE_ATTRIBUTE` as MYT-01 found them kept, `COLLATE` among the attributes. (`SERIAL` and `SERIAL DEFAULT VALUE` are type forms, ADR 0068's.) Invisible columns leave `SELECT *` and an `INSERT` without a column list (amends ADR 0066's star expansion and default column list, as PGT-07 amended ADR 0054's reads).
- [ ] `IgnoredByEngine` (Decision 3): the code, inline `REFERENCES`, `MATCH FULL | PARTIAL` (`MATCH SIMPLE` accepted), `USING HASH` on InnoDB (ADR 0021 Decision 2 amended for MySQL; MariaDB unchanged), and each form MYT-01 found dropped. Add the code to `classify` in `apps/syntax-coverage/src/analyze.ts` and to the report's description of refused by design (ADR 0055 Decision 1.2 amended).
- [ ] `CHECK [NOT] ENFORCED` and `ALTER CHECK | CONSTRAINT … [NOT] ENFORCED` as `notEnforced`; data and fit checks never assume a not-enforced check; enforcing scans (`Scan` with reason `check`) and `generate` writes it with `RowsMayFail` (Decision 8.1; reuses PGT-05's enforcement model and `constraintCosts`).
- [ ] Index properties (Decisions 8.5–8.9): `mysql:invisible` with MySQL's refusals, `mysql:kind` `FULLTEXT` and `SPATIAL`, `mysql:parser` (`ngram` checked, others recorded), comment, `KEY_BLOCK_SIZE`, engine attributes; functional key parts with MySQL's refusals; multi-valued terms (expression from ADR 0068). `generate` writes `ALTER INDEX … VISIBLE | INVISIBLE` in place and other changes as drop and add.

**Acceptance:** the report shows `CREATE TABLE: column definitions`, `CREATE TABLE: constraints and indexes`, `ALTER TABLE: columns` and `ALTER TABLE: indexes and constraints` covered and modelled, except the engine probes (MYT-05) and the ADR 0068 probes; the `IgnoredByEngine` probes counted as refused by design. Data-flow tests cover an invisible column under `SELECT *` and `INSERT`, and a not-enforced check.
**Depends on:** MYT-03
**Design:** ADR 0067 Decisions 2, 3, 8; reuses PGT-04, PGT-05 and PGT-06.

### MYT-05 — Storage engines in replay and data flows

- [ ] `mysql:engine` (absent for InnoDB) with the pinned server's enabled engines checked (Decisions 1.5, 4.3); per-engine refusals of Decision 5.2, each confirmed natively.
- [ ] Non-transactional engines: a rollback does not undo their writes, and a failed write may leave rows written (Decision 5.3). If this needs a core flow property, return rescope with the smallest change.
- [ ] BLACKHOLE (no rows kept), ARCHIVE (insert and read only), MEMORY (`HASH` indexes, `mysql:using` per Decision 5.6), MERGE (`UNION` read as a union, per-table `UPDATE` and `DELETE`, `INSERT_METHOD`, checked at use; Decision 5.4). Move PostgreSQL's union read and per-table write lowering to core first (invariant 5).
- [ ] Engine changes in `ALTER TABLE` (Decision 5.5): conversions with MySQL's index type changes and refusals; `generate` writes them, with `TableDataLoss` and the drop guard for BLACKHOLE and `RowsMayFail` where rows may be refused; ordering around foreign keys (Decision 10.1).
- [ ] Foreign keys on engines without them are `IgnoredByEngine` (Decision 3.1).

**Acceptance:** the report's engine probes in `CREATE TABLE: table options`, `ALTER TABLE: options, ALGORITHM and LOCK` and `CREATE TABLE: constraints and indexes` are covered and modelled. Differential tests compare what a statement on a MERGE, BLACKHOLE and MyISAM table leaves with MySQL's, including after `ROLLBACK`. Migration fixtures that change an engine apply natively up and down.
**Depends on:** MYT-03, MYT-04
**Design:** ADR 0067 Decision 5; reuses PGT-07's union reads and per-table writes.

### MYT-06 — Partitioning and partition actions

- [ ] `PARTITION BY RANGE | LIST [COLUMNS] | [LINEAR] HASH | [LINEAR] KEY [ALGORITHM = n]`, `PARTITIONS n`, `SUBPARTITION BY … SUBPARTITIONS n`, explicit partitions and subpartitions with their options and comments; the `mysql:partitioning` option recorded in `libs/mysql/DEVELOPMENT.md`, bounds as `PARTITION_DESCRIPTION` prints them (Decision 6.2).
- [ ] MySQL's checks (Decision 6.3): unique keys and the partitioning columns, no foreign keys, no `FULLTEXT` or `SPATIAL`, allowed expressions, increasing ranges, unique list values and names, subpartition rules, column changes that touch the partitioning. Reuses PGT-08's bound-check structure where it fits.
- [ ] Writes: one flow with the partitioning as an `OpaqueCondition` rows must meet (Decision 6.4). The partition selection probes of ADR 0066 Decision 3.5 replay.
- [ ] `ALTER TABLE` partition actions (Decision 6.5): `PARTITION BY`, `REMOVE PARTITIONING`, `ADD`, `DROP`, `TRUNCATE`, `COALESCE`, `REORGANIZE`, `EXCHANGE … WITH | WITHOUT VALIDATION`, `DISCARD | IMPORT PARTITION … TABLESPACE`, and the maintenance actions with no structural effect; their flows and costs.
- [ ] `generate` (Decision 6.6): `PARTITION BY`, `REMOVE PARTITIONING`, `ADD` and `COALESCE PARTITION` for counts, `REORGANIZE PARTITION` for changed, renamed or removed partitions, never `DROP PARTITION`; `RowsMayFail` where rows may fit no partition. Migration fixtures that partition, repartition and unpartition a table, applied natively up and down.

**Acceptance:** the report shows `CREATE TABLE: partitioning` and `ALTER TABLE: partitions` covered and modelled, except the ADR 0068 expression probes; the queries roadmap's partition selection probes modelled. A native test per bound refusal.
**Depends on:** MYT-03, MYT-04
**Design:** ADR 0067 Decision 6; reuses PGT-08's checks and cost items.

### MYT-07 — `CREATE TABLE … LIKE`

- [ ] `CREATE [TEMPORARY] TABLE [IF NOT EXISTS] t LIKE s` and `(LIKE s)`: the copy MySQL 8.4 makes (Decision 11.1), checked natively against the catalog for a source with every property kind of MYT-03 to MYT-06.
- [ ] `schemaDependencies` needs the source (Decision 10.4).

**Acceptance:** the report shows `CREATE TABLE` covered and modelled except the later-roadmap probes.
**Depends on:** MYT-04, MYT-05, MYT-06
**Design:** ADR 0067 Decision 11.1; reuses PGT-09's copy structure.

### MYT-08 — `inspect`, fingerprint, `extract`, allowlist, session

- [ ] `inspect` reads every property ADR 0067 models (Decision 10.2), and the refusals of non-InnoDB tables, partitioned tables and `FULLTEXT` and `SPATIAL` indexes go; the canonical form and the fingerprint (`catalog.ts`) cover them. Native round trips: replayed model equals inspected model for a fixture per property kind.
- [ ] `extract` (MYF-11) writes the new properties, one part per table (ADR 0062 Decision 5.1); `schemaDependencies` gains the needs of Decision 10.4 (merge `UNION` tables, `EXCHANGE`, `DROP INDEX`, renames).
- [ ] Allowlist (Decision 10.3): `CREATE INDEX`, `DROP INDEX`, temporary tables (dropped within the transaction group that creates them, ADR 0072 Decision 18.4), `LIKE`; refuse `DISCARD | IMPORT [PARTITION …] TABLESPACE` naming the statement, moving the driver to read statements with `@uncutsql/mysql` first if it still reads leading words.
- [ ] Session: `sql_generate_invisible_primary_key = OFF`, read back, refused at connect when it cannot be set (Decision 2.8).
- [ ] README: the known limits (server defaults of Decision 4.2, unchecked tablespaces, `ALGORITHM` and `LOCK` not predicted, MEMORY restarts).

**Acceptance:** a database with MyISAM, MEMORY, MERGE and partitioned tables, invisible columns and full-text indexes is inspected, extracted and read back with an empty diff, natively; a migration with `CREATE INDEX`, `DROP INDEX` and a temporary table applies; `DISCARD TABLESPACE` is refused before any statement runs.
**Depends on:** MYT-03, MYT-04, MYT-05, MYT-06, MYT-07
**Design:** ADR 0067 Decisions 2.8, 7.5, 10; ADR 0046 Decision 2.1; reuses PGT-08-9 and PGT-10-2.

### MYT-09 — Rejection probes, 100%, documentation and release

- [ ] MySQL rejection probes for these sections where a rule is easy to get too loose: clause order (`PARTITION BY` after the options, `LIKE` with other elements), standalone partition actions combined with others, `IF EXISTS` in `ALTER TABLE` and on indexes, `SET DEFAULT` on InnoDB, `ENGINE = FEDERATED`, `USING RTREE` without `SPATIAL`, a trailing comma in an action list, reserved words as names. Checked with `--native`, in the MySQL catalog.
- [ ] The eleven sections read 100% parsed and 100% modelled (refused by design included), except the probes listed in Goal and scope; no rejection probe is accepted.
- [ ] `pnpm bench:dialects` is within the MYT-01 budget.
- [ ] MariaDB's tests and native tests pass; its hooks keep inline `REFERENCES`, `USING HASH` and `IF EXISTS` as they are.
- [ ] `libs/mysql/README.md` covers tables, engines, partitioning, invisible columns, full-text indexes and the forms refused with `IgnoredByEngine`, with "not yet" for what later roadmaps add; `libs/mysql/DEVELOPMENT.md`, `libs/mysql-driver/DEVELOPMENT.md` and `libs/core/DEVELOPMENT.md` match; the root README's report figures are current.
- [ ] Changesets for each changed package; the MySQL dialect and driver changesets are `major`, with a `Breaking:` line per concern (AST, model keys, `UnsupportedTableOption`, `USING HASH` and inline `REFERENCES` now replay refusals, driver allowlist).

**Acceptance:** `pnpm verify` passes; the sections of this roadmap read 100% parsed and 100% modelled in the MySQL report, with the listed exceptions.
**Depends on:** MYT-02, MYT-03, MYT-04, MYT-05, MYT-06, MYT-07, MYT-08
**Design:** ADR 0053, ADR 0055, ADR 0067; reuses PGT-10.

## Later, out of scope

- `ALTER TABLE`, `CREATE INDEX` and `DROP INDEX` on temporary tables, which stay `UnsupportedTemporaryTable`.
- `generate` writing `ALGORITHM` and `LOCK` (for example `ALGORITHM = INSTANT, LOCK = NONE` to fail rather than block), as a project setting (ADR 0067 Open question 3).
- Predicting in replay whether MySQL can honour a requested `ALGORITHM` or `LOCK`.
- Types and expressions roadmap (ADR 0068): `SERIAL` and `SERIAL DEFAULT VALUE`, spatial types and `SRID` (unblocks the `SPATIAL` probes), the expressions of multi-valued key parts, JSON operators in key parts, `EXTRACT` in partitioning expressions, typed literal defaults.
- Schema objects roadmap (ADR 0069): triggers, and their refusal when a table moves across databases.
- Server objects roadmap (ADR 0070): checks of tablespaces, parser plugins and secondary engines; the setups that create them.
- Operational roadmap (ADR 0072): `SET` of `sql_generate_invisible_primary_key`, `sql_require_primary_key`, `foreign_key_checks`, `default_storage_engine`, using this roadmap's rules; a driver path for `DISCARD` and `IMPORT TABLESPACE`; whether the driver runs `ANALYZE`, `CHECK`, `OPTIMIZE`, `REBUILD` and `REPAIR PARTITION`, aligned with `Table maintenance`.
- A server configured with other defaults than ADR 0067 Decision 4.2's.
- Experimental dialects; MariaDB-specific table forms.
