# Schema load order roadmap

## Goal and scope

A schema directory loads in sorted path order today (`libs/cli/src/schema-files.ts`), and replay applies its statements in that order. Foreign keys resolve in any order, but `CREATE TABLE … INHERITS`, `PARTITION OF`, `LIKE`, `OF type`, `ALTER TABLE … INHERIT` and `ATTACH PARTITION` compute or change a table from another one when the statement runs, so a hand-written directory where `audit_log.uncut.sql` inherits from `log_base.uncut.sql` fails only because of the file names. `extract` works around it by writing an inheritance child or a partition in the part of its parent (ADR 0056 Decisions 4.8 and 5.11).

This roadmap makes a schema directory load in dependency order, as [ADR 0062](../adr/0062-schema-load-order.md) decides: each file is parsed, the dialect says what each document declares and needs, and the documents are ordered by a stable topological sort with path order as the tie-break. A cycle between files is refused with `SchemaFileCycle`. Migrations are never reordered. Every reader of a schema directory (CLI commands, the VS Code extension's status and types, `extract`) uses the same ordering. `extract` goes back to one part per table.

Decided by the user on 2026-12-16:

- **Dependency order, path order as tie-break.** With no dependency between files, the order is exactly today's (ADR 0062 Decision 1).
- **v1 dependencies are the table relations replay resolves at statement time:** `INHERITS`, `PARTITION OF`, `LIKE`, `OF type`, `ALTER TABLE … INHERIT` and `ATTACH PARTITION`, between documents. Other statement-time references are included only where the same mechanism covers them at little cost (ADR 0062 Decision 2.4 lists them and open question 2 asks the user to confirm).
- **A cycle between files is refused** with a new diagnostic naming the files. Reordering statements across files instead is "Later".
- **Migrations are never reordered.** Only schema documents are.
- **`extract` writes one part per table;** the single file and stdout are the parts joined in load order.
- **One ordering for every reader,** implemented once.

Settled on 2026-12-16 under the user's delegation and recorded in ADR 0062: the extra v1 keys (the subject of every `ALTER TABLE`, user type names, schemas, `ALTER INDEX … ATTACH PARTITION`; ADR 0062 open question 2); a separate `Dialect` hook instead of reordering in `combineSchemas` (Decision 3); SQLite has no hook (Decision 2.6); partitioned indexes in a `7-partition-indexes` category (open question 1).

## Architectural invariants

1. **Migrations are never reordered.** Their order is execution order. Only the documents of a schema directory are ordered; one document (a single file, stdin) is never reordered, and statements never move inside a document.
2. **Path order when nothing orders.** The sort is a stable topological sort with path order as the tie-break. When path order already declares every need before its use, the result is path order, so every directory that loads today loads in the same order.
3. **One ordering.** The dialect's `schemaDependencies(document)` says what one document declares and needs; `orderSchemaDocuments` in `@uncutsql/core` is the only sort. Every reader of a schema directory goes through it: `readSchemaDocuments` and `combineSchemaParts` (`libs/cli/src/schema-input.ts`), the editor through `installation.combineSchemaParts`, and `schemaParts` for `extract`. No reader sorts on its own.
4. **`combineSchemas` stays the concatenation.** Setup and probe (`libs/core/src/replay-probe.ts`, `apps/syntax-coverage`), migrations (`replayDocuments` in `libs/cli/src/chain.ts`), conformance stages and extract output rely on it keeping the order given.
5. **Edges mirror replay.** A need's key is what replay resolves the name to (folded names; an unqualified name is in `public`); a declaration's keys are those replay finds it by. A name that resolves to no declaration of another document adds no edge, and replay reports it as today. A need never over-approximates: an extra edge can refuse a directory that loads today.
6. **Diagnostics name the right file.** Parts and files are reordered with the same permutation, so `DiffDiagnostic.document` and `preconditionMessage` keep naming the file that holds the statement.
7. **A cycle is refused, never broken silently.** `SchemaFileCycle` names each file of the cycle, the statement and what it needs; there is no fallback to path order.
8. **Cheap.** Collecting dependencies is one pass over each statement; the sort is `O((D + E) log D)`. The speed budget below holds.
9. **A dialect without the hook keeps path order** (SQLite, libSQL, D1, the experimental dialects).
10. **Replay and generated migrations unchanged.** A document's statements replay as before; only the order of documents changes. Generator output does not change.
11. **No backward compatibility.** The `extract` layout, `ExtractResult.parts` contract and messages are replaced, not kept beside the new ones.
12. **Statements added later declare their keys.** A task that adds or changes a statement that declares or needs a key kind of ADR 0062 Decision 2 updates `schemaDependencies` in the same task.

## Speed budget

Ordering runs on every directory read, in the CLI and in the editor, so it must stay small next to parsing. SLO-02 adds a case to `pnpm bench:dialects` (`scripts/bench/dialect-baseline.ts`): the PostgreSQL synthetic schema split into one document per table, plus a chain of inheritance children named in reverse order, timed for `schemaDependencies` on every document plus `orderSchemaDocuments`. Budget, recorded in `libs/postgresql/DEVELOPMENT.md`: the ordering median is at most 5% of the sum of the same documents' `parse` medians, and ten times the documents take at most twenty times as long (raised from twelve at SLO-05: the decided sort predicts about 15.5 at 51 to 501 documents, see `libs/postgresql/DEVELOPMENT.md`). The existing `parse`, `languageService.analyze` and fixtures medians may not rise (no parser change; at most 5% noise, both commits measured in one session at SLO-05).

## Milestones

| ID     | Owner                     | Depends on     | Deliverable                                             | Relative effort | Status  |
| ------ | ------------------------- | -------------- | ------------------------------------------------------- | --------------- | ------- |
| SLO-01 | Docs                      | —              | ADR 0062 accepted, call sites checked, speed baseline   | Low             | ✅ Done |
| SLO-02 | Core / PostgreSQL         | SLO-01         | Dependencies hook and the sort                          | Medium          | ✅ Done |
| SLO-03 | CLI / editor              | SLO-02         | Every schema directory reader loads in dependency order | Medium          | ✅ Done |
| SLO-04 | PostgreSQL / driver / CLI | SLO-02         | `extract`: one part per table, load order               | Medium–high     | ✅ Done |
| SLO-05 | All                       | SLO-03, SLO-04 | Documentation, speed budget, release                    | Low             | ✅ Done |

```mermaid
flowchart TD
    L1[SLO-01 ADR 0062] --> L2[SLO-02 Hook and sort]
    L2 --> L3[SLO-03 Directory readers]
    L2 --> L4[SLO-04 extract layout]
    L3 & L4 --> L5[SLO-05 Docs, budget, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class L1,L2,L3,L4,L5 done
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### SLO-01 — ADR 0062 accepted, call sites checked, speed baseline

- [x] Check ADR 0062 against the code: the call sites of `combineSchemas`, `combineSchemaParts`, `readSchemaDocuments`, `readSchemaWith` and `schemaFiles` (`grep -rn` over `libs` and `apps`, tests excluded), each classified as a schema directory or not, as the Context table does. A reader of a schema directory that the table misses is added to SLO-03. Correct the "Code this relies on" section where it is wrong.
- [x] Check the AST tags and fields of ADR 0062 Decision 2.3 and 2.4 in `libs/postgresql/src/codecs`, and which relations replay accepts as a `LIKE` source (`libs/postgresql/src/database.ts`, `model/like.ts`): if replay does not accept a composite type, `CreateCompositeType` declares `type` only.
- [x] Check natively on PostgreSQL 18.7, with the `extractTree` fixture of `libs/postgresql-driver/tests/partitions.native.test.ts` and a two-level tree with an `ON ONLY` index at each level: the statements of `indexWritings` for `late` and `only` indexes and their `ATTACH`, moved after every partition's own part, give the inspected model. Record the result in ADR 0062 Decision 5.2. If they do not, return rescope.
- [x] Record the answers to ADR 0062 open questions 1 and 2 in its decisions: 1 is (a) `7-partition-indexes`, 2 keeps the extra v1 keys (settled 2026-12-16 under the user's delegation). If the native check refutes (a), return rescope.
- [x] Confirm ADR number 0062 is free on `origin/main` and every `roadmap/*` branch; renumber here if not.
- [x] Mark ADR 0062 **Accepted** with the date, linking this roadmap.
- [x] Record the `pnpm bench:dialects` baseline (default parameters) and the speed budget above in `libs/postgresql/DEVELOPMENT.md`, as the PostgreSQL roadmaps did.

**Status:** ✅ Done (2026-12-16). Native check passed on both trees, 0062 is free, and no schema-directory reader was missed (SLO-03 gains no item); the ADR records the corrections. Baseline and budget: [`libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#ordering-speed-budget-schema-load-order-roadmap-adr-0062).
**Acceptance:** ADR 0062 is Accepted, cites existing paths, records the native check and the answers to its open questions; the baseline and budget are recorded.
**Depends on:** —
**Design:** ADR 0062, this roadmap's invariants.

### SLO-02 — Dependencies hook and the sort

- [x] Core: `DocumentDependencies` (`declares`; `needs` with key, statement index and label) and the optional `Dialect.schemaDependencies(document)` in `libs/core/src/dialect.ts`, documented as pure and synchronous. Its JSDoc says when an edge exists (ADR 0062 Decisions 2.2 and 2.5).
- [x] Core: `orderSchemaDocuments(dialect, documents)` in a new `libs/core/src/schema-order.ts`, exported: Kahn's algorithm with a binary-heap ready queue ordered by original index; identity without the hook; on a cycle, `SchemaFileCycle` with each step (document, statement, label, declaring document), starting from the first document left in path order (ADR 0062 Decisions 3.2 and 4.1).
- [x] Pure tests in `libs/core/tests`: identity with no edges and without the hook; stable tie-break (independent documents keep path order around a moved one); a document that needs a later one moves just after it; several declarers; a need satisfied in its own document adds no edge; a two-document and a three-document cycle report the same steps whatever the input order of unrelated documents; 10 000 documents in a chain sort in linear-ish time (no quadratic scan).
- [x] PostgreSQL: `schemaDependencies` in a new `libs/postgresql/src/schema-dependencies.ts`, set on the dialect record (`libs/postgresql/src/dialect.ts`), with the declarations and needs of ADR 0062 Decisions 2.3 and 2.4. The `type` needs reuse the walk of `resolveUserTypes` (`model/enums.ts`), not a second traversal written differently. Keys use `relationIdentity` and `tableKey`. Done: `schemaDependencies` is set on the dialect; `resolveUserTypes` and the hook share `mapUserTypes`; a range type also declares its multirange type (see `libs/postgresql/DEVELOPMENT.md`).
- [x] PostgreSQL unit tests: each row of Decisions 2.3 and 2.4 gives its key; qualified and unqualified names, quoted names that differ in case, a temporary table and a built-in type give no key; a rename declares the new name.
- [x] SQLite, libSQL, D1 and the experimental dialects do not set the hook; a test checks SQLite keeps path order.
- [x] Add the ordering case of the speed budget to `scripts/bench/dialect-baseline.ts`.

**Status:** ✅ Done (2026-12-16). `pnpm bench:dialects` prints the ordering case at N and 10·N tables; the 10·N / N ordering ratio was above the original 12× bound on both runs made; the bound is raised to 20× at SLO-05 (see the Speed budget).
**Acceptance:** the core and PostgreSQL tests pass; `pnpm bench:dialects` prints the ordering case; nothing reads the hook yet, so no CLI behavior changes.
**Depends on:** SLO-01
**Design:** ADR 0062 Decisions 2, 3.1, 3.2 and 4.

### SLO-03 — Every schema directory reader loads in dependency order

- [x] `libs/cli/src/schema-input.ts`: `orderSchemaParts(dialect, parts, paths?)` returns the permutation or fails with an `InputError` whose message is ADR 0062 Decision 4.3's. `readSchemaDocuments` reorders parts and files together, then combines; `combineSchemaParts(dialect, parts, paths?)` orders, then combines. `combineSchemas` is unchanged.
- [x] `apps/vscode/src/mapping.ts` passes its entries' paths to `installation.combineSchemaParts`. The extension's declared `@uncutsql/cli` range does not change (ADR 0044 Decision 4).
- [x] Any other schema directory reader SLO-01 found goes through `readSchemaDocuments` or `combineSchemaParts`. SLO-01 found none.
- [x] CLI tests (`libs/cli/tests`), PostgreSQL, with directories whose names sort against their needs: a child `a_child.uncut.sql` with `INHERITS` and with `ALTER TABLE … INHERIT` from `z_parent.uncut.sql`; a partition with `PARTITION OF` and with `ATTACH PARTITION`; `LIKE`; `OF type`; a column of an enum in `types.uncut.sql`; `app/users.uncut.sql` before `schemas.uncut.sql`; a grandchild that sorts before both. Each one loads through `check`, `generate` and `codegen`, and gives the model of the same statements in one file.
- [x] CLI tests: a statement that fails in a moved file is reported with that file's path and statement number by `check`; a two-file cycle is refused with `SchemaFileCycle`'s message naming both files, by `check` and `generate`; `format` of a directory prints in load order.
- [x] CLI tests: migrations whose files depend on each other against path order are not reordered (the failure is as today); a SQLite directory keeps path order.
- [x] Editor test (the extension host suite, `apps/vscode/tests/run.ts` and `host.cjs`, with a fixture folder under `apps/vscode/tests/fixtures/postgresql-order`): the mapping status of a project whose child file sorts before its parent is computed, not stale; a cycle keeps the last status.

**Status:** ✅ Done (2026-12-16). Tests in `libs/cli/tests/schema-load-order.test.ts`; the editor passes its paths to `combineSchemaParts`, tested in the extension host suite (`postgresql-order` fixture).
**Acceptance:** `pnpm verify` passes; the misnamed directories load in every command and in the editor's status; migrations and SQLite are unchanged.
**Depends on:** SLO-02
**Design:** ADR 0062 Decisions 1, 3.3 to 3.5 and 4.

### SLO-04 — `extract`: one part per table, load order

- [x] `libs/postgresql/src/extract.ts`: every table in its own part `6-tables/<schema>/<table>`; `home` goes. The `late` and `only` indexes of a partitioned table, their comments and the `ALTER INDEX … ATTACH PARTITION` statements that follow them go to `7-partition-indexes/<schema>/<root>`, in `fromDatabaseSchema`'s order; `7-views` becomes `8-views`, `8-late-functions` becomes `9-late-functions` (ADR 0062 Decisions 5.1 and 5.2, as SLO-01 recorded them).
- [x] `schemaParts` sorts the parts by `byPath`, then orders them with `orderSchemaDocuments` and the dialect's `schemaDependencies`, and returns them in that order (Decision 5.3). Correct `ExtractResult.parts`' comment in `libs/core/src/executor.ts` (Decision 5.5).
- [x] `checkReadBack` (`libs/postgresql-driver/src/extract.ts`) keeps reading the parts joined in `parts` order; its comment says the order is the directory reader's (Decision 5.4).
- [x] Unit tests (`libs/postgresql/tests/extract.test.ts`): replace "a table that inherits is written in the part of the parent that loads last" and the "sorted by path" assertion of "every part is a fixed point, and both concatenation orders read back" with: one part per table for multi-level and multiple inheritance and a two-level partition tree, a grandchild whose name sorts before its parents, the partition-index part; parts joined in `parts` order read back.
- [x] CLI test: `writeExtractedSchema` writes such parts as a directory, and `readSchemaDocuments` reads it back to the same model as the single file.
- [x] Native tests (`libs/postgresql-driver/tests/partitions.native.test.ts`, `inheritance.native.test.ts`): replace "extract writes a partition in the part of its parent, and it replays" by "extract writes each partition in its own part, and it replays", with the `extractTree` fixture plus a two-level `ON ONLY` index; add the same for inheritance with a child that sorts before its parent. Each replays natively from the single file and gives the inspected model. Done in SLO-04-1: the partition-index part is identified from `indexWritings`; a cycle between parts fails with an `EncodeError` naming them.
- [x] Amend ADR 0056 Decision 4.8 and the `extract` sentence of Decision 5.11, and ADR 0031 Decisions 5 (layout table, "Load order", replacing the ADR 0056 amendment) and 6 (self-check), each with a note naming ADR 0062.

**Status:** ✅ Done (2026-12-16). CLI read-back test in `libs/cli/tests/extract.test.ts`; ADR 0056 and ADR 0031 amended as listed above.
**Acceptance:** `pnpm verify` and the native PostgreSQL suite pass; an extracted inheritance child and partition are each in their own file; the directory and the single file both load.
**Depends on:** SLO-02
**Design:** ADR 0062 Decision 5, ADR 0031, ADR 0056.

### SLO-05 — Documentation, speed budget, release

- [x] `libs/cli/README.md` (schema directories: dependency order, path order tie-break, what orders files, `SchemaFileCycle`, migrations never reordered), `libs/postgresql/README.md` (what orders files; the `extract` layout), `libs/core/DEVELOPMENT.md` (the hook and the sort), `libs/postgresql/DEVELOPMENT.md`, the root README if it describes schema directories.
- [x] Run `pnpm bench:dialects` on the SLO-01 commit and the final commit in one session; record the result against the speed budget in `libs/postgresql/DEVELOPMENT.md`. Above budget, this task does not close.
- [x] Changesets: `@uncutsql/core` minor (hook, sort, `SchemaFileCycle`; `ExtractResult.parts` contract with a `Breaking:` line), `@uncutsql/cli` minor (directory order, `combineSchemaParts` parameter), `@uncutsql/postgresql` major with `Breaking:` lines for the `extract` layout and categories, `@uncutsql/postgresql-driver` patch, the VS Code extension patch.

**Status:** ✅ Done (2026-12-16). Docs and changesets are written. Both benchmark runs are recorded; the ordering case is 14.94× for 10× documents, above the original 12× and within the 20× the user raised the bound to (see [`libs/postgresql/DEVELOPMENT.md`](../../libs/postgresql/DEVELOPMENT.md#measured-at-slo-05)).
**Acceptance:** `pnpm verify` passes; the documentation matches ADR 0062; the budget check is recorded.
**Depends on:** SLO-03, SLO-04
**Design:** ADR 0062.

## Later, out of scope

- **Reorder statements instead of refusing a cycle** (the user's note): order the AST nodes of the combined documents, at the AST level rather than on `DatabaseSchema`, since replay order is what matters, so two files that need each other load when their statements can be interleaved.
- **Revisit `7-partition-indexes` once statements can be reordered** (user, 2026-12-16): the `ALTER INDEX … ATTACH PARTITION` statements name what they need, so they could move back into each partition's part and be placed by the statement-level order. The partitioned table's own indexes (`ON ONLY` and `late`) cannot: they must follow every partition without naming any, and moving them by an implicit rule would change the meaning of a hand-written directory (a partition created after a parent index gets a clone). Rule kept: a reorder only moves a statement that cannot run where it stands, never one whose meaning depends on its position. So these indexes keep a part that loads after the partitions.
- **More statement-time needs, each exact before it is added:** function calls in defaults, checks, index expressions, views and argument defaults (ADR 0023 Decision 5; resolution by argument types, so a name alone would over-approximate); sequences in `nextval` defaults and `OWNED BY` (ADR 0022); views and materialized views reading relations; extensions (ADR 0026); the subject of `CREATE INDEX`, `CREATE TRIGGER`, trigger functions, `COMMENT ON`, `DROP` and `ALTER` other than `ALTER TABLE`; a table's row type used as a column type; `%TYPE`; `CREATE SCHEMA` elements (schema objects roadmap, PGO-03) and the statements later PostgreSQL roadmaps add (invariant 12).
- **SQLite needs** (subjects of `CREATE INDEX`, `CREATE TRIGGER` and views) once subjects are covered.
- **A cycle as a diagnostic in the editor**, on the statements of each file, with the language server (ADR 0058).
- **`search_path` other than the subset's default** in name resolution.
