# PostgreSQL tables roadmap

## Goal and scope

The PostgreSQL dialect parses 29.5% of PostgreSQL 18's grammar and models 23.9% ([syntax coverage report](../syntax-coverage/postgresql.md)). Tables are what schemas are made of, and the [corpus report](../postgresql-corpus-report.md) shows their forms blocking real schemas: several `ALTER TABLE` actions in one statement, `PARTITION BY`, `ATTACH PARTITION`, `ALTER TABLE … SET`, `ENABLE ROW LEVEL SECURITY`, `EXCLUDE`, `UNLOGGED`, `SET STATISTICS`, `SET STORAGE`, `ALTER TABLE IF EXISTS`.

This roadmap brings these report sections to 100% parsed and 100% modelled, as [ADR 0056](../adr/0056-postgresql-tables.md) decides and [ADR 0055 Decision 3.4](../adr/0055-model-coverage.md#decision-3--where-it-is-reported) measures: `CREATE TABLE`, `CREATE TABLE: column constraints`, `CREATE TABLE: table constraints`, `ALTER TABLE: forms`, `ALTER TABLE: columns`, `ALTER TABLE: constraints`, `ALTER TABLE: triggers, rules and row security`, `ALTER TABLE: storage and ownership`, `ALTER TABLE: partitions`, `DROP TABLE`, `CREATE INDEX` and `ALTER INDEX and DROP INDEX` (209 forms and 476 probes; 54 forms covered, 19 partial and 165 probes parsed today; the report goes to about 37% parsed and about 31% modelled). It also makes the `INHERITS` setup replay, which blocks 18 probes of `Query: FROM items`, `UPDATE`, `DELETE`, `MERGE` and `TRUNCATE` today (ADR 0055 Decision 1.4). It is the third step of [ADR 0053 Decision 7](../adr/0053-full-grammar-and-statement-outcomes.md#decision-7--order-of-the-work).

Probes whose setup belongs to a later roadmap stay blocked by setup and are owned by that roadmap (ADR 0056 Decision 11.3):

- `CREATE TYPE … AS (…)` (types and expressions): the 11 probes of `CREATE TABLE … OF type_name` (three forms), `ALTER TABLE … OF` and `ALTER TABLE … NOT OF`.
- `CREATE RULE` (schema objects): the 4 probes of `ENABLE` and `DISABLE RULE`.
- `CREATE ROLE cov_rel_owner` (roles and privileges): the 10 probes of `ALTER TABLE … OWNER TO`, `ALTER TABLE ALL IN TABLESPACE` and `ALTER INDEX ALL IN TABLESPACE`.

Decided 2026-12-12 (Claude, under the user's delegation for the PostgreSQL roadmaps; open to the user's review):

- **Everything is modelled.** Each form is checked in replay, compared by `diff`, written by `generate`, and lowered in the data-flow model where it changes what data statements read or write. Only typed tables and rules, which need objects of later roadmaps, are `NotModelledYet` (ADR 0056 Decision 11).
- **Every structural property is in the schema model.** `generate` writes a property only when it differs from PostgreSQL's default (ADR 0056 Decision 2).
- **Cluster and catalog names are recorded as written.** Tablespaces, roles and table access methods are not checked until the roles and catalog objects roadmaps decide (ADR 0056 Decision 3).
- **`DETACH PARTITION … CONCURRENTLY` and `FINALIZE` are modelled; the driver refuses both** until the operational roadmap. `CONCURRENTLY` requires execution outside a transaction block. `FINALIZE` requires a pending detach that replay cannot check (ADR 0056 Decision 5.6).

## Architectural invariants

1. **The engine is the reference.** A form is in scope when PostgreSQL 18 accepts and runs it. The syntax coverage catalog lists the forms; a probe added to it is checked on the engine first (`pnpm coverage:syntax --native`). Refusals mirror PostgreSQL's, with its messages.
2. **Typed and canonical.** Every form parses to a typed AST node whose codec encodes it back canonically. No generic fallback reads an unknown statement, action or clause as tokens.
3. **Never ignored, sound before exact.** Every parsed statement gets its ADR 0053 class and its effect in replay, `diff`, `generate` and the data-flow model. A property the model does not hold is never dropped silently; a check never assumes a constraint holds when it may not (ADR 0056 Decision 8).
4. **One snapshot per statement.** The flows of a statement on a parent or a partitioned table read the state before it (ADR 0054 Decision 2).
5. **One language.** No statement is refused because of the file it is in (ADR 0036 Decision 2.1).
6. **Generated migrations unchanged.** For schemas that use none of the new forms, generator output stays byte-identical; the demo's checks show it. A property equal to PostgreSQL's default is absent from the model.
7. **The report is current.** A change to what parses or what replay models regenerates `docs/syntax-coverage/postgresql.md` in the same task; `pnpm coverage:syntax --check` fails otherwise.
8. **Parser speed has a budget,** set at PGT-01 from `pnpm bench:dialects` and checked at PGT-10.
9. **No backward compatibility.** A changed message, AST shape, model key or flow contract replaces the old one.
10. **Catalogs are not bent to the measure.** A setup may be rewritten only to an equivalent the engine still runs (checked with `--native`); a probe is never removed or simplified to make it parse or model.

## Milestones

| ID     | Owner               | Depends on     | Deliverable                                                    | Relative effort | Status         |
| ------ | ------------------- | -------------- | -------------------------------------------------------------- | --------------- | -------------- |
| PGT-01 | Docs                | —              | ADR 0056 accepted, speed budget                                | Low             | ✅ Done        |
| PGT-02 | PostgreSQL          | PGT-01         | `ALTER TABLE` statements, `IF EXISTS`, drops and `CASCADE`     | Medium–high     | ✅ Done        |
| PGT-03 | Core / PostgreSQL   | PGT-02         | Table properties in the model, `diff` and `generate`           | High            | ✅ Done        |
| PGT-04 | PostgreSQL          | PGT-03         | Column properties, identity options, triggers and row security | Medium          | ✅ Done        |
| PGT-05 | PostgreSQL          | PGT-02, PGT-03 | Constraints: validity, enforcement, `EXCLUDE`, temporal keys   | High            | ✅ Done        |
| PGT-06 | PostgreSQL          | PGT-03         | Indexes and `ALTER INDEX`                                      | Medium          | ✅ Done        |
| PGT-07 | PostgreSQL          | PGT-04, PGT-05 | Inheritance                                                    | High            | ✅ Done        |
| PGT-08 | PostgreSQL / driver | PGT-06, PGT-07 | Partitions and partitioned indexes                             | High            | 🚧 In progress |
| PGT-09 | PostgreSQL          | PGT-04..06     | `LIKE` and typed tables                                        | Medium          | ✅ Done        |
| PGT-10 | Harness / all       | PGT-02..09     | Rejection probes, 100%, documentation, release                 | Medium          | ⏳ Pending     |

```mermaid
flowchart TD
    T1[PGT-01 ADR 0056] --> T2[PGT-02 ALTER TABLE, drops]
    T2 --> T3[PGT-03 Table properties]
    T3 --> T4[PGT-04 Column properties, triggers]
    T2 & T3 --> T5[PGT-05 Constraints]
    T3 --> T6[PGT-06 Indexes]
    T4 & T5 --> T7[PGT-07 Inheritance]
    T6 & T7 --> T8[PGT-08 Partitions]
    T4 & T5 & T6 --> T9[PGT-09 LIKE, typed tables]
    T8 & T9 --> T10[PGT-10 Rejection probes, 100%, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class T1,T2,T3,T4,T5,T6,T7,T9 done
    class T8 active
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### PGT-01 — ADR 0056 accepted, speed budget

Status: ADR 0056 accepted 2026-12-12; baseline at 235e9cdf and speed budget (at most 1.25×, checked at PGT-10) in `libs/postgresql/DEVELOPMENT.md`. Settled in ADR 0056: FINALIZE justification (D5.6), partition parent move (D6.2/6.4), internal-trigger policy and `UnreproducibleTriggerState` (D8.4, extended to deferrable `UNIQUE`/`PRIMARY KEY`/`EXCLUDE` recheck triggers, open to the user's review), no `SYSTEM` selector.

- [x] Check ADR 0056 against the code: the `CREATE TABLE`, `ALTER TABLE`, `DROP` and `CREATE INDEX` codecs and their named rejections, `DatabaseTable.options` and `TableOptionsChanged` in core, `UnsupportedTableOption` in `migration/lower.ts`, the drop dependents of `model/alterations.ts`, temporary tables (`model/temporary-tables.ts`), the data-flow uses of constraints and triggers (`model/data-flow.ts`, `model/data-flow-costs.ts`), the driver allowlist. Correct the "Code this relies on" section where it is wrong.
- [x] Confirm that `UnsupportedTableOption` fits the changes PostgreSQL cannot make in place (Decision 6.4).
- [x] Complete the list of refusals ADR 0056 mirrors from PostgreSQL, each with the existing code it uses and PostgreSQL's SQLSTATE. A refusal no existing code fits returns rescope.
- [x] Confirm the blocked-probe counts for composite types, rules and roles in Goal and scope against the report.
- [x] Confirm ADR number 0056 is free on fetched `origin/main` and `origin/roadmap/*` refs.
- [x] If a finding contradicts a decision, return rescope.
- [x] Mark ADR 0056 **Accepted** with the date, linking this roadmap.
- [x] Record `pnpm bench:dialects` for PostgreSQL and set the speed budget in `libs/postgresql/DEVELOPMENT.md`, as the PostgreSQL queries roadmap did (synthetic `parse` and `languageService.analyze` medians, sum of the fixtures' `parse` medians; both commits measured in one session at PGT-10, at most 25% higher).
- [x] Notes left by the model coverage roadmap review (ADR 0055): cache the setup-alone replay per form in `apps/syntax-coverage/src/analyze.ts` (`modelOf` caches only a failed setup today; the report run is at 2.6 s of its 3 s budget and this roadmap makes many more probes parse); in `libs/core/src/replay-probe.ts`, keep in one-document mode only the flows of statements at or after the setup's statement count and document the document index of `ProbeReplay.flows`; in `libs/sqlite/src/result-columns.ts` `uniqueNames`, match SQLite's `ColumnsFromExprList` suffix stripping (trailing `:` and `:digits` at any index ≥ 0) with a native comparison case in `libs/sqlite/tests/create-table-as.test.ts`; in `apps/syntax-coverage/DEVELOPMENT.md`, move the rejection-probes bullet back into the Method list. Status (PGT-01-1-c): the `uniqueNames` item is done, with the native case and a patch changeset; the other three are done (commit `f0cb6180`).

**Acceptance:** ADR 0056 is Accepted, cites existing paths and records the settled questions; the baseline and budget are recorded.
**Depends on:** —
**Design:** ADR 0056, this roadmap's invariants.

### PGT-02 — `ALTER TABLE` statements, `IF EXISTS`, drops and `CASCADE`

- [x] Several actions in one `ALTER TABLE`, applied in order to one structure, all or none (ADR 0056 Decision 7.1). The language service highlights, outlines and completes inside each action.
- [x] `ALTER TABLE IF EXISTS`, `ALTER TABLE ONLY`, `ONLY (name)`, `name *`, also with `RENAME COLUMN`, `RENAME CONSTRAINT` and `RENAME TO`. `ONLY` and `*` name the table; descendants come at PGT-07.
- [x] `ADD COLUMN IF NOT EXISTS` (`IgnoredIfNotExists` over a different column), `DROP COLUMN IF EXISTS`, `DROP CONSTRAINT IF EXISTS`, `DROP EXPRESSION IF EXISTS`, `DROP IDENTITY IF EXISTS`, `SET DATA TYPE` spelling, `TYPE … COLLATE … USING` together (Decision 7.2).
- [x] `DROP TABLE IF EXISTS`, `CASCADE`, `RESTRICT`; `DROP INDEX` of several indexes, `IF EXISTS`, `CONCURRENTLY IF EXISTS`, `CASCADE`, `RESTRICT`; `ALTER TABLE … DROP COLUMN` and `DROP CONSTRAINT` with `CASCADE` or `RESTRICT`. `CASCADE` drops the dependents the model knows, recursively; without it a dependent refuses with `DependentObject`, as today (Decision 9).
- [x] Data flow: a dropped dependent view or foreign key changes nothing in flows; `TableDropped` for each table a `CASCADE` drops.

**Acceptance:** the coverage report shows `DROP TABLE` covered and modelled; `ALTER TABLE: forms` covered and modelled except the three probes that set a statistics target or a storage parameter (PGT-03, PGT-04); the `DROP INDEX` forms of `ALTER INDEX and DROP INDEX`, and the `IF EXISTS`, `RESTRICT` and `CASCADE` probes of `ALTER TABLE: columns` and `ALTER TABLE: constraints` covered and modelled. A native test per `CASCADE` dependent kind compares the remaining catalog with PostgreSQL's.
**Depends on:** PGT-01
**Design:** ADR 0056 Decisions 7 and 9; ADR 0036 Decision 3.
**Status:** PGT-02-1 to PGT-02-3 done: several actions replay all or none in PostgreSQL's pass order, with `IF EXISTS`, `ONLY (name)`, `name *` and action-level `IF [NOT] EXISTS` ([DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#alter-table-statements-adr-0056-decision-7-pgt-02)).
PGT-02-4 and PGT-02-5 done: drops with `IF EXISTS`, `DROP INDEX` lists, `RESTRICT`, and recursive `CASCADE` of the dependents the model knows ([DEVELOPMENT.md](../../libs/postgresql/DEVELOPMENT.md#drops-if-exists-lists-restrict-and-cascade-adr-0056-decision-9-pgt-02)); PGT-02-6 done: `IF EXISTS` does not skip external tables, and `ADD COLUMN IF NOT EXISTS` after a same-name `DROP COLUMN` adds the column.

### PGT-03 — Table properties in the model, `diff` and `generate`

- [x] Model: the table properties of ADR 0056 Decision 2.1 as `postgresql:` keys of `DatabaseTable.options`, defaults absent (Decision 2.3), canonical values (Decision 2.2). `fromDatabaseSchema`, `canonicalDatabaseSchema` and the native catalog snapshot (`tests/native/catalog.ts`) cover each one.
- [x] `CREATE [UNLOGGED] TABLE … USING method`, `WITH (…)`, `WITHOUT OIDS`, `TABLESPACE`, every trailing clause together; `CREATE TABLE … AS` and `SELECT … INTO` take the same effect (Decision 2.6).
- [x] `ALTER TABLE … SET LOGGED | UNLOGGED`, `SET ACCESS METHOD`, `SET TABLESPACE`, `SET (…)`, `RESET (…)`, `SET WITHOUT OIDS`, `CLUSTER ON`, `SET WITHOUT CLUSTER`, `REPLICA IDENTITY`, `OWNER TO`, `SET SCHEMA`, `ALTER TABLE ALL IN TABLESPACE … [OWNED BY …] SET TABLESPACE [NOWAIT]` (Decision 3).
- [x] Temporary tables: `GLOBAL` and `LOCAL`, `ON COMMIT PRESERVE ROWS | DELETE ROWS` on the temporary entry; `ON COMMIT DELETE ROWS` empties the table at `COMMIT` in the data-flow model (Decision 2.7).
- [x] `generate`: `TableOptionsChanged` lowers to the `ALTER TABLE` actions; a new table writes its properties in `CREATE TABLE`. `UnsupportedTableOption` is kept for Decision 6.4 only, its message reworded. Migration fixtures for each property, up and down, applied natively.

Status: done; acceptance holds against the regenerated report. PGT-03-1 recorded the decisions in ADR 0056 and the property keys in `libs/postgresql/DEVELOPMENT.md` ("Table properties"). PGT-03-2 reads the `CREATE TABLE` / `CREATE TABLE … AS` properties; PGT-03-3 temporary tables and `ON COMMIT` (`COMMIT` truncates `DELETE ROWS` tables); PGT-03-4 the table-level storage `ALTER TABLE` actions; PGT-03-5 `OWNER TO`, clustering, replica identity and `ALL IN TABLESPACE` ("Owner, clustering, replica identity"); PGT-03-6 `SET SCHEMA` and cross-schema renames: owned sequences pair (PGT-03-6-b), rename maps carry the target identity (PGT-03-6-c), lowered to `SET SCHEMA` then `RENAME TO` (PGT-03-6-d, fixture `rename-table-schema`); PGT-03-7 the `generate` lowering, `UnsupportedTableOption` names an unknown key ("Generate (PGT-03-7)"); PGT-03-8 writes `CLUSTER ON` / `REPLICA IDENTITY USING INDEX` back after an index rebuild (fixture `table-properties-index-rebuild`).

**Acceptance:** the coverage report shows `ALTER TABLE: storage and ownership` covered and modelled except `INHERIT`, `NO INHERIT` (PGT-07), `OF`, `NOT OF` (PGT-09) and the role-setup probes (later roadmaps); the `CREATE TABLE` forms `CREATE UNLOGGED TABLE`, `CREATE TEMPORARY TABLE`, `USING`, `WITH`, `WITHOUT OIDS`, `ON COMMIT`, `TABLESPACE` covered and modelled, and `with every trailing clause` except its `INHERITS` probe (PGT-07). The demo's checks show generated migrations unchanged.
**Depends on:** PGT-02
**Design:** ADR 0056 Decisions 2 and 3.

### PGT-04 — Column properties, identity options, triggers and row security

- [x] Column `STORAGE`, `COMPRESSION` in `CREATE TABLE` and `ADD COLUMN`; `ALTER COLUMN … SET STORAGE`, `SET COMPRESSION`, `SET STATISTICS`, `SET (…)`, `RESET (…)`, as column entries next to `Collate`; the type's default storage from a table checked against `pg_type` natively (Decision 2).
- [x] Identity: `SEQUENCE NAME`, `LOGGED`, `UNLOGGED` in identity options; several identity options in one `ALTER COLUMN`; `RESTART [WITH]` with no structural effect (Decision 2.5).
- [x] Model named user triggers and the `ALL` and `USER` selectors (no `SYSTEM` selector). Track each foreign key's check side (referencing table) and action side (referenced table) with its own enabled state, and each deferrable `UNIQUE`, `PRIMARY KEY` and `EXCLUDE` constraint's recheck trigger state, for fit checks and side writes. Generate static `TRIGGER ALL` around foreign keys and deferrable keys, then `USER` or user triggers by name. Use `UnreproducibleTriggerState` in replay for a named internal constraint trigger and in diff for states static SQL cannot reproduce (Decision 8.4).
- [x] `ENABLE | DISABLE ROW LEVEL SECURITY`, `[NO] FORCE ROW LEVEL SECURITY` as table properties.
- [x] `ENABLE [REPLICA | ALWAYS] RULE`, `DISABLE RULE` parse; replay refuses them with `NotModelledYet` (Decision 11.2).

Status (closed): PGT-04-1 recorded ADR 0056 Decisions 2.9 and 8.4; PGT-04-8 corrected 2.9 (an identity sequence stays in its table's schema, persistence in `sequencePersistence`).
PGT-04-2 and PGT-04-3 model and generate the column properties ([record](../../libs/postgresql/DEVELOPMENT.md#column-properties-adr-0056-decision-2-pgt-04)).
PGT-04-4, PGT-04-9, PGT-04-10, PGT-04-11 and PGT-04-12 model and generate the identity options, `ALTER SEQUENCE … SET LOGGED | UNLOGGED | SET SCHEMA` and sequence persistence, the driver reading identity sequence persistence ([record](../../libs/postgresql/DEVELOPMENT.md#identity-options-adr-0056-decisions-25-and-29-pgt-04)).
PGT-04-5 adds the row security properties and parses the rule actions, refused with `NotModelledYet` ([record](../../libs/postgresql/DEVELOPMENT.md#table-properties-adr-0056-decisions-2-and-3-pgt-03)).
PGT-04-6 and PGT-04-7 model, feed to the data flow and generate trigger states ([record](../../libs/postgresql/DEVELOPMENT.md#trigger-states-adr-0056-decision-84-pgt-04)).
The acceptance holds against the regenerated report, the rule probes being the expected gaps.

**Acceptance:** the coverage report shows `ALTER TABLE: columns`, `ALTER TABLE: forms` and `ALTER TABLE: triggers, rules and row security` covered and modelled, except the rule probes (schema objects roadmap); the `STORAGE` and `COMPRESSION` forms of `CREATE TABLE` and the identity forms of `CREATE TABLE: column constraints` covered and modelled. Data-flow tests cover a disabled trigger and `DISABLE TRIGGER ALL`.
**Depends on:** PGT-03
**Design:** ADR 0056 Decisions 2, 8.4 and 11.2.

### PGT-05 — Constraints: validity, enforcement, `EXCLUDE`, temporal keys

- [x] PGT-05-1: the six range types, the six multirange types and `tsvector` are built-in column types (ADR 0056 settled question 1): labelled text domain of any content (`anything`), `string` in codegen, storage `EXTENDED`; no casts between them, so a retype needs `USING`. The coverage report lists them as covered and modelled.
- [x] `NOT VALID` on `ADD CHECK`, `FOREIGN KEY` and `NOT NULL`; `VALIDATE CONSTRAINT`; `[NOT] ENFORCED` on column and table constraints; `ALTER CONSTRAINT … [NOT] DEFERRABLE`, `INITIALLY`, `[NOT] ENFORCED`, `[NO] INHERIT`. Recorded as constraint properties; `generate` writes them (Decision 2.4). PGT-05-8 done: validity, foreign key enforcement and deferrability, and NOT NULL `NO INHERIT` change in place ([record](../../libs/postgresql/DEVELOPMENT.md#constraint-validity-enforcement-and-inheritability-adr-0056-decisions-24-and-8-pgt-05)).
- [x] Data and fit checks never assume a `NOT VALID` or `NOT ENFORCED` constraint holds for existing rows; a `NOT ENFORCED` foreign key adds no side write; cost preview gives no scan for `NOT VALID` and a scan for `VALIDATE` (Decision 8). PGT-05-3 done: reads no longer assume a not valid NOT NULL, a NOT ENFORCED key adds no side write, VALIDATE and ENFORCED scan ([record](../../libs/postgresql/DEVELOPMENT.md#constraint-validity-enforcement-and-inheritability-adr-0056-decisions-24-and-8-pgt-05)).
- [x] Table-level `NOT NULL column`, named, with `NO INHERIT`; `CHECK … NO INHERIT` (recorded; inheritance effect at PGT-07).
- [x] Index parameters of `UNIQUE`, `PRIMARY KEY` and `EXCLUDE`: `INCLUDE`, `WITH (…)`, `USING INDEX TABLESPACE`, at column and table level. PGT-05-4 done for `UNIQUE` and `PRIMARY KEY`: parsed, modelled as `include`, `parameters` and `tablespace`, replayed and written inline ([record](../../libs/postgresql/DEVELOPMENT.md#constraint-index-parameters-adr-0056-decision-21-pgt-05)); `EXCLUDE` follows its own item.
- [x] `EXCLUDE [USING method] (element WITH operator, …)` with expressions, `COLLATE`, operator classes and their parameters, `ASC | DESC`, `NULLS FIRST | LAST`, index parameters, `WHERE`, deferrability. PGT-05-5 done: parsed, modelled as kind `Exclude`, replayed, written back inline, `ALTER INDEX` for property changes, checked against `pg_constraint` on PostgreSQL 18.7 ([record](../../libs/postgresql/DEVELOPMENT.md#exclude-constraints-adr-0056-decision-33-pgt-05-5)); operators are recorded as written.
- [x] `WITHOUT OVERLAPS` in `UNIQUE` and `PRIMARY KEY`; `PERIOD` foreign keys; `ON DELETE SET NULL (…)` and `SET DEFAULT (…)` with a column list, also in the data-flow side writes. Scope follows ADR 0056 settled question 1. PGT-05-6 done: parsed, modelled, replayed with PostgreSQL 18.7's refusals, written back inline, `onDeleteColumns` in the side writes ([record](../../libs/postgresql/DEVELOPMENT.md#temporal-keys-period-foreign-keys-and-on-delete-column-lists-adr-0056-decision-21-pgt-05-6)).
- [x] `ADD UNIQUE | PRIMARY KEY USING INDEX` with deferrability (Decision 10.3). PGT-05-7 done: typed action, the index becomes the constraint (renamed, properties and cluster/replica identity follow), PostgreSQL 18.7's refusals, no scan but NOT NULL for a primary key ([record](../../libs/postgresql/DEVELOPMENT.md#add-unique--primary-key-using-index-adr-0056-decision-103-pgt-05-7)).

Status: PGT-05-2 done (constraint properties parsed, replayed, modelled, written back). Closed: table constraints and `ALTER TABLE: constraints` 100% covered; column constraints 98.8%, the one gap being the `LOGGED`/`UNLOGGED` identity-option probe owned by PGT-04.

**Acceptance:** the coverage report shows `CREATE TABLE: column constraints`, `CREATE TABLE: table constraints` and `ALTER TABLE: constraints` covered and modelled (the range-type probes as ADR 0056 settled question 1 settles). Fit and data-flow tests cover a `NOT VALID` `NOT NULL`, a `NOT ENFORCED` foreign key with `ON DELETE CASCADE`, and `VALIDATE`.
**Depends on:** PGT-02, PGT-03
**Design:** ADR 0056 Decisions 2, 8 and 10.3.

### PGT-06 — Indexes and `ALTER INDEX`

- [x] Unnamed indexes, named as PostgreSQL derives them, collisions included (Decision 10.2).
- [x] `NULLS [NOT] DISTINCT`, operator class parameters, `WITH (…)`, `TABLESPACE`, every clause together, as `postgresql:` index options.
- [x] `ALTER INDEX [IF EXISTS] … RENAME TO`, `SET TABLESPACE`, `SET (…)`, `RESET (…)`, `ALTER [COLUMN] n SET STATISTICS` (expression columns only, as PostgreSQL requires), `[NO] DEPENDS ON EXTENSION` (Decision 3.4), `ALTER INDEX ALL IN TABLESPACE … [OWNED BY …] SET TABLESPACE [NOWAIT]`.
- [x] `generate` writes the changed index properties with `ALTER INDEX`; migration fixtures applied natively.

Status: done. PGT-06-1: unnamed indexes take PostgreSQL's derived name, collision suffixes included; `NULLS [NOT] DISTINCT` is `postgresql:nullsNotDistinct` ([record](../../libs/postgresql/DEVELOPMENT.md#indexes-adr-0056-decisions-2-3-and-102-pgt-06)). PGT-06-2: `WITH (…)`, `TABLESPACE` and operator class parameters are `postgresql:parameters`, `postgresql:tablespace` and term key `opclassParameters` (same record). PGT-06-3: `ALTER INDEX` typed, replayed and written back, with `postgresql:statistics` and `postgresql:dependsOn` ([record](../../libs/postgresql/DEVELOPMENT.md#alter-index-adr-0056-decisions-2-3-and-34-pgt-06-3)). PGT-06-4: `generate` writes changed index and key-index properties as `ALTER INDEX` without a rebuild (first record). PGT-06-5: a retype that rebuilds an index restores its statistics targets and extension dependencies. Acceptance met in the regenerated report.

**Acceptance:** the coverage report shows `CREATE INDEX` covered and modelled except `ON ONLY` (PGT-08) and the setups ADR 0056 settled question 1 settles; `ALTER INDEX and DROP INDEX` covered and modelled except `ATTACH PARTITION` (PGT-08) and the role-setup probes.
**Depends on:** PGT-03
**Design:** ADR 0056 Decisions 2, 3 and 10.2.

### PGT-07 — Inheritance

- [x] `CREATE TABLE … INHERITS (…)`, `ALTER TABLE … INHERIT`, `NO INHERIT`: merged columns with local and inherited marks, inherited `CHECK` and `NOT NULL` (not `NO INHERIT` ones), PostgreSQL's merge refusals (Decision 4.1).
- [x] `ALTER TABLE` on a parent recurses to descendants unless `ONLY`, action by action; refusals for `ONLY` where PostgreSQL requires recursion and for changes to inherited columns of a child (Decision 4.2).
- [x] Name resolution and reads: a parent without `ONLY` reads every descendant, in queries, views and data statements; data-flow sources as a `UNION ALL` (Decision 4.3; ADR 0054 Decision 3.2 amended).
- [x] Writes: `UPDATE`, `DELETE`, `TRUNCATE` and `MERGE` on a parent without `ONLY` give one flow per table; `INSERT` writes the parent only (Decision 4.4; ADR 0054 Decision 5.4 amended).
- [x] `DROP TABLE` of a parent needs `CASCADE` (Decision 4.5).
- [x] `diff` and `generate`: new children with `INHERITS`, `NO INHERIT` and `INHERIT` for changed parents, inherited changes written on the parent only (Decision 6). Codegen sees children with their merged columns.

Status: done. PGT-07-1 recorded ADR 0056 Decisions 4.6, 4.7 and 6.7; PGT-07-2 parse, replay with merge, model, write-back and parent `DROP`; PGT-07-3 recursive `ALTER TABLE` with `ONLY` and child refusals ([record](../../libs/postgresql/DEVELOPMENT.md#inheritance-adr-0056-decisions-4-6-and-9-pgt-07)); PGT-07-4 a parent reads every descendant; PGT-07-5 one write flow per table; PGT-07-6 driver `inspect` reads inheritance, `extract` writes parents first, ADR 0031 Decision 5 amended ([record](../../libs/postgresql-driver/DEVELOPMENT.md#inheritance-adr-0056-decision-46-pgt-07-6)); PGT-07-7 `generate` writes `INHERITS` and `NO INHERIT` / `INHERIT`, refusing unreachable marks. Acceptance holds in the regenerated report.

**Acceptance:** the coverage report shows `CREATE TABLE … INHERITS`, `ALTER TABLE … INHERIT` and `NO INHERIT` covered and modelled; the 18 probes of `Query: FROM items`, `UPDATE`, `DELETE`, `MERGE` and `TRUNCATE` blocked by the `INHERITS` setup are modelled. Differential tests compare the rows a statement on a parent writes with PostgreSQL's, one per write kind.
**Depends on:** PGT-04, PGT-05
**Design:** ADR 0056 Decisions 4, 6 and 9; ADR 0054 Decision 2.

### PGT-08 — Partitions and partitioned indexes

Status: PGT-08-1 recorded ADR 0056 Decisions 5.7 to 5.11 (model keys, clones, partition refusals, temporary trees, ATTACH cost and driver) and the keys in libs/postgresql/DEVELOPMENT.md ("Partitions"). PGT-08-2 parses, replays and writes back `PARTITION BY` with PostgreSQL's key and partitioned-table refusals, and `generate` writes new partitioned tables and refuses a changed strategy or key (libs/postgresql/DEVELOPMENT.md, "Partitioned tables"). PGT-08-3 parses and replays `CREATE TABLE … PARTITION OF` (also temporary and sub-partitions) with bound checks and the marks of PostgreSQL, drops a partitioned table with its partitions, and writes partitions back; `generate` refuses a model with a partition until PGT-08-10 (libs/postgresql/DEVELOPMENT.md, "Partitions: PARTITION OF"). PGT-08-4 parses and replays `ATTACH PARTITION` and `DETACH PARTITION [CONCURRENTLY | FINALIZE]` with PostgreSQL's checks and messages, the `CHECK` that a concurrent detach leaves, and the cost of ATTACH (a check scan of the table and of the default partition) (libs/postgresql/DEVELOPMENT.md, "Partitions: ATTACH and DETACH"); the `FINALIZE` probe stays blocked by its setup. PGT-08-5 makes `ALTER TABLE` on a partitioned table recurse to its partitions (sub-partitions included, unless `ONLY`) with PostgreSQL 18's partition refusals, one native case per action, and drops rewrite and scan costs on partitioned tables (libs/postgresql/DEVELOPMENT.md, "Partitions: ALTER TABLE"). PGT-08-6 parses and replays `CREATE INDEX` on partitioned tables, `ON ONLY` and `ALTER INDEX … ATTACH PARTITION`, clones the indexes and the `PRIMARY KEY`, `UNIQUE` and `EXCLUDE` constraints onto partitions (created, attached, later), derives completeness, writes both index shapes back, and costs an `IndexBuild` per leaf partition (libs/postgresql/DEVELOPMENT.md, "Partitions: indexes and keys"); attaching the index of a constraint to a plain index is refused with `NotModelledYet`. PGT-08-7 clones the foreign keys of a partitioned table onto its partitions and gives a key that references one a constraint per referenced partition, clones its row triggers, and makes `ENABLE | DISABLE TRIGGER` follow the clones, as PostgreSQL 18 does and with its refusals (libs/postgresql/DEVELOPMENT.md, "Partitions: foreign keys and triggers"). PGT-08-8 reads every partition, gives each write on a partitioned table one flow per leaf filtered by an `OpaqueCondition` over the key (`Opaque` rows for a key update), writes nothing for `ONLY`, refuses `TRUNCATE ONLY`, with native differential tests (libs/postgresql/DEVELOPMENT.md, "Partitions: reads and writes"). PGT-08-9 makes the driver read partitioned tables, partitions, partitioned indexes and their clones as replay models them, write a partition in its parent's part in `extract`, and refuse `DETACH … CONCURRENTLY` and `FINALIZE` before running; trigger states other than enabled are still refused (libs/postgresql-driver/DEVELOPMENT.md, "Partitions"). PGT-08-10 makes `generate` write new partitions with `PARTITION OF`, a changed bound or parent as `DETACH` + `ATTACH` with a `RowsMayFail` warning, and a partitioned table's changes on the parent only; index clones are refused until PGT-08-11 (libs/postgresql/DEVELOPMENT.md, "Partitions: generate").

- [ ] `PARTITION BY RANGE | LIST | HASH` with columns, expressions, `COLLATE` and operator classes; unique and primary keys checked against the key (Decision 5.1).
- [ ] `CREATE TABLE … PARTITION OF … FOR VALUES IN | FROM … TO | WITH (MODULUS, REMAINDER)` and `DEFAULT`, with `column WITH OPTIONS`, table constraints, trailing clauses, sub-partitioning, temporary partitions of a temporary parent; bound checks for literal bounds (Decisions 5.2, 5.3).
- [x] `ALTER TABLE [IF EXISTS] … ATTACH PARTITION … FOR VALUES | DEFAULT`, `DETACH PARTITION`, `DETACH … CONCURRENTLY`, `DETACH … FINALIZE` (Decision 5.6). The driver refuses `CONCURRENTLY` and `FINALIZE` before running, naming the statement.
- [x] Writes and reads: one flow per leaf partition, rows `filtered`; key updates `opaque` (Decision 5.4).
- [x] Partitioned indexes: `CREATE INDEX` on a partitioned table, `ON ONLY`, `ALTER INDEX … ATTACH PARTITION`, indexes of later partitions (Decision 5.5).
- [ ] `diff` and `generate`: new partitions with `PARTITION OF`, changed bounds or parents as `DETACH` + `ATTACH` with `RowsMayFail`, refusals with `UnsupportedTableOption`, partitioned indexes as Decision 6.6.

**Acceptance:** the coverage report shows `ALTER TABLE: partitions` covered and modelled (except the `FINALIZE` probe if ADR 0056 settled question 2 keeps it as an exception), and the `PARTITION BY` and `PARTITION OF` forms of `CREATE TABLE`, `CREATE INDEX … ON ONLY` and `ALTER INDEX … ATTACH PARTITION` covered and modelled. A native test per bound refusal; migration fixtures that attach, detach and re-bound a partition, applied natively.
**Depends on:** PGT-06, PGT-07
**Design:** ADR 0056 Decisions 5 and 6; ADR 0053 Decision 5.2.

### PGT-09 — `LIKE` and typed tables

Status: PGT-09-1 done: `CREATE TABLE … LIKE` replays the copy PostgreSQL 18 makes, checked natively ([record](../../libs/postgresql/DEVELOPMENT.md#like-adr-0056-decision-101-pgt-09)). PGT-09-2 done: typed tables (`OF`, `ALTER TABLE … OF`, `NOT OF`) parse and print, replay refuses them with `NotModelledYet`; probes blocked by the `CREATE TYPE … AS` setup, `OF … PARTITION BY` waits for PGT-08 ([record](../../libs/postgresql/DEVELOPMENT.md#typed-tables-adr-0056-decision-111-pgt-09)).

- [x] `LIKE source` with every `INCLUDING` and `EXCLUDING` option, `ALL`, and mixed with columns: the copy of Decision 10.1, checked against the catalog PostgreSQL gives.
- [x] `CREATE TABLE … OF type_name` with `column WITH OPTIONS`, table constraints and trailing clauses, `ALTER TABLE … OF`, `NOT OF`: parse; replay refuses them with `NotModelledYet` until composite types exist (Decision 11.1).

**Acceptance:** the coverage report shows `CREATE TABLE` covered, and modelled except the typed-table probes (types and expressions roadmap).
**Depends on:** PGT-04, PGT-05, PGT-06
**Design:** ADR 0056 Decisions 10.1 and 11.1.

### PGT-10 — Rejection probes, 100%, documentation and release

- [ ] PostgreSQL rejection probes for these sections where a rule is easy to get too loose: clause order (`PARTITION BY` before `INHERITS`, `USING` after `WITH`), option combinations (`TEMPORARY` with `UNLOGGED`, `FROM` without `TO`, `MODULUS` without `REMAINDER`, `DEFAULT` with `FOR VALUES`), reserved words as names, a trailing comma in an action list, forms the grammar diagrams suggest that PostgreSQL refuses. Checked with `--native`, in `relations.ts`.
- [ ] The sections of this roadmap read 100% parsed and 100% modelled, except the probes blocked by setups of later roadmaps listed in Goal and scope and any exception ADR 0056 ADR 0056 settled questions 1 and 2 settled; no rejection probe is accepted.
- [ ] `pnpm bench:dialects` is within the PGT-01 budget.
- [ ] Migrations accept every form the dialect parses before `COMMIT`; the driver allowlist no longer refuses them, except `DETACH … CONCURRENTLY` and `FINALIZE` (ADR 0046 Decision 2.1).
- [ ] `libs/postgresql/README.md` covers table, index, inheritance and partition forms and their effects, and the known limits of ADR 0056 Decision 3; `libs/postgresql/DEVELOPMENT.md` and `libs/core/DEVELOPMENT.md` match; the root README is current.
- [ ] Changesets for each changed package; `.changeset/postgresql-tables-with-postgresql.md` is `major`, with a `Breaking:` line per concern (AST, model keys, `ONLY` and `TRUNCATE` semantics, `UnsupportedTableOption`).

**Acceptance:** `pnpm verify` passes; the sections of this roadmap read 100% parsed and 100% modelled in the PostgreSQL report, with the listed exceptions.
**Depends on:** PGT-02, PGT-03, PGT-04, PGT-05, PGT-06, PGT-07, PGT-08, PGT-09
**Design:** ADR 0053, ADR 0055, ADR 0056.

## Later, out of scope

- `ALTER TABLE`, `CREATE INDEX` and triggers on temporary tables, which stay `UnsupportedTemporaryTable`; no probe needs them.
- Types and expressions roadmap: domains, `CREATE TYPE` (composite types make typed tables modelled and unblock their 11 probes), value expressions in defaults, checks, partition keys and bounds beyond today's grammar, SQL/JSON; the range and text search types if ADR 0056 settled question 1 leaves them there.
- Schema objects roadmap: views (including `CREATE VIEW … WITH CHECK OPTION`, which does not parse yet), materialized views, schemas, functions, triggers, rules (unblock the 4 `ENABLE` and `DISABLE RULE` probes), policies (what row-level security means for data statements), extensions, comments, extended statistics (what `LIKE … INCLUDING STATISTICS` copies).
- Catalog objects roadmap: checks of tablespaces and table access methods; a database whose default tablespace is not `pg_default`.
- Roles and privileges roadmap: checks of the roles in `OWNER TO` and `OWNED BY`; unblocks the 10 probes whose setup creates `cov_rel_owner`.
- Operational statements roadmap: `COPY`, cursors, prepared statements, maintenance (`CLUSTER`, `VACUUM`, `REINDEX`), transactions, `SET session_replication_role`; a path for `DETACH PARTITION … CONCURRENTLY` and `FINALIZE`.
- Experimental dialects.
