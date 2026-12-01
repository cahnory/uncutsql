# Multi-dialect roadmap

## Goal and scope

Support SQL engines beyond SQLite without duplicating dialect packages. The core sequence is **SQLite → PostgreSQL → MySQL → DuckDB**. Compatibility targets (MariaDB, Cloudflare D1, libSQL/Turso) are assembled from their closest base implementation and describe only how they differ.

The first objective is not a second dialect. It is a grammar that can be composed: a derived dialect replaces, adds or removes a rule, and every dependent rule and inferred AST type picks up the change. PostgreSQL is the first real consumer of that capability and the main test of the architecture. Compatibility targets come later, driven by demonstrated demand.

Effect is already the runtime foundation (`Codec` decode/encode, the `Dialect` interface, CLI composition). This roadmap does not reopen that decision. It does require performance measurements because the language service depends on parser latency.

## Architectural invariants

1. Dependencies point toward reusable foundations. A base dialect never imports, tests for or branches on its derivatives. Shared family components are extracted only when two real implementations justify them.
2. No modified copies or synchronized forks of a dialect. A derived target expresses its differences and inherits improvements to everything it shares.
3. Grammar overrides propagate transitively. Replacing a rule must affect every parent rule in the derived dialect, including inferred AST types. Overriding a rule must not depend on mutating module-level constants or a global registry.
4. Grammar rules are composed through typed factories with explicit parameters, following the existing pattern (`caseExpression(expression)`, `functionCall(expression)`). Do not express grammar rules as Effect services in the `R` channel unless an ADR demonstrates a benefit; doing so would leak into every parent codec type.
5. Independent dialects and targets coexist in the same process without shared mutable state or configuration leakage.
6. Parsing and encoding remain symmetrical for every rule, including rules added or replaced by a derived dialect.
7. Core stays dialect-neutral. It never interprets SQL text, type names or dialect identifiers. Migration strategy (rebuild, granular ALTER, transactional or implicit-commit DDL) belongs to each dialect's lowering.
8. Dialects do not import drivers. Execution, transactions and provider restrictions belong to driver/provider packages.
9. Adding a dialect that satisfies the semantic contract requires no change to the TypeScript mapper or generators (codegen invariant 4). A genuinely new kind of data extends the general semantic vocabulary explicitly.
10. Unsupported target capabilities produce actionable diagnostics, never silently invalid migrations.

## Concepts

Introduce each concept only when a concrete target requires it.

