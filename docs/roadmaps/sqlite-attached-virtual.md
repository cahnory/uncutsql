# SQLite attached databases and virtual tables roadmap

## Goal and scope

After the [SQLite grammar roadmap](sqlite-grammar.md) and the [model coverage roadmap](model-coverage.md), the SQLite dialect parses 100% of SQLite's grammar and models 92.3% ([syntax coverage report](../syntax-coverage/sqlite.md); 431 forms, 855 probes). Every probe that is not modelled comes from two areas the model coverage roadmap left out (MCV-04): attached databases (`ATTACH`, `DETACH`) and virtual tables (`CREATE VIRTUAL TABLE`). Replay refuses both with `NotModelledYet` (`libs/sqlite/src/database.ts`), and the driver cannot inspect a live database that holds a virtual table.

This roadmap models both areas, as [ADR 0077](../adr/0077-sqlite-attached-and-virtual-tables.md) decides, and brings the SQLite report to 100% parsed and 100% modelled, as [ADR 0055 Decision 3.4](../adr/0055-model-coverage.md#decision-3--where-it-is-reported) measures (61 probes; 28 not modelled yet, 33 blocked by setup):

| Section                       | Probes | Probes modelled | Not modelled yet | Blocked by setup | Cause                                                                 |
| ----------------------------- | ------ | --------------- | ---------------- | ---------------- | --------------------------------------------------------------------- |
| `FROM clause`                 | 22     | 20              | 0                | 2                | `attached` setup                                                      |
| `INSERT and REPLACE`          | 33     | 31              | 0                | 2                | `attached` setup                                                      |
| `UPDATE and DELETE`           | 29     | 25              | 0                | 4                | `attached` setup                                                      |
| `CREATE TABLE`                | 13     | 10              | 0                | 3                | `attached` setup                                                      |
| `ALTER TABLE`                 | 19     | 17              | 0                | 2                | `attached` setup                                                      |
| `Indexes, views and triggers` | 57     | 53              | 0                | 4                | `attached` setup                                                      |
| `Virtual tables`              | 34     | 0               | 25               | 9                | `CREATE VIRTUAL TABLE` (25 + 7 blocked); `attached` setup (2 blocked) |
| `Databases and maintenance`   | 24     | 15              | 3                | 6                | `ATTACH` (3); `attached` setup (6)                                    |
| `PRAGMA statement`            | 15     | 14              | 0                | 1                | `attached` setup                                                      |

The forms come from `apps/syntax-coverage/catalogs/sqlite/` (`virtual.ts`, `statements.ts`, `queries.ts`, `tables.ts`, `pragmas.ts`); the `attached` setup is in `setup.ts`. "Probes modelled" counts the refused by design. No other probe of the report is left without an owner.

Expected at SQV-09: the report reads **100% parsed and 100% modelled** (431 forms, 855 probes, plus this roadmap's rejection probes), every section at 100%, with no defect, no probe not modelled yet and no probe blocked by setup (ADR 0077 Decision 14).

Decided by the user on 2026-12-12 (`.local/auto-run.md`, MCV B and MCV C; ADR 0077 Decision 1):

- **Attached databases (option 1a).** In replay, `ATTACH … AS aux` gives the model a schema `aux` with unknown content (opaque, not empty). The model follows what migrations create in `aux`, and `DETACH` removes it. The SQLite driver keeps refusing `ATTACH` and `DETACH` at apply: UncutSQL understands and checks such migrations but does not apply them itself.
- **Virtual tables (option 1).** A virtual table is an object type of the core model, with `diff` and `generate`. A declarative schema may hold `CREATE VIRTUAL TABLE`; the module's shadow tables are recognised and ignored. First the replay model (queries over virtual tables are checked), then `diff` and `generate`, in separate milestones. A changed virtual table is generated as a drop and a creation, with the data question of a dropped table, never recreated silently. A module UncutSQL does not know is recorded as written, and its table is opaque to queries, as for unknown PostgreSQL extensions.

Accepted with ADR 0077 at SQV-01:

- **Attachments are per document,** as they are per connection in SQLite; `ROLLBACK` does not undo them; an attached schema never enters the model's result (ADR 0077 Decisions 4 and 5).
- **Every module SQLite's build ships is modelled:** `fts5`, `fts5vocab`, `fts3`, `fts4`, `fts4aux`, `fts3tokenize`, `rtree`, `rtree_i32`, `geopoly`, `dbstat`, with their columns, hidden columns, arguments, writes and refusals (ADR 0077 Decision 7). `json_each` and `json_tree` stay table-valued functions.
- **No silent coercion into R\*Tree:** writes and generated copies must fit its integer `id` and 32-bit coordinates exactly (ADR 0077 Decisions 9.3 and 10.3).
- **Codegen:** `SemanticRelation.kind` gains `"virtualTable"`; known modules are resolved relations, unknown ones unsupported (ADR 0077 Decision 12).
- **No new diagnostic code** (ADR 0077 Decision 13).
- The five questions are settled with option (a) on 2026-12-27 (ADR 0077 "Settled questions"); the three points SQV-01's checks left are decided (ADR 0077 "Decisions recorded at SQV-01").

## Architectural invariants

1. **The engine is the reference.** A form is in scope when SQLite 3.54 (node:sqlite) accepts and runs it. A probe added to the catalog is checked on the engine first (`pnpm coverage:syntax --check`; `--native` runs only the PostgreSQL check). Refusals mirror SQLite's, with its messages.
2. **Typed and canonical.** Every form parses to a typed AST node whose codec encodes it back canonically. A known module's arguments are read into that module's shape; only an unknown module's arguments stay tokens, as written.
3. **Never ignored, sound before exact.** Every parsed statement gets its class and its effect in replay, in the data-flow model where it reads or writes, and in `diff` and `generate` where it changes a property. The unknown content of an attached schema and the columns of an unknown module are opaque: never assumed empty, never assumed to fit.
4. **Forms the model cannot hold yet** are `NotModelledYet` with a known limit, recorded in ADR 0077 and `libs/sqlite/README.md`; no new code.
5. **Session state is per document.** An attachment never spans files, as a transaction never does (ADR 0055 Decision 2.2).
6. **SQL is the source of truth.** Attached schemas and module columns come from the SQL replay reads; no side metadata in migrations or configuration.
7. **No silent coercion.** Generated output and fit checks never rely on SQLite converting a value (R*Tree `id` and coordinates, ADR 0077 Decision 9.3).
8. **Never recreated silently.** A changed or removed virtual table goes through the data question of a dropped table.
9. **Generated migrations unchanged** for schemas without virtual tables; generator output for them stays byte-identical; the demo's checks show it.
10. **The report is current.** A change to what parses or what replay models regenerates `docs/syntax-coverage/sqlite.md` in the same task; `pnpm coverage:syntax --check` fails otherwise, and the run stays within its 3 s budget (`apps/syntax-coverage/DEVELOPMENT.md`).
11. **Parser speed has a budget,** set at SQV-01 from `pnpm bench:dialects` and checked at SQV-09.
12. **No backward compatibility.** A changed message, AST shape, core model field, diagnostic or snapshot format replaces the old one.
13. **One helper copy per package.** Module tables, shadow-name rules and argument readers live once in `libs/sqlite/src`; D1 and libSQL reuse them.
14. **Catalogs are not bent to the measure.** A setup may be rewritten only to an equivalent the engine still runs (checked with `--check`); a probe is never removed or simplified to make it model.

## Milestones

| ID     | Owner            | Depends on     | Deliverable                                                                      | Relative effort | Status  |
| ------ | ---------------- | -------------- | -------------------------------------------------------------------------------- | --------------- | ------- |
| SQV-01 | Docs             | —              | ADR 0077 accepted, open questions answered, native checks, speed budget          | Low             | ✅ Done |
| SQV-02 | SQLite / harness | SQV-01         | Attached schemas in replay; one-document setups; driver message                  | Medium–high     | ✅ Done |
| SQV-03 | Core / SQLite    | SQV-01         | The virtual table object in replay; shadow names; unknown modules                | Medium          | ✅ Done |
| SQV-04 | SQLite           | SQV-03         | Known modules: arguments, columns, hidden columns, refusals                      | Medium–high     | ✅ Done |
| SQV-05 | SQLite           | SQV-02, SQV-04 | Queries and data flows over virtual tables: `MATCH`, hidden columns, writes, fit | Medium–high     | ✅ Done |
| SQV-06 | Driver           | SQV-04         | Inspection, `adopt`, `extract`, `compact` with virtual tables; native comparison | Medium          | ✅ Done |
| SQV-07 | Core / SQLite    | SQV-05, SQV-06 | `diff` and `generate` of virtual tables                                          | High            | ✅ Done |
| SQV-08 | Codegen          | SQV-05         | Semantic relations and generators for virtual tables                             | Medium          | ✅ Done |
| SQV-09 | Harness / all    | SQV-02..08     | Rejection probes, 100%, D1 and libSQL, documentation, release                    | Medium          | ✅ Done |

```mermaid
flowchart TD
    V1[SQV-01 ADR 0077] --> V2[SQV-02 Attached schemas]
    V1 --> V3[SQV-03 Virtual table object]
    V3 --> V4[SQV-04 Known modules]
    V2 & V4 --> V5[SQV-05 Queries and data flows]
    V4 --> V6[SQV-06 Driver inspection]
    V5 & V6 --> V7[SQV-07 diff and generate]
    V5 --> V8[SQV-08 Codegen]
    V2 & V7 & V8 --> V9[SQV-09 Rejection probes, 100%, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class V1,V2,V3,V4,V5,V6,V7,V8,V9 done
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### SQV-01 — ADR 0077 accepted, open questions answered, native checks, speed budget

- [x] Check ADR 0077 against the code: `structureBuilder`, `attachment`, `refuse`, `schemaNames` and `transactionReplay` in `libs/sqlite/src/database.ts`, `codecs/database-statements.ts`, `codecs/create-virtual-table.ts`, `schema-rule.ts`, the table-valued function source of `data-resolution.ts`, `language-service.ts`, `semantic-schema.ts`, core's `model.ts` and `semantic.ts`, the driver's `script.ts`, `index.ts` and `profile.ts`, the D1 and libSQL dialects and drivers, the harness's `openTransaction` and native check. Correct the "Code this relies on" section where it is wrong.
- [x] Confirm the figures of Goal and scope on the regenerated report; correct them where they differ.
- [x] Record the user's answers to ADR 0077 open questions 1 to 5 in its decisions, and move the questions to a "Settled questions" section. Without an answer, return rescope.
- [x] Check natively on node:sqlite, next to the facts ADR 0077 marks †: the `MAX_ATTACHED` refusal and its message; `ATTACH` and `DETACH` inside a savepoint; the shadow tables each FTS4 option removes; `ALTER TABLE … RENAME TO` on `fts3`, `fts4`, `geopoly`, `fts5vocab`, `fts4aux`, `fts3tokenize`; `DROP COLUMN` on a virtual table; the FTS5 option list of SQLite 3.54.1 and of the SQLite of Node 22 (`pnpm` test matrix) and of libSQL 3.45.1; foreign keys whose parent is a virtual table, at write; `pragma_table_list` on a database whose virtual table has a module the connection lacks; `CREATE VIRTUAL TABLE` in a transaction for each module; the `MATCH` refusal on a non-FTS relation. Record the results in ADR 0077; if one contradicts a decision, return rescope.
- [x] Record the modules D1 allows, from Cloudflare's D1 documentation, in ADR 0077 Context.
- [x] Complete the list of refusals ADR 0077 mirrors from SQLite, each with its existing code and SQLite's message. A refusal no existing code fits returns rescope.
- [x] Confirm ADR number 0077 is free on `origin/main` and every `roadmap/*` branch; renumber here and in the ADR if not.
- [x] If a finding contradicts a decision, return rescope. The three findings that did are decided and recorded in ADR 0077.
- [x] Mark ADR 0077 **Accepted** with the date, linking this roadmap.
- [x] Record `pnpm bench:dialects` for SQLite and set the speed budget in `libs/sqlite/DEVELOPMENT.md` ("Parser speed budget"), as the SQLite grammar roadmap did (synthetic `parse`, `languageService.analyze` and `toDatabaseSchema` medians, sum of the fixtures' `parse` medians; both commits measured in one session at SQV-09, at most 25% higher).
- [x] Record the `pnpm coverage:syntax` run time (three runs) in `apps/syntax-coverage/DEVELOPMENT.md`.

Status 2026-12-27: done; planner decisions A to C are in [ADR 0077](../adr/0077-sqlite-attached-and-virtual-tables.md#decisions-recorded-at-sqv-01). Contentless FTS4 reads are refused, not `NULL` (Decision 9.1).

**Acceptance:** ADR 0077 is Accepted, cites existing paths, records the native checks and the decisions on its questions; the baseline and budgets are recorded.
**Depends on:** —
**Design:** ADR 0077, this roadmap's invariants.

### SQV-02 — Attached schemas in replay; one-document setups; driver message

Status 2026-12-27: done, with the milestone review's replay corrections (SQV-02-5).

- [x] `ATTACH expression AS name`: the expression checked and recorded, the name folded; `DuplicateNamespace` for `main`, `temp` and an attached name; the `MAX_ATTACHED` refusal (ADR 0077 Decision 4.1).
- [x] The attached schema: its known part (objects the document creates, changes and drops there) and its unknown part, resolved as Decision 4.2 states. The `NotModelledYet` of `attachment` goes.
- [x] Statements with `aux.`: `CREATE TABLE`, `INDEX`, `VIEW`, `TRIGGER`, `ALTER TABLE`, `DROP`; the cross-schema rules (an index and a trigger target in the schema of their name, `main` views and triggers cannot read an attached schema, `temp` ones can) (Decision 4.3).
- [x] Name resolution through `temp`, `main`, then the attached schemas in attach order (Decision 4.4).
- [x] `DETACH`: the schema and its known part go; `UndeclaredNamespace`, `main` and `temp`, a schema the open transaction read or wrote, or that a `BEGIN IMMEDIATE` or `BEGIN EXCLUSIVE` locks; `temp` objects that read it (Decision 4.5).
- [x] Rollbacks keep the attachment state and restore the known parts (Decision 4.6).
- [x] `ANALYZE aux`, `VACUUM aux`, `PRAGMA aux.name`, and `INSERT`, `UPDATE`, `DELETE` on `aux.` tables, with their data flows (opaque for the unknown part) (Decision 4.7). Status (2026-12-27): done with the unknown part; known attached tables keep their flows and get no fit question.
- [x] Attachments end with their document, and a `temp` object that still reads an attached schema is refused (`DependentObject`); no attached object reaches the `DatabaseSchema` result (Decisions 4.8, 5.1). Status (2026-12-27): the coverage probe `CREATE VIEW temp.v AS SELECT a FROM aux.x` is refused by design, as ADR 0077 Decision 5.3 says.
- [x] Harness: the field that replays setup and probe as one document covers setups that leave a database attached (`oneDocument`, or `openTransaction` generalized, as ADR 0077 Decision 5.3 says); the `attached` setup sets it; the native check reads `pragma_database_list`. `pnpm coverage:syntax --check` passes; `apps/syntax-coverage/DEVELOPMENT.md` says so. Status (2026-12-27): done; `openTransaction` is renamed `oneDocument` with no alias, and the SQLite figures are unchanged.
- [x] Driver: the `ATTACH` and `DETACH` refusal says that UncutSQL checks the migration but does not run attached databases (Decision 11.1); a driver test per refusal.
- [x] A native test with node:sqlite directly: scripts with `ATTACH`, objects in `aux`, a rollback and a `DETACH`, comparing `pragma_database_list` and each attached `sqlite_schema` with replay's attachment state (Decision 11.4).

**Acceptance:** the coverage report shows `ATTACH [DATABASE]`, `DETACH [DATABASE]` and every probe the `attached` setup blocked as modelled, except `CREATE VIRTUAL TABLE schema.table` (SQV-03). A test per refusal; the native attachment test passes.
**Depends on:** SQV-01
**Design:** ADR 0077 Decisions 4, 5 and 11.1; ADR 0053 Decision 4; ADR 0055 Decision 2.2.

### SQV-03 — The virtual table object in replay; shadow names; unknown modules

- [x] Core: `DatabaseSchema.virtualTables` with `identity`, `name`, `module`, `definition` and the derived `columns` (ADR 0077 Decision 6.1); canonical model order; `RelationNameCollision` across tables, views and virtual tables; `libs/core/DEVELOPMENT.md` documents it. Status (2026-12-27): done; `diffDatabases` compares virtual tables already, because drift checks of apply, adopt and generate go through it and would ignore a change silently.
- [x] SQLite replay: `CREATE VIRTUAL TABLE [IF NOT EXISTS] [schema.]name` in `main`, `temp` and attached schemas; `IgnoredIfNotExists` over a different object; `DROP TABLE`; `ALTER TABLE … RENAME TO` for the modules that support it; the refusals of `ADD`, `DROP` and `RENAME COLUMN`, `CREATE INDEX` and `CREATE TRIGGER` on a virtual table (Decision 6.4). The `NotModelledYet` of `CreateVirtualTable` goes. Status (2026-12-27): done; shadow names are the next item.
- [x] The normal form of module arguments: token equality for unknown modules (Decision 6.2); `toDatabaseSchema` and `fromDatabaseSchema` round-trip `CREATE VIRTUAL TABLE` canonically.
- [x] Shadow tables: the per-module table of Decision 6.3 as dialect data, the reserved names (`RelationNameCollision`), refused `DROP`, `ALTER` and writes, reads of their known columns; `CREATE INDEX` on a shadow table is `NotModelledYet`, a known limit (Decision 6.3). Status (2026-12-27): done.
- [x] Unknown modules: recorded as written; an opaque source with unknown columns and `opaque` reads, as table-valued functions (Decision 8.2); writes with `opaque` rows and `mayAbort: true`.
- [x] Language service: a virtual table's outline entry and, for later known modules, its columns in completion. Status (2026-12-27): outline entry done; columns come with SQV-04.

**Status (2026-12-27):** done; `diffDatabases` compares virtual tables already, for the drift checks of apply, adopt and generate (SQV-03-1). The review fixes (written order; shadow names gone from an attached schema) are done (SQV-03-4).

**Acceptance:** the coverage report shows the `CREATE VIRTUAL TABLE` statement forms and `CREATE VIRTUAL TABLE schema.table` modelled. Replay tests for each statement and refusal, `temp`, an attached schema, rename and drop with shadow names, an unknown module read and written.
**Depends on:** SQV-01
**Design:** ADR 0077 Decisions 6 and 8; ADR 0036; ADR 0053 Decision 3.

### SQV-04 — Known modules: arguments, columns, hidden columns, refusals

- [x] `fts5`: columns with `UNINDEXED`, every option of the SQV-01 list, refusal of an unknown option; columns, the hidden `<table>` and `rank` columns, `rowid` (ADR 0077 Decision 7). Status (2026-12-27): done; [records](../../libs/sqlite/DEVELOPMENT.md#virtual-tables-adr-0077-decisions-6-to-8).
- [x] `fts5vocab` with `row`, `col` and `instance`; the named table checked at reads (Decision 7.2). Status (2026-12-27): done; the check at reads is SQV-05.
- [x] `fts3` and `fts4`: columns with their ignored types, every option; hidden `<table>`, `docid`, `__langid`. `fts4aux` and `fts3tokenize` columns. Status (2026-12-27): done; [records](../../libs/sqlite/DEVELOPMENT.md#virtual-tables-adr-0077-decisions-6-to-8).
- [x] `rtree` and `rtree_i32`: `id`, 1 to 5 coordinate pairs, auxiliary columns `+name [type]`, the column-count refusals. `geopoly`: `_shape` and auxiliary columns. `dbstat` with its optional schema and hidden columns. Status (2026-12-27): done; [records](../../libs/sqlite/DEVELOPMENT.md#virtual-tables-adr-0077-decisions-6-to-8).
- [x] The canonical argument form of each module, with defaults folded where SQLite's result is the same (checked natively per option), and its `fromDatabaseSchema` text.
- [x] Read-only modules (`fts5vocab`, `fts4aux`, `fts3tokenize`, `dbstat`) refuse writes ("may not be modified").
- [x] A native test per module: `pragma_table_xinfo` after `CREATE VIRTUAL TABLE` matches the columns and hidden flags replay derives.

`IF NOT EXISTS` over an equal `fts4(content=)` table compares arguments only.

**Acceptance:** the coverage report shows the module forms of `Virtual tables` covered and modelled. The native column test passes for every module SQLite ships.
**Depends on:** SQV-03
**Design:** ADR 0077 Decisions 6.3 and 7.

### SQV-05 — Queries and data flows over virtual tables: `MATCH`, hidden columns, writes, fit

- [x] Reads: visible columns for `SELECT *`, hidden columns and `rowid` when named, with the domains of ADR 0077 Decision 7.1 (Decision 9.1). An unstored column of a contentless table reads `NULL` for `fts5` and is refused for `fts4` (`IncompatibleChange`, Decision 9.1).
- [x] Full-text queries: `table MATCH`, `column MATCH`, the call form `FROM table('query')`, `rank MATCH`, the auxiliary functions and their first argument; rows `filtered` by an `OpaqueCondition`; the refusal of `MATCH` on another relation (Decision 7.3).
      Reads and full-text queries done (SQV-05-1); run-time refusals not raised in view and trigger bodies that `DROP COLUMN`/`RENAME COLUMN` resolve (SQV-05-4); [records](../../libs/sqlite/DEVELOPMENT.md#data-flow-lowering-adr-0048).
- [x] Writes: `insert`, `update`, `delete` flows; FTS commands through the `<table>` column as flows with no row; the R*Tree pair rule (`mayAbort: true`) (Decision 9.2).
- [x] No silent coercion: writes into R*Tree columns get the fit question or guard unless their values provably fit an integer `id` and 32-bit coordinates (Decision 9.3); differential tests against node:sqlite show the converted values replay guards against.
- [x] External content as Decision 7.2 states: the source checked at reads and writes, and the dependency recorded for SQV-07.
      Done with the `fts5vocab`/`fts4aux` check (SQV-05-2); [records](../../libs/sqlite/DEVELOPMENT.md#virtual-tables-adr-0077-decisions-6-to-8).
- [x] Cost preview items for FTS writes where ADR 0049 Decision 7 has a matching item (Decision 9.4).
      No Decision 7 item states FTS index maintenance; R*Tree writes that may convert are refused (SQLite writes no guard).

**Acceptance:** the coverage report shows `Full-text MATCH on a table name`, `fts5vocab` and `fts4aux` modelled, and `Virtual tables` at 100% modelled. Data-flow tests cover an FTS5 read with `MATCH` and `rank`, an FTS5 command insert, an R*Tree write that needs a guard, and a write to an unknown module.
**Depends on:** SQV-02, SQV-04
**Design:** ADR 0077 Decisions 7 and 9; ADR 0048; ADR 0049.

### SQV-06 — Inspection, `adopt`, `extract`, `compact` with virtual tables; native comparison

- [x] Inspection leaves out the shadow tables of known modules, from `pragma_table_list` (`type = 'shadow'`) and the dialect's shadow table list, and reads each `CREATE VIRTUAL TABLE` into the model (ADR 0077 Decision 11.2); an unknown module's shadow tables as SQV-01 found and Decision 8.3 states.
      Done, except `_stat` of an `fts3` table after `automerge`; [records](../../libs/sqlite-driver/DEVELOPMENT.md#virtual-tables).
- [x] `adopt`, `extract` and `compact` with virtual tables: no row copy of shadow tables; ordinary FTS rows copied from the virtual table, external content restored with `'rebuild'`; `compact` refuses a contentless FTS table that holds rows (ADR 0077 Decision 11.2).
      Done; `compact` also writes back stored FTS settings (same records).
- [x] `CREATE VIRTUAL TABLE` runs in the migration transaction for each known module (Decision 11.3).
- [x] Conformance fixtures with one virtual table per known module, external content, `temp`, rename and drop; `libs/sqlite-driver/tests/replay-native.test.ts` compares static replay with the inspected model on each (Decision 11.4).
      Done with hand-written scripts, since `generate` refuses virtual tables until SQV-07.

**Acceptance:** a live database with FTS5, FTS4, R*Tree, geopoly and dbstat tables inspects, adopts, extracts and compacts with no drift reported; the native comparison passes on the new fixtures.
**Depends on:** SQV-04
**Design:** ADR 0077 Decision 11; ADR 0036 (S3-5 native comparison).

### SQV-07 — `diff` and `generate` of virtual tables

Done (2026-12-28). The published decisions schema covers virtual tables (SQV-07-8). Records: [planner decisions A to G](../adr/0077-sqlite-attached-and-virtual-tables.md#decisions-recorded-at-sqv-07), [core](../../libs/core/DEVELOPMENT.md#virtual-tables), [SQLite](../../libs/sqlite/DEVELOPMENT.md#virtual-tables-adr-0077-decisions-6-to-8), [driver](../../libs/sqlite-driver/DEVELOPMENT.md#virtual-tables).

- [x] `diff` compares virtual tables by identity, `module` and `definition` (ADR 0077 Decision 10.1).
- [x] `generate` writes an added virtual table after the relations its arguments name, and a removed one with the data question of a dropped table (`TableDataLoss`) (Decision 10.2).
- [x] A changed virtual table is a drop and a creation with the same data question, never silent; renames through the rename candidates of tables for the modules that support `RENAME TO`.
- [x] Row copies as `INSERT … SELECT` of visible columns and `rowid`, checked as data statements; R*Tree copies fit without conversion or are guarded or asked; external-content FTS tables offer drop or `'rebuild'` (Decision 10.3); a contentless one gets the ordinary drop question, and its refill is an author-written draft, never a generated copy (Decision 10.3).
- [x] Dependents: views and triggers over a dropped or recreated virtual table (`DependentObject`, drop guards) (Decision 10.4); external-content dependencies as Decision 10.4 states.
- [x] Unknown modules as Decision 8.4 states: the driver refuses before running a migration whose module `pragma_module_list` does not list.
- [x] Generated migrations for schemas without virtual tables stay byte-identical; the demo's checks show it (Decision 10.5).

**Acceptance:** native tests apply generated migrations that add, change (with each answer), rename and drop FTS5 and R*Tree tables, and compare the result with replay; a generated R*Tree copy that would convert values is guarded.
**Depends on:** SQV-05, SQV-06
**Design:** ADR 0077 Decision 10; ADR 0047; ADR 0049; ADR 0042.

### SQV-08 — Semantic relations and generators for virtual tables

- [x] `SemanticRelation.kind` gains `"virtualTable"`; known modules are `resolved` relations with visible columns, domains and write policies; unknown modules are `unsupported` with a warning (ADR 0077 Decision 12.1).
      SQV-08-1: done (contract version 5).
- [x] Hidden columns, `rowid` and `rank` stay out of row, insert and update types, and are typed in query results when named (Decision 12.2); `libs/sqlite/src/result-columns.ts` and the query generator's `graphSchemaFromSql` type them.
- [x] `libs/typescript`, `generator-kysely`, `generator-zod`, `generator-effect` and `generator-query` type resolved virtual tables as tables, read-only modules as read-only relations (Decision 12.3).
- [x] Generator output for schemas without virtual tables stays byte-identical; snapshot tests for an FTS5, an R*Tree and a dbstat table, and for a query that reads `rank` and `rowid`.
      SQV-08-2: done; query graph write limits are in `libs/generator-query/README.md`, "Virtual tables".
      SQV-08-3: done; the Effect generator gives virtual tables no `repositories` entry (`makeRepository` needs `RETURNING`).

Decisions A to C on semantic facts: [ADR 0077](../adr/0077-sqlite-attached-and-virtual-tables.md#decisions-recorded-at-sqv-08).

**Acceptance:** the generators produce types for FTS5 and R*Tree tables and their queries; a type test fails when a hidden column is written through a row type.
**Depends on:** SQV-05
**Design:** ADR 0077 Decision 12; ADR 0059; ADR 0043.

### SQV-09 — Rejection probes, 100%, D1 and libSQL, documentation and release

- [x] SQLite rejection probes where a rule is easy to get too loose: `ATTACH` without `AS`, `DETACH` with an expression, `CREATE TEMP VIRTUAL TABLE` (already listed), a virtual table with a constraint or `WITHOUT ROWID`, `CREATE VIRTUAL TABLE … USING` without a module, a column constraint on an FTS5 column, an R*Tree with an even column count, forms the grammar diagrams suggest that SQLite refuses. Checked with `--native`, in the catalog files. Status (2026-12-28): done; a column constraint and an even R*Tree column count prepare on SQLite, so replay refuses them and they cannot be rejection probes. Outside the catalog, SQLite also runs `DETACH (SELECT 'aux')` and `ATTACH … AS (SELECT 'a')`, which do not parse (open).
- [x] The end state of ADR 0077 Decision 14, verified on the regenerated report and listed in ADR 0077 with the final figures: every section reads 100% parsed and 100% modelled, no defect, no probe not modelled yet or blocked by setup; no rejection probe is accepted; the `ATTACH`, `DETACH` and `CREATE VIRTUAL TABLE` areas of `libs/sqlite/src` keep `NotModelledYet` only for the known limits of Decision 13.2. Status (2026-12-28): done; [final figures](../adr/0077-sqlite-attached-and-virtual-tables.md#decision-14--the-end-state).
- [x] D1 and libSQL: their dialects inherit the model with no change; their drivers keep refusing `ATTACH` and `DETACH`; their READMEs list the modules their engine ships (libSQL from `pragma_module_list`, D1 from SQV-01); a libSQL native test creates, inspects and drops one FTS5 and one R*Tree table (Decision 14.3). Status (2026-12-28): done; the D1 driver leaves out the shadow tables of virtual tables (SQV-09-3).
- [x] `pnpm bench:dialects` is within the SQV-01 budget; `pnpm coverage:syntax` within its 3 s budget.
- [x] `libs/sqlite/README.md` covers attached databases (checked, not applied), virtual tables per module, shadow tables, unknown modules and the known limits of ADR 0077; `libs/sqlite-driver/README.md` covers the refusals and inspection; `libs/sqlite/DEVELOPMENT.md` and `libs/core/DEVELOPMENT.md` match; the root README support table is current.
- [x] Changesets for each changed package; `@uncutsql/core` and `@uncutsql/sqlite` are `major`, with a `Breaking:` line per concern (`virtualTables` in the model, `SemanticRelation.kind`, statement classes, AST of module arguments, driver messages).

Done; speed [within budget](../../libs/sqlite/DEVELOPMENT.md#attached-databases-and-virtual-tables-roadmap-adr-0077).

**Acceptance:** `pnpm verify` passes; the SQLite report reads 100% parsed and 100% modelled; ADR 0077 lists the final figures.
**Depends on:** SQV-02, SQV-03, SQV-04, SQV-05, SQV-06, SQV-07, SQV-08
**Design:** ADR 0053, ADR 0055, ADR 0077.

## Later, out of scope

- An informed opt-in for driver refusals (`ATTACH`, `DETACH` and the others), designed once for every refusal of every driver, declared in the project configuration and not in the migration, keeping the guarantees (ADR 0077 Decision 1.1.4).
- Loading extension modules in the driver's connection, so that unknown modules can be applied.
- The columns of `json_each`, `json_tree` and other table-valued functions; libSQL's `vector_top_k`, `generate_series`, `carray` and its other modules beyond SQLite's list.
- Checking the content of an attached database file against the migration.
- Parsing a parenthesised subquery as the schema name of `ATTACH … AS` and `DETACH` (`ATTACH 'f.db' AS (SELECT 'a')`, `DETACH (SELECT 'aux')`), which SQLite runs.
- Experimental dialects beyond what they inherit (MySQL, MariaDB, DuckDB).