| Concept  | Responsibility                                       | First target requiring it                                                                                                                                       |
| -------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dialect  | Syntax, grammar, AST, formatting                     | PostgreSQL                                                                                                                                                      |
| Engine   | Database semantics, capabilities, migration strategy | Lowering plus driver, see [ADR 0007](../adr/0007-engine-version-capability-contracts.md)                                                                        |
| Version  | Feature availability and behavior changes            | No contract until one dialect supports two versions ([ADR 0007 Decision 3](../adr/0007-engine-version-capability-contracts.md#decision-3--no-version-contract)) |
| Provider | Deployment and execution restrictions                | Cloudflare D1                                                                                                                                                   |
| Target   | Effective combination of the above                   | First target combining two concepts                                                                                                                             |

Turso (provider) and libSQL (engine) remain distinct. Name the exact engine and version supported.

## Milestones

| ID     | Owner                      | Depends on     | Deliverable                                                       | Relative effort | Status  |
| ------ | -------------------------- | -------------- | ----------------------------------------------------------------- | --------------- | ------- |
| DIA-01 | Workspace                  | —              | Source audit, performance baseline and ADR                        | Medium          | ✅ Done |
| DIA-02 | Codec / SQLite             | DIA-01         | Rule composition proof of concept                                 | Medium–high     | ✅ Done |
| DIA-03 | SQLite                     | DIA-02         | SQLite grammar assembled from factories, no behavior change       | High            | ✅ Done |
| DIA-04 | PostgreSQL (new)           | DIA-03         | Representative PostgreSQL schema subset: parse, format, model     | High            | ✅ Done |
| DIA-05 | PostgreSQL / driver (new)  | DIA-04         | PostgreSQL migration lowering and execution                       | High            | ✅ Done |
| DIA-06 | PostgreSQL                 | DIA-04         | PostgreSQL semantic resolution and code generation                | Medium          | ✅ Done |
| DIA-07 | Core / CLI                 | DIA-05         | Engine, version and capability contracts justified by two engines | Medium          | ✅ Done |
| DIA-08 | Workspace                  | DIA-05, DIA-06 | Extraction of shared components and reusable conformance suite    | Medium          | ✅ Done |
| DIA-09 | VS Code / language service | DIA-04         | Language service selects the dialect                              | Medium          | ✅ Done |
| DIA-10 | MySQL (new)                | DIA-07, DIA-08 | MySQL dialect, lowering, driver and semantics                     | High            | ✅ Done |
| DIA-11 | MariaDB                    | DIA-10         | MariaDB as a composed MySQL-family target                         | Medium          | ✅ Done |
| DIA-12 | Provider / SQLite driver   | DIA-07         | Cloudflare D1 provider target                                     | Medium          | ✅ Done |
| DIA-13 | SQLite family              | DIA-07         | libSQL engine target                                              | Low–medium      | ✅ Done |
| DIA-14 | DuckDB (new)               | DIA-08         | DuckDB dialect and analytical types                               | High            | ✅ Done |

```mermaid
flowchart TD
    D1[DIA-01 Audit] --> D2[DIA-02 Composition PoC]
    D2 --> D3[DIA-03 SQLite factories]
    D3 --> D4[DIA-04 PostgreSQL subset]
    D4 --> D5[DIA-05 PostgreSQL migrations]
    D4 --> D6[DIA-06 PostgreSQL semantics]
    D4 --> D9[DIA-09 Language service]
    D5 --> D7[DIA-07 Engine contracts]
    D5 --> D8[DIA-08 Shared components]
    D6 --> D8
    D7 --> D10[DIA-10 MySQL]
    D8 --> D10
    D10 --> D11[DIA-11 MariaDB]
    D7 -.-> D12[DIA-12 D1]
    D7 -.-> D13[DIA-13 libSQL]
    D8 --> D14[DIA-14 DuckDB]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class D1,D2,D3,D4,D5,D6,D7,D8,D9,D10,D11,D12,D13,D14 done
```

Dotted arrows mark opportunistic compatibility targets. They are not prerequisites for the core sequence. Green nodes are done, yellow nodes are in progress; the Status column and the `class` lines of the diagram are updated when a milestone starts or closes.

### DIA-01 — Source audit, performance baseline and ADR

- [x] Map how SQLite codecs depend on each other: module-level constants imported directly versus parameterized factories. Identify recursive rules (expressions, queries, subqueries) and how cycles are currently resolved. (DIA-01-2: `docs/dialects-audit.md`, section "Grammar coupling".)
- [x] Identify the rules a second dialect would most likely replace (identifiers and quoting, type names, column definition, constraints, expressions, statement headers). (DIA-01-2: `docs/dialects-audit.md` §3.)
- [x] Audit the `Dialect` contract, the CLI plugin loading, the `sqlite-driver` boundary, the semantic contract consumed by codegen and the language service's SQLite assumptions. (DIA-01-3: `docs/dialects-audit.md`, section "Integration boundaries".)
- [x] Measure a baseline: parse and format throughput on the demo schemas and a large synthetic schema, and language-service latency for diagnostics and Outline. (DIA-01-1: `pnpm bench:dialects`, results in `docs/dialects-baseline.md`.)
- [x] Record an ADR covering the composition mechanism (factories versus alternatives), type propagation, recursion, package boundaries and conformance testing. (DIA-01-4: [ADR 0002](../adr/0002-multi-dialect-grammar-composition.md), including the DIA-02 go/no-go criteria and the roadmap validation.)

**Acceptance:** the ADR is grounded in source, identifies actual coupling and records reproducible benchmark numbers.

### DIA-02 — Rule composition proof of concept

- [x] Turn one real chain into parameterized factories, for example `Expression → ColumnConstraint → ColumnDefinition → CreateTable`. (DIA-02-5: constraint, column-definition and CREATE TABLE factories over an `ExpressionGrammar<Self>`, with constant classification as member data and a `columnConstraints` override. DIA-02-6: table constraints, table definition, CREATE TABLE and schema rules are generic factories; the published codecs come from the default instance.)
- [x] Build a test-only mini-dialect that replaces one rule (for example a different identifier quoting or an extra column constraint) and extends its AST type. (DIA-02-7: `libs/sqlite/tests/fixtures/mini-dialect.ts` adds `ARRAY[…]` and `COMMENT`, removes `Collate`. Limit found: TypeScript infers no type argument of a call that passes one, so the expression override is annotated (`PrimaryExpressionsOverride<MiniExpression>`) instead of calling `sqliteGrammar<MiniExpression>(…)`.)
- [x] Check with compile-only tests that the extended AST type is inferred up to `CreateTable` without casts. (DIA-02-7: `tests/types.typecheck.ts`.)
- [x] Resolve at least one recursive rule safely through the factories. (DIA-02-1: `lazy` combinator in `@uncutsql/codec`. DIA-02-2: expression and query AST types generic in `Self`. DIA-02-3: `expressionRule` member record and `sqliteGrammar(overrides?)` tying expression ↔ query with `lazy`, [record](../dialects-poc.md#after-dia-02-3-expression-factory-and-sqlitegrammar). DIA-02-4: queries built once per assembly by `queryFamily`, no rebuild during decode or encode, load-time import cycle removed.)
- [x] Show that SQLite and the mini-dialect coexist in the same process and that round trips stay symmetrical. (DIA-02-7: table-driven conformance harness in `libs/sqlite/tests/conformance.test.ts`, run for both assemblies, plus a coexistence test keeping the SQLite corpus byte-identical.)

**Acceptance:** a decision gate. Proceed with DIA-03 only if type inference, recursion and runtime cost are acceptable. Otherwise revise the ADR.

**Gate outcome (DIA-02-8, 2026-11-29): go.** G1–G7 pass ([record](../dialects-poc.md#dia-02-decision-gate)): instantiations +41.0 %, check time +46.5 %, demo parse −41.7 %, synthetic parse −47.7 %, assembly build 0.3 ms median (`scripts/bench/grammar-assembly.ts`); ADR 0002 accepted, DIA-03 may start.

### DIA-03 — SQLite grammar assembled from factories

**Design:** DIA-03-3 is done. ADR 0002 records the [DIA-03 conversion plan](../adr/0002-multi-dialect-grammar-composition.md#dia-03-conversion-plan): a non-generic `lexicon` hook with a per-assembly lexical record (Decision 7), fixed trivia, quoting and operator tables (Decision 8), statement kinds as a member record (Decision 9), the type-cost rule with the G2 ceiling of 93,789 instantiations and fallbacks F1–F3 (Decision 10), and breaking changes listed in `libs/sqlite/DEVELOPMENT.md` (Decision 11). Each slice's measurements are in `docs/dialects-poc.md`.

- [x] Assemble the SQLite grammar from factories, with the published codecs as one instance.
  - DIA-03-1: CREATE TABLE AS, INDEX, VIEW and TRIGGER are generic in `Self` and built over each grammar's own expression and queries, [record](../dialects-poc.md#dia-03-schema-statements-over-the-grammars-expression).
  - DIA-03-2: `tableConstraints` override, mirroring `columnConstraints`; 98,555 instantiations, over G2, [record](../dialects-poc.md#dia-03-2-table-constraint-override).
  - DIA-03-4 (slice 1): non-generic `sqliteGrammar` implementation recovers the type cost (93,696, under the ceiling), [record](../dialects-poc.md#dia-03-4-type-cost-recovery).
  - DIA-03-5 (slice 2): `SqliteLexicon`, name factories and the `SqliteLexical` record; `operators/` no longer imports `codecs/`, [record](../dialects-poc.md#dia-03-5-lexicon-name-factories-and-the-operators-boundary).
  - DIA-03-6 (slice 3): DDL and type-name leaves on the lexical record; grammars expose `lexicon` and `lexical`, [record](../dialects-poc.md#dia-03-6-ddl-and-type-name-leaves-on-the-lexical-record).
  - DIA-03-7 (slice 4): the expression family reads its names from the record, [record](../dialects-poc.md#dia-03-7-expression-family-on-the-lexical-record).
  - DIA-03-8 (slice 5): constraints and CREATE TABLE on the record; the full-chain test moved to DIA-03-10 for its type cost, [record](../dialects-poc.md#dia-03-8-constraints-and-create-table-on-the-lexical-record).
  - DIA-03-9 (slice 6): query family and INDEX/VIEW/TRIGGER on the record; the transitional default record is deleted, [record](../dialects-poc.md#dia-03-9-query-family-and-indexviewtrigger-on-the-lexical-record).
  - DIA-03-10 (slice 7): `lexicon` override hook; the mini-dialect reserves ARRAY, [record](../dialects-poc.md#dia-03-10-lexicon-hook).
  - DIA-03-11-a: F1 measured and rejected (98 over the ceiling); the ADR applies F2 to slice 8 and drops slice 9, [record](../dialects-poc.md#dia-03-11-a-f1-member-record-parameter-rejected).
  - DIA-03-11-b (slice 8 under F2): statement kinds as an internal member record exposed as `statements`, [record](../dialects-poc.md#dia-03-11-b-statement-kind-record).
- [x] Keep public exports stable where practical. Breaking changes are acceptable before release but must be documented. (Listed under "Breaking changes" in `libs/sqlite/DEVELOPMENT.md`.)
- [x] Re-run benchmarks and compare them with the DIA-01 baseline. (DIA-03-12: every runtime figure is faster than the DIA-01 baseline; 93,661 instantiations, 128 under the ceiling, [record](../dialects-poc.md#dia-03-12-benchmarks-and-closure).)

**Acceptance:** `pnpm check` passes, native SQLite tests and the demo are unchanged, and no measured regression goes unexplained.

**Outcome:** met. Every ADR 0002 slice 10 and end-of-DIA-03 threshold passes, and every regression is explained in the [DIA-03-12 record](../dialects-poc.md#dia-03-12-benchmarks-and-closure). DIA-03 is closed.

### DIA-04 — Representative PostgreSQL schema subset

**Design:** DIA-04-1 is done. [ADR 0003](../adr/0003-postgresql-schema-subset.md) records the package layout, the lexical layer, the exact subset, the expression and query scope, the core namespace extension, native tests against PostgreSQL 18.7 (embedded binary), the conformance harness and 11 implementation slices.

- [x] Scaffold `@uncutsql/postgresql` depending only on core and codec. (DIA-04-2.)
- [x] Parse and format a bounded subset: schemas, CREATE TABLE, common built-in types, column and table constraints, CREATE INDEX, sequences or identity columns, and views if the subset permits. (Lexical layer DIA-04-4, type names DIA-04-5, expressions and `postgresqlGrammar()` DIA-04-6, CREATE SCHEMA and CREATE TABLE DIA-04-7, CREATE INDEX DIA-04-10, queries DIA-04-11, views DIA-04-12. Identity columns replace sequences. Every out-of-scope form is a committed parse error naming it, with fixtures under `tests/fixtures/schema/`.)
- [x] Implement `toDatabaseSchema` and `fromDatabaseSchema` with real namespaces. (Core namespace extension DIA-04-3; PostgreSQL model DIA-04-9, with indexes and views added by DIA-04-10 and -12. Unqualified names resolve to the predefined `public` namespace.)
- [x] Reuse SQLite-family rules only where the grammar is genuinely identical. Otherwise implement PostgreSQL rules independently. (No SQLite code is reused: trivia, quoting and precedence differ, ADR 0003 Decision 4. The duplicated helpers are DIA-08 extraction candidates.)
- [x] Test against a native PostgreSQL in a pinned version. (DIA-04-8: `embedded-postgres` 18.7, one cluster per process, `UNCUTSQL_POSTGRES_URL` and `UNCUTSQL_POSTGRES=off` honored; harness in `libs/postgresql/tests/native/`.)

**Acceptance:** round trips and JSON restoration pass. Core needs no PostgreSQL-specific code. Any core extension is general-purpose and justified.

**Outcome:** met. Round trips and JSON restoration pass in the conformance and native suites, and `libs/core/src` has no PostgreSQL-specific code. DIA-04 is closed.

### DIA-05 — PostgreSQL migration lowering and execution

**Design:** DIA-05-1 is done. [ADR 0004](../adr/0004-postgresql-migrations-and-driver.md) records the plan type and lowering per procedure with explicit derived constraint names, the unsupported-change diagnostics, dependency ordering, the single-transaction envelope, drop guards, the `@uncutsql/postgresql-driver` package, the CLI connection and the native test plan. DIA-05-9-a revised it to add an optional `Dialect.emptyDatabaseSchema`, so the first `generate` has a valid baseline.

- [x] Lower core procedures into granular ALTER statements, with explicit diagnostics for unsupported changes. (DIA-05-2 derived names and canonical model; DIA-05-3 plan, lowering of whole objects and the transaction envelope; DIA-05-4 table and column alterations, with casts checked against `pg_cast`; DIA-05-5 constraint, identity and generation changes and drop guards. Every Decision 1 code has an `unsupported/<case>` fixture.)
- [x] Use transactional DDL. Order operations around dependencies (constraints, indexes, views, sequences). (DIA-05-3, DIA-05-5: every Decision 2 phase has an ordering assertion.)
- [x] Add a PostgreSQL driver package and connect it to the CLI apply, lock and drift-detection workflow. (DIA-05-6 connection and script protocol; DIA-05-7 live introspection and catalog fingerprint; DIA-05-8 history table, advisory lock and `executor`; DIA-05-9-b `emptyDatabaseSchema`; DIA-05-9 official plugin entry and CLI end-to-end test in `apps/demo/tests/postgresql.test.ts`.)

**Acceptance:** generated migrations run against native PostgreSQL. The CLI workflow is the same as for SQLite apart from adapter selection.

**Outcome:** met (DIA-05-10). `pnpm check` and the three native suites pass; core and the CLI have no PostgreSQL dependency, and the CLI PostgreSQL test runs the same sequence as the SQLite apply tests. DIA-05 is closed.

### DIA-06 — PostgreSQL semantic resolution and code generation

**Design:** DIA-06-1 is done. [ADR 0005](../adr/0005-postgresql-semantic-resolution.md) records the type mapping (with `opaque` and a diagnostic for `interval` and arrays), column, key, foreign-key and view facts, the resolver's packaging and the PostgreSQL codegen demo.

- [x] Resolve PostgreSQL semantic facts into the existing semantic contract. (DIA-06-2 column types; DIA-06-3 columns; DIA-06-4 keys, foreign keys and `resolveSemanticSchema`; DIA-06-5 the `dialect` record. Native probes narrowed ADR 0005's "length check included": type modifiers apply at insert time, so only literal defaults that fit are usable; DIA-06-7 amended the ADR sentence.)
- [x] Generate Kysely and Effect SQL output for a PostgreSQL demo schema without changing the mapper or generators. (DIA-06-6: `apps/demo/examples/codegen-postgresql/`, PostgreSQL section in `docs/codegen.md`.)
- [x] If a new kind of data requires it, extend the general semantic vocabulary rather than adding dialect switches. (No new kind was needed: `uuid`, `interval` and arrays map to existing kinds or to `opaque`.)

**Acceptance:** codegen invariants hold, verified by the existing architectural conformance checks.

**Outcome:** met. The four ADR 0005 Decision 6 proofs pass: no change to the semantic contract, mapper or generators since the ADR, `check-codegen-boundaries` passes, no PostgreSQL terms in the generators, and the SQLite demo outputs are byte-identical. DIA-06 is closed.

### DIA-07 — Engine, version and capability contracts

**Design:** DIA-07-1 is done. [ADR 0007](../adr/0007-engine-version-capability-contracts.md) inventories the differences SQLite and PostgreSQL actually use and adds no core type. `supportsDropGuards` stays a flag. Rebuild versus ALTER, transactional DDL and namespaces stay in lowering and drivers. Version checks stay in drivers. Header comments and the transaction envelope become documented conventions. DIA-12 starts from the existing executor contract, a dialect record composed from SQLite's exports and a rule for the identity string. DIA-07-2 is done: core documents the drop-guard and executor contracts, and the CLI documents its migration header lines and tests the drop-guard prompt and down-unavailable reason. DIA-07-3 is done: the SQLite and PostgreSQL READMEs document their migration script formats, the driver READMEs state the engine version and its enforcement, and driver tests cover the header set.

- [x] Extract from SQLite and PostgreSQL the capability differences actually used: transactional DDL, rebuild versus ALTER, drop guards, namespaces. (ADR 0007 Decision 1; DIA-07-1)
- [x] Replace isolated flags such as `supportsDropGuards` with a capability profile if two engines justify it. (Flag kept, no profile: ADR 0007 Decision 2; DIA-07-2)
- [x] Define the minimal provider contract needed by DIA-12, without implementing a provider yet. (ADR 0007 Decision 5; DIA-07-4)

**Outcome:** met. No core type was added, and each contract has a real or scheduled consumer: the drop-guard flag and executor contract have existing consumers, and the provider seam is scheduled for DIA-12. DIA-07 is closed.

**Acceptance:** each contract has at least two real consumers or a scheduled consumer. No speculative concept.

### DIA-08 — Shared components and conformance suite

**Design:** DIA-08-1 is done. [ADR 0008](../adr/0008-shared-components-and-conformance-suite.md) compares every extraction candidate of ADRs 0002–0005. Only the precedence memo (to `@uncutsql/codec`) and the drivers' migration-run validation (to `@uncutsql/core`) are identical; the lexer helpers, guards, warnings, envelopes, history tables, view closures, harnesses and semantic tables stay per package. It also specifies the private `@uncutsql/conformance` package: grammar and model checks run from each dialect, native migrations through each driver's executor, and coexistence from the demo; the ADR lists the boundary-script edges. Implementation follows slices DIA-08-2 to DIA-08-6.

**Progress:**

- DIA-08-2 is done: `memoizeByPrecedence` now comes from `@uncutsql/codec`, and both drivers' `runMigrations` validate runs with core's `migrationRun`, `continuesRun` and `nextMigration`. SQLite type-check instantiations are unchanged at 94,153 ([record](../dialects-poc.md#dia-08-2-precedence-memo-and-migration-run-validation)).
- DIA-08-3 is done: the private `@uncutsql/conformance` package provides the grammar checks and isolation helpers, which both dialect conformance files now call with unchanged rule sets; no dialect source changed ([record](../dialects-poc.md#dia-08-3-conformance-package-and-grammar-checks)).
- DIA-08-4 is done: `modelConformance` checks model JSON restoration, empty diff and no procedures on each dialect's schema corpus, exported unpublished as `./conformance`; SQLite gains five valid schema fixtures and passes without divergence ([record](../dialects-poc.md#dia-08-4-model-checks-and-corpus-exports)).
- DIA-08-5 is done: `migrationConformance` runs every corpus schema through each driver's executor (up, teardown, re-apply, rollback). SQLite and PostgreSQL pass without divergence, and `UNCUTSQL_POSTGRES=off` skips the PostgreSQL checks with its reason ([record](../dialects-poc.md#dia-08-5-native-migrations-through-the-executors)).
- DIA-08-6 is done: `coexistence` checks from the demo that SQLite and PostgreSQL outputs stay byte-identical when interleaved in both orders, and that their grammar instances are independent ([record](../dialects-poc.md#dia-08-6-coexistence-and-closure)).

- [x] Extract components that SQLite and PostgreSQL implement identically. (DIA-08-2.)
- [x] Provide a reusable conformance suite per dialect: round trip, JSON restoration, empty diff after restoration, migrations executed natively. (DIA-08-3 to DIA-08-6.)

**Acceptance:** both dialects pass the shared suite. Nothing extracted has only one consumer.

**Outcome:** met (DIA-08-6). Both dialects pass the shared grammar, model, native and coexistence checks, and each extracted helper has two consumers: the precedence memo both dialects, the migration-run validation both drivers. DIA-08 is closed.

### DIA-09 — Language service selects the dialect

**Design:** DIA-09-1 is done. [ADR 0006](../adr/0006-language-service-dialect-selection.md) records the dialect-neutral language-service contract in core, the `languageService` export loaded from the configured dialect with the bundled SQLite default, the PostgreSQL service and its source-map additions, the SQLite migration and its breaking changes, and the test plan with an extension-host folder per dialect. Implementation follows its slices DIA-09-2 to DIA-09-7.

**Progress:**

- DIA-09-2: core exports the neutral contract with `referenceAt` and `definitions`; the CLI exports `loadLanguageService`.
- DIA-09-3: `@uncutsql/sqlite` exports `languageService` on the core contract (breaking changes in `libs/sqlite/DEVELOPMENT.md`). An interleaved A/B puts its latency within 5 % of the previous `analyzeSchema`.
- DIA-09-4: the extension selects the service per project from the configured dialect, with the bundled SQLite service as default and no fallback on a failed load; one-time load cost about 12–13 ms.
- DIA-09-5: `libs/postgresql` emits the ADR 0006 Decision 3 source-map nodes (`QualifiedName`, `ReferencesClause`, `ReferencedColumns`).
- DIA-09-6: `@uncutsql/postgresql` exports `languageService`; `analyze` costs about one parse (latency in `docs/dialects-baseline.md`, "PostgreSQL language service (DIA-09)").

- DIA-09-7: the extension-host test adds a `postgresql` folder (Outline, cross-file F12 with folding and `public`, a diagnostic that clears) from `apps/vscode/tests/fixtures/postgresql/`.

- [x] Make the language service and VS Code extension select the parser from project configuration.
- [x] Support diagnostics and Outline for PostgreSQL. Foreign key navigation if the shared model allows it.

**Acceptance:** the extension-host test covers one schema in each dialect.

**Outcome:** met. `check:editor` covers one schema in each dialect (`sqlite` and `postgresql` folders) plus the loose, relative and no-service folders, and `pnpm check` passes. DIA-09 is closed.

### DIA-10 — MySQL

**Design:** DIA-10-1 is done. [ADR 0009](../adr/0009-mysql-schema-subset.md) records the MySQL schema subset: the pinned MySQL 8.4 LTS server, the `@uncutsql/mysql` package and its lexical layer, the bounded subset, charsets and collations in existing model fields, databases as namespaces, the native test harness and conformance adoption. Implementation follows its slices DIA-10-2 to DIA-10-11. Lowering, implicit commits, the driver and semantic resolution are left to follow-up ADRs. DIA-10-12 is done: [ADR 0010](../adr/0010-mysql-migrations-and-driver.md) records MySQL lowering with explicit names, per-statement progress and resumption across implicit commits without a core change, `CHECK`-based drop guards, the `dialect` record, the `@uncutsql/mysql-driver` package, the partial-failure tests and 10 implementation slices. DIA-10-13 is done: [ADR 0011](../adr/0011-mysql-semantic-resolution.md) records MySQL semantic resolution into the unchanged vocabulary (type mapping, column facts under the insert-time rule, `AUTO_INCREMENT` and generated-column policies, keys and foreign keys across databases, unsupported views), the MySQL codegen demo with its invariant-9 proofs, native probes and 5 implementation slices.

**Progress:**

- DIA-10-2 is done: `@uncutsql/mysql` provides the trivia codec, with committed errors for `/*!`, `/*+` and unterminated comments; its 33 tests pass and `libs/mysql` type-checks at 6,586 instantiations ([record](../dialects-poc.md#dia-10-2-package-scaffold-and-trivia)).
- DIA-10-3 is done: `@uncutsql/mysql/tokens` provides the lexical layer (keywords, lexicon, names, strings, numbers, operators); `libs/mysql` type-checks at 8,647 instantiations ([record](../dialects-poc.md#dia-10-3-lexical-layer)).
- DIA-10-4 is done: `libs/mysql` provides the type-name codec, the canonical `dataType` model value and the static charset/collation table with its diagnostics; it type-checks at 23,292 instantiations ([record](../dialects-poc.md#dia-10-4-type-names-and-charsets)).
- DIA-10-5 is done: `libs/mysql` provides the expression family over a precedence member record, the cast types and the first `mysqlGrammar()` assembly; it type-checks at 30,788 instantiations ([record](../dialects-poc.md#dia-10-5-expressions-and-the-first-assembly)).
- DIA-10-6 is done: `libs/mysql` parses and formats CREATE DATABASE, CREATE TABLE and schema documents, with fixtures and grammar conformance; it type-checks at 38,981 instantiations ([record](../dialects-poc.md#dia-10-6-create-database-create-table-and-the-schema-document)).
- DIA-10-7 is done: `libs/mysql` runs its native checks (version, keywords, collations, acceptance oracle, formatting fidelity) against a downloaded, pinned MySQL 8.4.13.1; it type-checks at 45,150 instantiations ([record](../dialects-poc.md#dia-10-7-native-harness)).
- DIA-10-8 is done: `libs/mysql` maps documents to the shared model and back (databases, tables, constraints, indexes, resolved charsets), with model conformance and native model fidelity; it type-checks at 48,345 instantiations ([record](../dialects-poc.md#dia-10-8-model-databases-tables-constraints-and-charsets)).
- DIA-10-9 is done: `libs/mysql` parses `CREATE [UNIQUE] INDEX` and maps every index form to one `DatabaseIndex`, with MySQL's derived `UNIQUE` names confirmed natively; it type-checks at 49,024 instantiations ([record](../dialects-poc.md#dia-10-9-indexes)).
- DIA-10-10 is done: `libs/mysql` parses `CREATE VIEW` and its query and maps views across declared databases to the model, with native `VIEW_DEFINITION` equality and model fidelity; it type-checks at 53,077 instantiations ([record](../dialects-poc.md#dia-10-10-views)).
- DIA-10-11 closes the schema subset of [ADR 0009](../adr/0009-mysql-schema-subset.md): the native suite and greps pass, and no code changed. Lowering with implicit commits, the driver, semantic resolution and the language service need follow-up ADRs ([record](../dialects-poc.md#dia-10-11-closure-of-the-schema-subset)).
- DIA-10-14 is done (ADR 0010 slice 1): `libs/mysql` derives `CHECK`, foreign-key and supporting-index names as the server does, names derived `UNIQUE` keys after foreign-key keys, reports index-name collisions and provides `canonicalDatabaseSchema`; it type-checks at 58,198 instantiations ([record](../dialects-poc.md#dia-10-14-derived-names-supporting-indexes-and-the-canonical-form)).
- DIA-10-15 is done (ADR 0010 slice 2): `libs/mysql` lowers and encodes database, whole-table and view migrations, which migrate every valid fixture natively; table alterations and renames give a temporary `UnsupportedAlteration`. It type-checks at 61,854 instantiations ([record](../dialects-poc.md#dia-10-15-plan-encoder-and-whole-object-lowering)).
- DIA-10-16 is done (ADR 0010 slice 3, part 1): `libs/mysql` lowers table renames and column and index alterations, one `ALTER TABLE` per table, natively checked up and down; charset and constraint changes still give `UnsupportedAlteration`. It type-checks at 63,724 instantiations ([record](../dialects-poc.md#dia-10-16-table-renames-column-changes-and-index-changes)).
- DIA-10-17 is done (ADR 0010 slice 3, part 2): `libs/mysql` lowers charset and collation changes to explicit `MODIFY COLUMN`s and `DEFAULT CHARACTER SET`, never `CONVERT TO`, natively checked both ways; only constraint changes still give `UnsupportedAlteration`. It type-checks at 63,625 instantiations ([record](../dialects-poc.md#dia-10-17-charset-and-collation-changes)).
- DIA-10-18 is done (ADR 0010 slice 4): `libs/mysql` lowers primary-key, `CHECK` and foreign-key changes through the physical constraint set (foreign keys in phases 4 and 9), drop guards as leading `CHECK`s, and exports the `dialect` record; `UnsupportedAlteration` is gone. It type-checks at 66,357 instantiations ([record](../dialects-poc.md#dia-10-18-constraints-drop-guards-and-the-dialect-record)).
- DIA-10-19 is done (ADR 0011 slice 1): `libs/mysql` resolves every type name to its semantic domain, and native probes 1 to 5 pass on MySQL 8.4.13.1; it type-checks at 67,028 instantiations ([record](../dialects-poc.md#dia-10-19-semantic-column-types)).
- DIA-10-20 is done (ADR 0011 slice 2): `libs/mysql` resolves column facts (nullability, defaults under the insert-time rule, write policies, computed storage), and native probes 6 to 13 pass; probe 10 led to the amendment that `AUTO_INCREMENT` implies NOT NULL. It type-checks at 68,285 instantiations ([record](../dialects-poc.md#dia-10-20-column-facts)).
- DIA-10-21 is done (ADR 0011 slice 3): `libs/mysql` exports `resolveSemanticSchema` (keys, same-order foreign keys across databases, views as `unsupported`, default-database warnings), not yet on the `dialect` record; native probe 14 passes. It type-checks at 68,938 instantiations ([record](../dialects-poc.md#dia-10-21-keys-foreign-keys-views-and-the-semantic-schema)).
- DIA-10-22 is done (ADR 0011 slice 4): the `dialect` record carries `resolveSemanticSchema` as a required member, and the CLI reaches the MySQL resolver by path in a test; it type-checks at 68,993 instantiations ([record](../dialects-poc.md#dia-10-22-dialect-wiring)).
- DIA-10-23 is done (ADR 0011 slice 5): ADR 0011 is fully implemented. The MySQL codegen demo generates Kysely types and Effect SQL models with the unchanged mapper and generators, and the invariant-9 proofs hold; instantiations are unchanged at 68,993 ([record](../dialects-poc.md#dia-10-23-codegen-demo-and-closure)).
- DIA-10-24 is done (ADR 0010 slice 5): `@uncutsql/mysql-driver` provides target parsing and redaction, verified session setup, the 8.4 version check, `lower_case_table_names` handling and the script protocol with guard forms; the harness gains `target` and `withTarget`. `libs/mysql` type-checks at 68,966 instantiations ([record](../dialects-poc.md#dia-10-24-driver-scaffold-connection-and-script-protocol)).
- DIA-10-25 is done (ADR 0010 slice 6): `@uncutsql/mysql-driver` reads the live canonical model and the catalog fingerprint, and refuses unsupported live objects; canonical equality holds for all 13 valid fixtures. `libs/mysql` type-checks at 69,313 instantiations, the driver at 59,631 ([record](../dialects-poc.md#dia-10-25-live-introspection-and-fingerprint)).
- DIA-10-26 is done (ADR 0010 slice 7): `@uncutsql/mysql-driver` exports `executor` (apply, checkpoint, rollback) with the history and progress tables and `GET_LOCK`, without resumption; `migrationConformance` passes for MySQL. `libs/mysql` type-checks at 69,330 instantiations, the driver at 63,639 ([record](../dialects-poc.md#dia-10-26-execution)).
- DIA-10-27 is done (ADR 0010 slice 8, part 1): a failed or interrupted `apply` resumes forward through the progress rule of `src/progress.ts`; partial-failure tests 1–5 pass. The driver type-checks at 66,194 instantiations ([record](../dialects-poc.md#dia-10-27-partial-failure-and-resumption)).
- DIA-10-28 is done; ADR 0010 slice 8 is complete: a partial rollback resumes under `down` only, a failed final verification is retried, and a failed drop guard removes the earlier guards and records nothing; partial-failure tests 6–9 pass. The driver type-checks at 67,019 instantiations ([record](../dialects-poc.md#dia-10-28-down-resumption-guards-and-lock-wait)).
- DIA-10-29 is done (ADR 0010 slice 9): `init` offers the MySQL dialect and driver, and the CLI runs the full workflow, a partial failure and its resumption against native MySQL with no CLI change; MySQL joins the coexistence checks. `apps/demo` type-checks at 168,310 instantiations ([record](../dialects-poc.md#dia-10-29-cli-and-end-to-end)).
- DIA-10-30 is done (ADR 0010 slice 10, closure): the four greps are empty and the native suites pass; no source changed ([record](../dialects-poc.md#dia-10-30-closure)).

- [x] Implement the dialect, lowering, driver and semantic resolution (dialect DIA-10-2 to -11, lowering DIA-10-14 to -18, driver DIA-10-24 to -28, semantic resolution DIA-10-19 to -23, ADR 0011 complete; CLI DIA-10-29).
- [x] Handle implicit DDL commits explicitly: partial failure, resumption and diagnostics. Model charsets and collations (implicit commits DIA-10-26 to -29, partial-failure tests 1–9; charsets and collations DIA-10-4, -8, -17).

**Acceptance:** shared conformance suite, plus partial-failure tests against native MySQL.

**Outcome:** met. The shared conformance suite passes for grammar, model, migration and coexistence; partial-failure tests 1–9 pass against native MySQL 8.4.13.1; core and the CLI are unchanged except the `supportsDropGuards` doc comment. The MySQL language service (ADR 0009 follow-up) is outside DIA-10's checklist and remains open. DIA-10 is closed.

### DIA-11 — MariaDB

- [x] Assemble MariaDB from MySQL-family components, overriding only what differs.
- [x] If MySQL and MariaDB diverge significantly, prefer a shared family package to a direct dependency. ADR 0012 Decision 4 chose direct hooks without a family package; the re-evaluation trigger was not met.

**Acceptance:** the MySQL package contains no MariaDB-specific code. Tests run against a pinned MariaDB version.

**Design:** [ADR 0012](../adr/0012-mariadb-target.md) (DIA-11-1):

- it pins MariaDB 12.3.4 (12.3 LTS) and inventories the divergences from MySQL 8.4 layer by layer;
- the native harness builds the server from the checksum-pinned official source tarball on darwin-arm64 and uses the official tarball on linux-x64 (MariaDB publishes no macOS binary); Homebrew bottles, then a container, are the fallbacks if slice 1's build measurements are unacceptable;
- it composes `@uncutsql/mariadb` and `@uncutsql/mariadb-driver` over the MySQL packages through flavor-free typed hooks, without a family package, with per-assembly trivia for `/*M!`;
- it leaves semantic resolution and the language service to follow-up ADRs;
- it plans 12 implementation slices.

**Progress:**

- DIA-11-2 is done. The MySQL native harness now takes a distribution record. `@uncutsql/mariadb` is scaffolded, and its native tests run against MariaDB 12.3.4, built on darwin-arm64 from the checksum-pinned source with no Homebrew library (about 3.5 min on first run, 9 s cached). `libs/mysql` type-checks at 69,326 instantiations and `libs/mariadb` at 6,801 ([record](../dialects-poc.md#dia-11-2-native-harness-and-package-scaffold)).
- DIA-11-3 is done. Native probes P2–P20 assert the pinned server's behavior, and ADR 0012's amendment records the resulting handling and hooks. The re-evaluation trigger is not met; `libs/mariadb` type-checks at 55,392 instantiations ([record](../dialects-poc.md#dia-11-3-native-probes-p2p20)).
- DIA-11-4 is done. `mysqlGrammar({ trivia })` builds every token of the grammar from the hook's comment rules, and a neutral `/*X!` derivation proves propagation and independence. `libs/mysql` type-checks at 70,391 instantiations ([record](../dialects-poc.md#dia-11-4-per-assembly-trivia-and-tokens)).
- DIA-11-5 is done. `mysqlGrammar` also takes `lexicon`, `typeNames`, `castTypes` and `keyParts` hooks, each proven by a neutral derivation, and grammar messages name the server instead of MySQL. `libs/mysql` type-checks at 72,534 instantiations ([record](../dialects-poc.md#dia-11-5-grammar-hooks-and-neutral-messages)).
- DIA-11-6 is done. `mysqlGrammar` also takes the `columnAttributes` hook (`CONSTRAINT [symbol] CHECK` is now its own member) and a `columnCombinations` list of rules for column definitions. Neutral derivations refuse generated-column nullability and keys, a prefixed column CHECK, and a second column CHECK. `libs/mysql` type-checks at 73,523 instantiations ([record](../dialects-poc.md#dia-11-6-column-attribute-hooks)).
- DIA-11-7 is done. `mariadbGrammar()` assembles MySQL's grammar with MariaDB's comment rules, word lists, type, cast, key-part and column-attribute hooks, and native item 2 checks the word lists. `libs/mariadb` type-checks at 61,182 instantiations and `libs/mysql` is unchanged ([record](../dialects-poc.md#dia-11-7-mariadb-lexical-data-and-grammar-assembly)).
- DIA-11-8 is done. MariaDB's fixtures and a corpus of 14 files (8 MySQL fixtures that the subset accepts, with the 5 excluded ones listed by reason) pass the grammar conformance and independence checks, the native acceptance oracle and formatting fidelity against 12.3.4. `libs/mariadb` type-checks at 62,407 instantiations ([record](../dialects-poc.md#dia-11-8-mariadb-fixtures-corpus-and-native-items-45)).
- DIA-11-9 is done. `mysqlModel(profile)` takes `charsets`, `constraintNameScope` and `usableKeyPart` fields, each proven by a neutral derivation, and model messages name the subset or the server. `libs/mysql` type-checks at 73,703 instantiations ([record](../dialects-poc.md#dia-11-9-model-profile)).
- DIA-11-10 is done. `@uncutsql/mariadb` exports `toDatabaseSchema` and `fromDatabaseSchema` under MariaDB's charset table, per-table name scope and `DESC`-covering key parts; `modelConformance` and native items 3 and 6 pass against 12.3.4. `libs/mariadb` type-checks at 63,198 instantiations ([record](../dialects-poc.md#dia-11-10-mariadb-model)).
- DIA-11-11 is done. `mysqlLowering(profile)` takes `derivedNames`, `renameRule`, `dropTables`, `scriptHeader` and `model` fields, each proven by a neutral derivation, and lowering messages name the subset or the server. `libs/mysql` type-checks at 74,221 instantiations ([record](../dialects-poc.md#dia-11-11-lowering-profile)).
- DIA-11-12-b is done. `mysqlLowering(profile)` takes a `dropCheck` field, `"dropCheck"` by default, and `"dropConstraint"` writes `DROP CONSTRAINT name`, proven by a neutral test. `libs/mysql` type-checks at 74,258 instantiations and `libs/mariadb` at 63,565 ([record](../dialects-poc.md#dia-11-12-b-drop-check-form-hook)).
- DIA-11-12 is done (slice 7). `@uncutsql/mariadb` exports MariaDB's lowering and a `dialect` record without semantic resolution, and the 14 corpus migrations, derived names and the row 19, 22, 25 and 31 pair cases pass against 12.3.4. `libs/mariadb` type-checks at 64,544 instantiations ([record](../dialects-poc.md#dia-11-12-mariadb-lowering-and-dialect-record)).
- DIA-11-13 is done (slice 8). `executor` is now `mysqlExecutor(mysqlProfile)`. The profile's dialect, target, version, session, introspection, fingerprint and trivia fields are each proven by a neutral test, and the driver suites pass against MySQL. `libs/mysql-driver` type-checks at 71,235 instantiations ([record](../dialects-poc.md#dia-11-13-driver-profile)).
- DIA-11-14-a is done. `mysqlLowering(profile)` takes an `omittedAction` field, `"NO ACTION"` by default, so an omitted foreign-key action can equal its explicit form. `libs/mysql` type-checks at 74,290 instantiations ([record](../dialects-poc.md#dia-11-14-a-omitted-action-form-hook)).
- DIA-11-14 is done (slice 9). `@uncutsql/mariadb-driver` connects, introspects and fingerprints MariaDB 12.3.4 through `mysqlExecutor(mariadbProfile)`, and live-model equality passes for all 14 corpus fixtures. `libs/mysql-driver` type-checks at 71,276 instantiations and `libs/mariadb-driver` at 68,757 ([record](../dialects-poc.md#dia-11-14-mariadb-driver-connection-introspection-and-fingerprint)).
- DIA-11-15 is done (slice 10, part 1). Apply, no-op, rollback, drift, the lock and `migrationConformance` pass against 12.3.4 with no profile change, and a history row whose dialect is not `mariadb` is refused. `libs/mariadb-driver` type-checks at 69,393 instantiations ([record](../dialects-poc.md#dia-11-15-mariadb-driver-execution)).
- DIA-11-16 is done (slice 10, part 2). ADR 0010's partial-failure tests 1–9 pass against 12.3.4, after a `guard` field in `mysqlExecutor`'s profile (failed-guard errno and drop form) that a neutral test proves. `libs/mysql-driver` type-checks at 71,318 instantiations and `libs/mariadb-driver` at 70,177 ([record](../dialects-poc.md#dia-11-16-mariadb-driver-partial-failure-and-resumption)).
- DIA-11-17 is done (slice 11). `uncutsql init` offers MariaDB with no CLI dependency, the demo's CLI sequence passes against 12.3.4 with `codegen` refused for lack of a semantic resolver, and MySQL's corpus outputs stay byte-identical beside MariaDB in the coexistence test.
- DIA-11-18 is done. The closure checks pass: the native suites pass, and the greps are clean after the `libs/mysql/DEVELOPMENT.md` mention was reworded ([record](../dialects-poc.md#dia-11-18-closure)).

**Outcome:** met (DIA-11-18). The MariaDB target is assembled from MySQL-family hooks, and its native suites pass against 12.3.4. Open follow-ups, not yet in this milestone: MariaDB semantic resolution and codegen, MariaDB-only types and forms, and a MariaDB language service. DIA-11 is closed.

### DIA-12 — Cloudflare D1 provider target

- [x] Verify D1's current restrictions against its documentation before designing anything. In particular, check whether `PRAGMA foreign_keys` can be toggled (or whether `PRAGMA defer_foreign_keys` is required), whether explicit `BEGIN`/`COMMIT` is accepted, and the limits on batches and statements. (ADR 0016 Context; DIA-12-1. Remote-only facts stay hypotheses until slice 6.)
- [x] If the SQLite rebuild strategy cannot run on D1, add a provider-specific lowering variant or produce explicit diagnostics. (`sqliteLowering` with `referencedRebuild: "closure"`; DIA-12-2, DIA-12-3.)
- [x] Execute through Wrangler or the D1 API without adding that dependency to the SQLite dialect. (Miniflare and the D1 REST API, without Wrangler; DIA-12-5 to DIA-12-7.)

**Acceptance:** D1 is a target composed from SQLite plus a provider. Migrations, including a table rebuild, run against a local D1 or produce documented diagnostics.

**Design:** [ADR 0016](../adr/0016-cloudflare-d1-target.md) (DIA-12-1):

- It checks D1 against Cloudflare's documentation and a local D1 (Miniflare `4.20260730.0`). D1 refuses `BEGIN`/`COMMIT`, `temp` tables and a firing `INSERT OR ROLLBACK`, and ignores `PRAGMA foreign_keys=OFF`. As a result, SQLite's rebuild of a referenced table deletes or nulls child rows, or fails, even with `defer_foreign_keys`.
- `@uncutsql/sqlite` gains a flavor-free `sqliteLowering(profile)`. Its D1 profile writes no envelope, uses `main` scratch tables and plain `INSERT` guards, and rebuilds each referenced table together with the tables that reference it. `@uncutsql/d1` (name `"d1"`) composes SQLite's record with that profile and adds limit and reserved-name diagnostics.
- `@uncutsql/d1-driver` runs each migration as one atomic batch through the D1 REST API (`d1://`, `CLOUDFLARE_API_TOKEN`) or Miniflare (`d1-local://`), without Wrangler. Before sending, it replays the migration on `node:sqlite` and adds a guard that the history tip is unchanged.
- It plans 7 implementation slices.

**Progress:**

- DIA-12-2 is done (ADR 0016 slice 1): `@uncutsql/sqlite` exports `sqliteLowering(profile)` with `envelope`, `scratchSchema` and `abortStatement`; the default instance writes byte-identical scripts, and `envelope: "none"` is refused until the closure strategy exists. `libs/sqlite` type-checks at 96,692 instantiations ([record](../dialects-poc.md#dia-12-2-sqlite-lowering-profile)).
- DIA-12-3 is done (ADR 0016 slice 2): `referencedRebuild: "closure"` rebuilds referencing tables through temporary names with foreign keys on, refuses cycles with `ForeignKeyCycle`, and allows `envelope: "none"`. `libs/sqlite` type-checks at 98,191 instantiations ([record](../dialects-poc.md#dia-12-3-closure-rebuild)).
- DIA-12-4 is done (ADR 0016 slice 3): `@uncutsql/d1` composes SQLite's record with the D1 lowering profile and refuses `ReservedName`, `ColumnLimit` and `StatementTooLong`; the boundary script has the `d1` edges and a gate keeping D1 names out of `libs/sqlite*`. `libs/d1` type-checks at 69,710 instantiations ([record](../dialects-poc.md#dia-12-4-uncutsqld1)).
- DIA-12-5 is done (ADR 0016 slice 4): `@uncutsql/d1-driver` parses `d1-local://` and `d1://` targets, opens local D1 through an optional `miniflare` pinned at 4.20260730.0, splits and refuses statements, and its probes confirm the local facts D1-1 to D1-17 and Wrangler's layout (with the preview-id precision). `libs/d1-driver` type-checks at 46,905 instantiations ([record](../dialects-poc.md#dia-12-5-uncutsqld1-driver-skeleton)).
- DIA-12-6 is done (ADR 0016 slice 5): the D1 executor applies, rolls back, checkpoints and extracts on local D1 through the read, replay, guarded batch and read-back protocol; `migrationConformance` and the rebuild acceptance pass, and a concurrent applier fails on the tip guard. `libs/d1-driver` type-checks at 75,026 instantiations ([record](../dialects-poc.md#dia-12-6-d1-executor)).
- DIA-12-7 is done (ADR 0016 slice 6): `d1://` targets run through the D1 REST API with `CLOUDFLARE_API_TOKEN`, tested against a recorded fake `fetch`. The opt-in remote suite exists, but its run is pending an operator (ADR 0016 Decision 6), so the (H) facts stay open. `libs/d1-driver` type-checks at 76,235 instantiations ([record](../dialects-poc.md#dia-12-7-d1-rest-transport-and-remote-suite)).
- DIA-12-8 is done (ADR 0016 slice 7): `init` offers `@uncutsql/d1` with `@uncutsql/d1-driver`, the driver implements `adopt` on the same protocol, the demo runs the CLI sequence on local D1, and the closure greps are empty. `libs/d1-driver` type-checks at 77,129 instantiations ([record](../dialects-poc.md#dia-12-8-cli-demo-and-closure)).

**Outcome:** met. D1 is a target composed from SQLite's record plus a lowering profile and a driver; migrations, including the rebuild of a referenced table with child rows, apply and roll back on local D1 through the CLI. The remote run of ADR 0016 Decision 6 is still pending an operator, so the (H) facts (REST batch atomicity, the 30-second and statement-count limits, the function allowlist, remote engine parity) remain hypotheses.

### DIA-13 — libSQL engine target

- [x] Identify the supported libSQL version and its grammar extensions. (ADR 0017 Context and Decisions 1–2; DIA-13-1.)
- [x] Add or replace only those rules through composition. (`tableOptions`, expression and constraint hooks, `sqliteModel`, `sqliteLowering` and `sqliteExecutor` profiles; DIA-13-2 to DIA-13-7.)

**Acceptance:** the SQLite package is unaware of libSQL. Shared and specific tests pass against native libSQL.

**Design:** [ADR 0017](../adr/0017-libsql-target.md) (DIA-13-1):

- It pins libSQL 0.9.30 (SQLite 3.45.1) through the npm package `libsql` 0.5.29. `RANDOM ROWID`, vector column types and vector indexes are in scope. `ALTER COLUMN` and WASM functions are not yet, and SQLite forms added after 3.45.1, such as digit separators and expression `RAISE` messages, are refused.
- `@uncutsql/libsql` composes over `sqliteGrammar` through a new flavor-free `tableOptions` hook and the existing expression and constraint hooks, and over new `sqliteModel(profile)` and `sqliteLowering(profile)` factories. `@uncutsql/libsql-driver` runs the `libsql` package through a new `sqliteExecutor(profile)` seam in `libs/sqlite-driver`. A gate keeps both SQLite packages free of `libsql` and `turso`.
- Turso stays a future provider over this engine. It plans 6 implementation slices.
- DIA-13-2 is done (ADR 0017 slice 1, part 1): `sqliteGrammar` has a flavor-free `tableOptions` hook whose option type is inferred, tested with a made-up option; the default grammar is unchanged. `libs/sqlite` type-checks at 99,557 instantiations ([record](../dialects-poc.md#dia-13-2-table-options-hook)).
- DIA-13-3 is done (ADR 0017 slice 1, part 2): `@uncutsql/libsql` exports `libsqlGrammar()`, which reads `RANDOM ROWID` and refuses digit separators and non-literal `RAISE` messages, with grammar conformance, isolation, independence and the `/libsql|turso/i` boundary gate. `libs/libsql` type-checks at 69,844 instantiations ([record](../dialects-poc.md#dia-13-3-libsql-grammar)).
- DIA-13-4 is done (ADR 0017 slice 2): `libsql` 0.5.29 runs in-process in `libs/libsql/tests/native` (no install script, `UNCUTSQL_LIBSQL=off`), probes L2 and L4–L11 pass, and the differential check runs SQLite's accepted parser inputs on libSQL with no divergence; it led to accepting name `RAISE` messages. `libs/libsql` type-checks at 71,144 instantiations ([record](../dialects-poc.md#dia-13-4-native-harness-probes-and-differential-check)).
- DIA-13-5 is done (ADR 0017 slice 3): `sqliteModel(profile)` and the `model`/`grammar` fields of `sqliteLowering` keep SQLite's output byte-identical; `@uncutsql/libsql` exports the libSQL model, diagnostics, lowering, binary vector columns and the `dialect` record, with `modelConformance` and native rebuild tests. `libs/sqlite` type-checks at 100,662 instantiations and `libs/libsql` at 73,911 ([record](../dialects-poc.md#dia-13-5-model-lowering-semantics-and-dialect-record)).
- DIA-13-6 is done (ADR 0017 slice 4): `libs/sqlite-driver` exports `sqliteExecutor(profile)` with `executor = sqliteExecutor(nodeSqliteProfile)`, proved by a neutral test-local profile without `sourceSQL`. `libs/sqlite-driver` type-checks at 74,263 instantiations ([record](../dialects-poc.md#dia-13-6-executor-profile-seam)).
- DIA-13-7 is done (ADR 0017 slice 5): `@uncutsql/libsql-driver` runs `sqliteExecutor` over a `libsql` profile (`sqlite3_complete` splitter, source-id check, hidden vector shadow objects, remote targets refused), with `migrationConformance` and the rebuild acceptance on native libSQL. `libs/libsql-driver` type-checks at 76,167 instantiations ([record](../dialects-poc.md#dia-13-7-libsql-driver)).
- DIA-13-8 is done (ADR 0017 slice 6): `init` offers `@uncutsql/libsql` with `@uncutsql/libsql-driver`, coexistence keeps SQLite's outputs byte-identical with libSQL loaded, the demo runs the CLI sequence on a libSQL file, and the closure greps are empty ([record](../dialects-poc.md#dia-13-8-cli-demo-and-closure)).

**Outcome:** met. libSQL is an engine target composed from SQLite's grammar, model, lowering and executor through flavor-free hooks and profiles; `libs/sqlite` and `libs/sqlite-driver` never name libSQL or Turso. SQLite's corpus and libSQL's own fixtures pass on native libSQL 0.9.30, including vector-indexed rebuilds and rollbacks through the CLI. Turso remains a future provider target.

### DIA-14 — DuckDB

- [x] Implement the dialect with nested types (STRUCT, LIST, MAP) and analytical schema semantics.
- [x] Extend the semantic vocabulary and codegen mapping for nested types.

**Acceptance:** shared conformance suite against native DuckDB. Codegen output covers nested types or produces explicit diagnostics.

**Design:** [ADR 0013](../adr/0013-duckdb-schema-subset.md) (DIA-14-1):

- It pins DuckDB 2.0.1 (2.0 LTS), embedded through `@duckdb/node-api` `2.0.1-r.1` and pinned by the lockfile. The harness runs in-process without a container or download, with `UNCUTSQL_DUCKDB=off` to skip it.
- It defines `@uncutsql/duckdb` (core and codec only) with its own lexical layer, and reuses no PostgreSQL code.
- It bounds the subset: schemas, tables with STRUCT/LIST/ARRAY/MAP/UNION/ENUM types, enforced constraints, indexes and views. Sequences and `CREATE TYPE` are out.
- Nested types are structured `dataType` values, with no core change, and `main` is the predefined namespace.
- It lists 16 native probes and 10 implementation slices.
- It requires follow-up ADRs for lowering and the driver, and for semantic resolution, which adds general `list`/`struct`/`map` kinds to the vocabulary (UNION stays `opaque` with a diagnostic).

[ADR 0014](../adr/0014-duckdb-migrations-and-driver.md) (DIA-14-12) designs migrations and `@uncutsql/duckdb-driver`:

- Tables alter in place where DuckDB 2.0.1 allows it; other changes rebuild the table and the tables that reference it, from temporary copies under their final names.
- Each migration is one transaction, with `error()` drop guards, and `emptyDatabaseSchema` holds only `main`.
- The driver targets a file path, relies on DuckDB's single-writer file lock and serializes runs per file in its process. It owns `@duckdb/node-api` `2.0.1-r.1`.
- It lists 16 probes (P17–P32) and 9 implementation slices.

[ADR 0015](../adr/0015-duckdb-semantic-resolution.md) (DIA-14-13) designs semantic resolution and the nested-type vocabulary:

- Core gains general `list` (optional `length`), `struct` and `map` domains with element nullability, and the TypeScript contract gains `array` and `object` at version 2. Maps render as `{ key, value }` entry arrays, as `@duckdb/node-api` returns them.
- `UNION` and `INTERVAL` are `opaque` with `duckdb.type.opaque`, `ENUM` and `UUID` are text, and the 128-bit and unsigned integers carry exact bounds. PostgreSQL arrays stay `opaque` for now.
- SQLite, MySQL and PostgreSQL outputs stay byte-identical, which the demo slice proves.
- It lists 12 probes (P33–P44) and 8 implementation slices.

**Progress:**

- DIA-14-2 is done: `@uncutsql/duckdb` is scaffolded with its trivia codec (`--`, `/* */` with committed errors for nested and unclosed comments); `libs/duckdb` type-checks at 6,618 instantiations ([record](../dialects-poc.md#dia-14-duckdb-schema-subset)).
- DIA-14-3 is done: the in-process harness on `@duckdb/node-api` `2.0.1-r.1` runs native item 1 and probes P1–P6, P13 and P15 (`UNCUTSQL_DUCKDB=off` skips them). P3 (comments nest) and P15 (`JSON` is built in) gave an ADR 0013 revision note, with no design change. `libs/duckdb` type-checks at 7,265 instantiations ([record](../dialects-poc.md#dia-14-3-native-harness-and-probes)).
- DIA-14-4 is done: the DuckDB lexical layer (2.0.1 keywords checked by native item 2, case-preserving names in both quote forms, strings, numbers and operators with committed errors for rejected forms) is exported from `./tokens`. `libs/duckdb` type-checks at 8,808 instantiations ([record](../dialects-poc.md#dia-14-4-lexical-layer)).
- DIA-14-5 is done: the type-name codec (closed list with aliases, nested STRUCT/MAP/UNION/LIST/ARRAY/ENUM, committed out-of-scope errors), the first `duckdbGrammar()` assembly and the `DuckdbDataType` model conversion. P8 and P16 pass, and P8 gave an ADR 0013 revision note. `libs/duckdb` type-checks at 11,810 instantiations ([record](../dialects-poc.md#dia-14-5-type-names-and-the-first-grammar-assembly)).
- DIA-14-6 is done: `duckdbGrammar().expression` reads and writes the expressions of ADR 0013 Decision 4 over a precedence member record, with committed errors for out-of-scope forms. P11 confirms the table and records DuckDB's chaining rules in an ADR revision note. `libs/duckdb` type-checks at 18,897 instantiations ([record](../dialects-poc.md#dia-14-6-expressions)).
- DIA-14-7 is done: `schema` parses and formats `CREATE SCHEMA` and `CREATE TABLE` documents, nested-type columns included, with grammar conformance and native items 3, 4 and 6. P7 and P9 pass, and P9 gave an ADR 0013 revision note (foreign keys stay in one schema). `libs/duckdb` type-checks at 37,004 instantiations ([record](../dialects-poc.md#dia-14-7-create-schema-create-table-and-the-schema-document)).
- DIA-14-8 is done: `toDatabaseSchema` and `fromDatabaseSchema` map schemas, tables, constraints and nested data types to the model (ADR 0013 Decisions 5 and 6), with `modelConformance`, native item 5 and P14, which confirms Decision 6. `libs/duckdb` type-checks at 40,350 instantiations ([record](../dialects-poc.md#dia-14-8-the-model)).
- DIA-14-9 is done: `CREATE [UNIQUE] INDEX` with column and parenthesized expression terms parses, formats and maps to `DatabaseIndex` (names unique per schema). P10 confirms that the server alone refuses nested-type keys, and the parser and model accept them. `libs/duckdb` type-checks at 41,391 instantiations ([record](../dialects-poc.md#dia-14-9-indexes)).
- DIA-14-10 is done: view queries and `CREATE VIEW` parse, format and map to `DatabaseView`, and every out-of-scope query form is a named error. P12 confirms that `duckdb_views().sql` is the same for each fixture and its formatted form. `libs/duckdb` type-checks at 46,025 instantiations ([record](../dialects-poc.md#dia-14-10-views)).
- DIA-14-11 is done: closure of the schema subset. The greps are clean and the native suite passes; no code changed ([record](../dialects-poc.md#dia-14-11-closure-of-the-schema-subset)).
- DIA-14-12 is done: [ADR 0014](../adr/0014-duckdb-migrations-and-driver.md) records the lowering and driver design, grounded in native experiments on DuckDB 2.0.1; no code changed.
- DIA-14-13 is done: [ADR 0015](../adr/0015-duckdb-semantic-resolution.md) records the semantic resolution, nested-type vocabulary and codegen design, grounded in native experiments on DuckDB 2.0.1; no code changed.
- DIA-14-14 is done: probes P17–P32 for [ADR 0014](../adr/0014-duckdb-migrations-and-driver.md) slice 1 run natively. They corrected facts 1, 9, 10 and 11, and ADR 0014 was revised ([record](../dialects-poc.md#dia-14-14-migration-and-driver-probes)). No milestone item is closed.
- DIA-14-15 is done: `@uncutsql/duckdb` exports `lowerMigration`, `encodeMigration`, `canonicalDatabaseSchema` and `liveDataType`. They lower schemas, tables, indexes and views natively, and altering or renaming a table still fails with `UnsupportedAlteration`. There is no `dialect` record yet. `libs/duckdb` type-checks at 50,879 instantiations ([record](../dialects-poc.md#dia-14-15-migration-plan-encoder-canonical-form-and-whole-object-lowering)).
- DIA-14-16 is done (ADR 0014 slice 3, part 1): scalar column changes, keys, indexes and table renames are lowered in place, and indexes are restored around heavy changes. They are checked natively with seeded pair cases. Rebuilds and nested type changes still give `UnsupportedAlteration`. `libs/duckdb` type-checks at 52,016 instantiations ([record](../dialects-poc.md#dia-14-16-in-place-alterations-for-scalar-columns-keys-indexes-and-table-renames)).
- DIA-14-17 is done (ADR 0014 slice 3, part 2, closing slice 3): nested type changes are lowered in place as `SET DATA TYPE` with the warnings of fact 5, and a struct change that keeps no field gives `UnsupportedTypeChange`; data-dependent failures are checked natively to leave the catalog unchanged. `libs/duckdb` type-checks at 52,416 instantiations ([record](../dialects-poc.md#dia-14-17-nested-type-changes-and-unsupportedtypechange)).
- DIA-14-18 is done (ADR 0014 slice 4, part 1): tables outside the in-place limits are rebuilt from `temp` copies under their final names, with the referencing closure, and `UnsupportedAlteration` is gone (drop guards give the temporary `UnsupportedDropGuard`). A rebuilt self-referencing table whose rows reference each other fails the migration, with a warning. `libs/duckdb` type-checks at 53,545 instantiations ([record](../dialects-poc.md#dia-14-18-table-rebuilds-and-the-referencing-closure)).
- DIA-14-19 is done (ADR 0014 slice 4, part 2, closing slice 4): drop guards are phase 1 `error()` queries, and `@uncutsql/duckdb` exports the `dialect` record of Decision 6, used by its conformance suite. `libs/duckdb` type-checks at 53,679 instantiations ([record](../dialects-poc.md#dia-14-19-drop-guards-and-the-dialect-record)).
- DIA-14-20 is done (ADR 0014 slice 5): `@uncutsql/duckdb-driver` is scaffolded with target parsing, checked instance options, a 5-second retry on DuckDB's file lock, per-path serialization and the script checks of Decision 3. `libs/duckdb-driver` type-checks at 11,641 instantiations ([record](../dialects-poc.md#dia-14-20-driver-scaffold-target-locking-and-the-script-protocol)).
- DIA-14-21 is done (ADR 0014 slice 6): `@uncutsql/duckdb-driver` reads the live canonical model and the catalog fingerprint, and refuses unsupported live objects. Canonical equality holds for all 10 valid fixtures, and a rebuild spills under `enable_external_access = false`. `libs/duckdb-driver` type-checks at 51,538 instantiations, `libs/duckdb` at 53,698 ([record](../dialects-poc.md#dia-14-21-live-introspection-and-catalog-fingerprint)).
- DIA-14-22 is done (ADR 0014 slice 7): `@uncutsql/duckdb-driver` exports `executor` (`apply`, `checkpoint`, `rollback`) with the history table, and `migrationConformance` passes for DuckDB. `libs/duckdb-driver` type-checks at 55,242 instantiations ([record](../dialects-poc.md#dia-14-22-history-apply-checkpoint-and-rollback)).
- DIA-14-23 is done (ADR 0014 slice 8): `uncutsql init` offers DuckDB, the demo runs the CLI end to end on a DuckDB file, and DuckDB joins the coexistence test with the other outputs byte-identical. `apps/demo` type-checks at 192,897 instantiations ([record](../dialects-poc.md#dia-14-23-cli-connection-demo-end-to-end-and-coexistence)).
- DIA-14-24 is done: ADR 0014 is closed (slices 1–9). The greps are empty and the DuckDB native suites pass; no source changed ([record](../dialects-poc.md#dia-14-24-closure-of-the-migrations-and-driver)). DIA-14 stays in progress until semantic resolution (DIA-14-32).
- DIA-14-25 is done (ADR 0015 slice 1): `SemanticValueDomain` has `list`, `struct` and `map` members, the TypeScript mapper decodes them and `types.byKind` accepts them; without an entry they give `typescript-unsupported-domain`. `libs/core` type-checks at 18,312 instantiations, `libs/typescript` at 50,600 ([record](../dialects-poc.md#dia-14-25-nested-semantic-domains-and-mapper-input)).
- DIA-14-26 is done (ADR 0015 slice 2): the TypeScript contract is version 2 with `array` and `object` atoms, rendered as readonly arrays and single-line object types by Kysely and as `Schema.Array`/`Schema.Struct` by Effect; flat outputs are unchanged. `libs/typescript` type-checks at 53,398 instantiations, `libs/generator-kysely` at 53,458, `libs/generator-effect` at 50,961 ([record](../dialects-poc.md#dia-14-26-typescript-contract-version-2-with-array-and-object-atoms)).
- DIA-14-27 is done (ADR 0015 slice 3): the mapper maps `list`, `struct` and `map` domains to `array` and `object` atoms at any depth, applies per-operation `byKind` inside them and reports unsupported nested kinds with their paths. `libs/typescript` type-checks at 53,926 instantiations ([record](../dialects-poc.md#dia-14-27-mapper-value-mapping-for-composite-domains)).
- DIA-14-28 is done (ADR 0015 slice 4): `libs/duckdb` maps every `DuckdbDataType` to its semantic domain with `duckdb.type.opaque` and `duckdb.type.invalid`, and probes P33–P36 and P44 confirm facts 1–4 and 12. `libs/duckdb` type-checks at 54,523 instantiations ([record](../dialects-poc.md#dia-14-28-duckdb-column-types)).
- DIA-14-29 is done (ADR 0015 slice 5): `libs/duckdb` resolves column nullability, defaults, write policies and computed facts, with the literal and function default tables checked natively by P37–P40; every function pair is kept. `libs/duckdb` type-checks at 56,460 instantiations ([record](../dialects-poc.md#dia-14-29-duckdb-column-facts)).
- DIA-14-30 is done (ADR 0015 slice 6): `@uncutsql/duckdb` exports `resolveSemanticSchema` with keys, foreign keys, the search-path and view warnings, not yet on the `dialect` record; probes P41–P43 confirm facts 9–11. `libs/duckdb` type-checks at 57,169 instantiations ([record](../dialects-poc.md#dia-14-30-duckdb-keys-foreign-keys-relations-and-views)).
- DIA-14-31 is done (ADR 0015 slice 7): the `dialect` record requires `resolveSemanticSchema`, and the CLI codegen test reaches the DuckDB mappers with a nested column and fails on a permuted composite foreign key with `duckdb.foreign-key.ineligible-target`. `libs/duckdb` type-checks at 57,223 instantiations ([record](../dialects-poc.md#dia-14-31-resolvesemanticschema-on-the-dialect-record)).
- DIA-14-32 is done (ADR 0015 slice 8, closing ADR 0015): the DuckDB codegen demo generates nested Kysely and Effect types that decode native client rows, `docs/codegen.md` has a DuckDB section, and the five unchanged-output proofs pass. `apps/demo` type-checks at 218,233 instantiations ([record](../dialects-poc.md#dia-14-32-duckdb-codegen-demo-and-unchanged-outputs)).

**Outcome:** met (DIA-14-32). The shared grammar, model, migration and coexistence suites pass against native DuckDB 2.0.1, and codegen maps lists, structs and maps to nested types while `INTERVAL`, `UNION` and views give explicit diagnostics; SQLite, PostgreSQL and MySQL outputs are unchanged. DIA-14 is closed.

## Roadmap integration and planning rules

This file is versioned in `docs/roadmaps/` with the other roadmaps. The [workspace roadmap](workspace.md) still controls cross-project scheduling, and this file does not take precedence over existing priorities. DIA-01 is the entry milestone.

DIA-05, DIA-06 and DIA-09 can proceed independently after DIA-04. DIA-12 and DIA-13 are opportunistic: they wait for DIA-07 and must not delay DIA-10. Do not mark a milestone done because this roadmap exists. Each milestone can be split into bounded tasks with stable child IDs.

## Out of scope

- Dialects other than those listed (SQL Server, Oracle, ClickHouse, Snowflake, BigQuery, CockroachDB and others) until demand is demonstrated. CockroachDB, YugabyteDB and TimescaleDB are later candidates on top of PostgreSQL.
- Cross-dialect conversion of schemas or migrations.
- A universal grammar registry or a plugin system for grammar rules before observed needs justify it.
- Reconsidering Effect as the runtime foundation.
- Database introspection to generate a schema.

## Verification limits and references

This roadmap comes from an outside strategic discussion, revised after a partial repository review. Relative effort figures and the ordering of compatibility targets are provisional. DIA-01 must validate them. D1 constraints are hypotheses until verified in DIA-12.

- [Architecture decisions](../architecture.md)
- [Code generation roadmap](codegen.md)
- [PostgreSQL DDL](https://www.postgresql.org/docs/current/ddl.html)
- [MySQL atomic DDL and implicit commits](https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html)
- [Cloudflare D1 foreign keys](https://developers.cloudflare.com/d1/sql-api/foreign-keys/)
- [libSQL](https://github.com/tursodatabase/libsql)
- [DuckDB data types](https://duckdb.org/docs/sql/data_types/overview)
