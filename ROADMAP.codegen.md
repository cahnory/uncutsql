# Code generation roadmap

## Goal and scope

Generate deterministic, type-safe Kysely database interfaces and Effect SQL models directly from the desired UncutSQL schema. Establish independent extension axes for SQL dialects, application representations and generation targets. Kysely was the first concrete generator. GEN-12 adds Effect SQL as a second generator for the same application contract. SQLite is the first dialect and TypeScript the first application ecosystem.

Generation must work without a running database, migration driver, migration or migration lock. It must preserve existing migration and editor behavior. GEN-01 through GEN-12 are complete. The milestone sections record implementation and verification.

## Architectural invariants

1. Dialects know SQL semantics, not application languages, mappers or generators.
2. Application mappers decide how database values and relationships are represented in an application, independently of generation targets.
3. Generators express an already-resolved application representation in their target library. They cannot independently choose data types, brands, nullability, write permissions, optionality, data property names or mapping defaults.
4. Adding a dialect that satisfies the existing semantic contract must not require changes to existing mappers or generators. Adding a generator targeting an existing application contract must not require changes to dialects or mapping policy. If a genuinely new semantic capability is necessary, extend the appropriate general-purpose contract explicitly; never introduce a target-specific workaround in a lower layer.
5. Generators consuming the same mapped schema/profile must agree on application data types, including nominal identity, except for unavoidable target-specific representation mechanics. Unsupported types or semantics produce explicit diagnostics, not silent substitutions.
6. Structural schema equality, migration planning and lock serialization remain independent of application mapping. Preserve the current model unless source-level investigation demonstrates a missing database fact that must be captured at the structural boundary.
7. Keep generation and mapping deterministic and filesystem-independent. CLI owns composition, configuration loading and publication. No cross-layer imports through tests or convenience utilities.

## Target architecture

```mermaid
flowchart TD
    SQL[Desired SQL files] --> AST[Dialect-specific AST]
    AST --> S[DatabaseSchema - structural model]
    S --> MIG[Existing diff and migrations]
    S --> R[Dialect semantic resolver]
    R --> SEM[SemanticDatabaseSchema]
    SEM --> M[TypeScript application mapper]
    P[Shared application mapping profile] --> M
    M --> APP[TypeScriptApplicationSchema]
    APP --> K[Kysely generator]
    APP --> E[Effect SQL generator]
    APP -. future .-> F[Other TypeScript generators]
    K --> A[Artifacts and diagnostics]
    E --> A
    A --> CLI[CLI publication / check]
```

The resolution step is a general-purpose database capability, not a codegen hook. Prefer a derived semantic projection over changing the persistent structural schema. If the existing abstraction already expresses a fact correctly, reuse it rather than duplicating it. Names and exact signatures below are design targets; the initial ADR reconciles them with current APIs and Effect conventions.

| Package                            | Responsibility                                                                                           | Allowed project dependencies for new feature code                                              |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `@uncutsql/core`                   | Structural/semantic contracts, identities, diagnostics, generic mapper and generator extension contracts | Existing lower-level infrastructure only                                                       |
| `@uncutsql/sqlite`                 | SQLite-specific conversion and semantic resolution                                                       | Core and existing codec infrastructure                                                         |
| `@uncutsql/typescript` (new)       | Structured application type contract, mapper, mapping policies, canonical shared type/brand declarations | Core                                                                                           |
| `@uncutsql/generator-kysely` (new) | Kysely-specific rendering and options                                                                    | Core, TypeScript contract; Kysely as needed                                                    |
| `@uncutsql/generator-effect` (new) | Effect SQL model rendering and options                                                                   | Core, TypeScript contract; Effect as needed                                                    |
| `@uncutsql/cli`                    | Generic plugin loading/composition and output publication                                                | Core and existing CLI infrastructure; no concrete mapper/generator dependency in orchestration |
| `apps/demo`                        | Consumer examples and end-to-end integration                                                             | Relevant public packages                                                                       |

`codec`, `sqlite-driver` and `apps/vscode` require no feature changes unless the audit identifies a narrowly necessary existing infrastructure correction. Do not add a driver dependency to codegen. Native SQLite can serve as a test oracle only. The TypeScript package is justified even with one generator: it owns a stable application representation, not merely shared rendering helpers.

### Semantic contract

The semantic resolver accepts the structural model, including JSON-restored schemas, never a parser AST. Expose stable qualified object identities, original SQL names, resolved type facts, effective read nullability, allowed write operations, insertion omission, explicit NULL acceptance, default/identity/computed distinctions, and resolved key relationships. Model unknown or conditional facts explicitly. Distinguish declared type expectations from enforced storage and possible actual value representations.

The public semantic input to mappers must describe meaning using dialect-neutral concepts (e.g. integer precision/range where known, storage/value categories and enforcement, opaque/unknown type, operation policies). Raw SQL declarations, dialect-specific options, and provenance may remain available to dialect tooling or diagnostics, but must not be required or interpreted by the generic TypeScript mapper. A new dialect may need to extend general semantic vocabulary for a genuinely new kind of data; it must not introduce dialect-ID switches or SQL type-name parsing in the mapper or generator.

### Application contract

Core defines generic mapper/generator interfaces and compatibility negotiation. The TypeScript package defines its own structured schema contract and version/identifier. A generator declares the application contract it accepts; the CLI validates compatibility before invoking it. Preserve typed programmatic usage where possible; validate dynamic plugin boundaries at runtime. Follow the existing Effect and plugin conventions; do not create a parallel service registry.

Illustrative shapes (not final implementation signatures):

```ts
interface ApplicationMapper<Input, Output, Options, E, R> {
  readonly map: (schema: Input, options: Options) => Effect.Effect<Output, E, R>;
}

interface Generator<Schema, Options, E, R> {
  readonly generate: (schema: Schema, options: Options) => Effect.Effect<GenerationResult, E, R>;
}

interface GeneratedFile {
  readonly path: string; // relative to output directory
  readonly content: string;
}
```

The mapped schema contains table/column identities, application property names, named type definitions/references and structured value types. Each column exposes independently resolved select, insert and update representations. For writes, distinguish prohibited from permitted, required from omittable, and value-level nullability from omission. Do not put `undefined` into the abstract value type merely to represent omission; a target may encode omission via `undefined` as needed. Unknown database facts or unsupported application representations require diagnostics before rendering.

Initial type vocabulary: relevant primitives, binary values, dates where explicitly mapped, null, literals, unions, named/external type references with import metadata, and branded types. Keep the vocabulary bounded to supported requirements; do not build a general TypeScript AST or a general-purpose expression analyzer. Custom external types are opaque, explicitly identified types, not raw TypeScript snippets that each generator must interpret. A future runtime validator may reject an unsupported opaque type instead of guessing.

## Application settings and defaults

All policies affecting application data live in the TypeScript mapper, not in generator options. Resolve a mapping profile once, and give every generator using that profile the same mapped schema. Separate profiles are an explicit opt-in to different representations.

| Policy                                     | Initial behavior                                                                                                                  |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| Branding                                   | Enabled by default; can be globally disabled                                                                                      |
| Single-column primary keys                 | Automatically branded when the type can be branded safely                                                                         |
| Single-column foreign keys                 | Inherit the referenced column's brand, including transitively                                                                     |
| Composite primary/foreign keys             | No automatic per-component brands solely from composite membership; explicit overrides allowed                                    |
| Unrelated unique columns / regular columns | Unbranded by default; explicit brand opt-in                                                                                       |
| Nullable references                        | Branded non-null value unioned with `null`                                                                                        |
| Integer/runtime mapping                    | Conventional JavaScript `number` by default, configurable representation where appropriate                                        |
| Dynamic storage                            | Conventional declared-expectation mode, with documented assumptions; configurable conservative possible-storage union mode        |
| Binary data                                | `Uint8Array` by default under the selected runtime assumption                                                                     |
| Dates, booleans and parsed JSON            | No invented runtime conversions; explicit mapping required where SQL semantics and runtime representation differ                  |
| Names                                      | Preserve SQL property names in v1; any future data naming transform belongs to mapper and must account for runtime query behavior |
| Overrides                                  | Structured per-semantic-kind and qualified-column overrides, including operation-specific types and branding                      |

Conventional mode is an explicitly documented application/driver assumption, not a guarantee of actual runtime values, especially for non-STRICT SQLite tables. No mapping is inferred from the migration driver. Users can select a compatible runtime profile and override types where the real driver differs. If the generic semantic facts do not justify an inferred mapping, use a supported conservative type or fail with an actionable diagnostic; never silently use `any`. For required writes, do not emit a type admitting `undefined` that accidentally makes a required Kysely insert optional. Where a dialect permits more inputs than the conventional application policy (e.g. explicit NULL to auto-allocate a rowid), the mapper may intentionally expose a narrower supported input; it must document that policy. The generator must not make that choice.

Configuration precedence: built-in defaults < selected application/runtime profile < explicit profile-wide configuration < qualified column overrides. Resolve the complete profile before mapping; validate unknown/ambiguous selectors and incompatible overrides. Global `branding: false` disables branding, including per-column brand requests (diagnose contradictory settings). Overrides may refine application value representations, but must not claim forbidden writes are supported or silently erase database nullability. If a safe value domain cannot be expressed, report it.

### Brand identity and compatibility

- Brand identity is a stable, collision-safe qualified key, optionally namespaced by the application/schema identity. Derive display aliases separately; their names must not determine nominal identity. Do not hash absolute paths or use random IDs. Renames may change automatic brand identity; explicit stable identities can be configured.
- Resolve brand propagation as a graph over resolved keys and references; handle shared primary/foreign keys, transitive references, multiple foreign keys, self references and cycles deterministically. Inherit the referenced identity for a shared PK/FK instead of introducing a separate conflicting brand. A cycle with no unambiguous identity root, conflicting references/overrides, or incompatible mapped base types must produce an actionable diagnostic. Do not infer brand equality just because SQL types or column names match.
- Apply brands to the non-null value for every permitted operation under the shared policy. In the initial default, explicit key inputs are branded too; omitted generated IDs remain omittable. Document how applications establish branded values at trust boundaries. Branding is compile-time nominal typing, not proof of database existence or runtime validation.
- Define one canonical public `Brand<Base, Identity>` type in `@uncutsql/typescript` using a single unique-symbol declaration. Generated files use a type-only import of that shared declaration and reference stable identities. Do not generate an independent `unique symbol` in each file. The consumer must be able to resolve that package's types; document the dependency and test packed packages.
- Named type aliases and identity/import metadata are part of the mapped representation. A future generator must reuse the same canonical nominal definition or explicitly report that its target cannot preserve it. A library's superficially similar native brand helper is not automatically assignable to the shared type. Do not implement a second generator to test this contract; use synthetic consumers and compile-time assignability tests.

## Target user experience

Proposed config, reconciled with existing config syntax in the audit. Named mappers are reusable application profiles; named generators specify their profile. The CLI does not interpret TypeScript/Kysely-specific options.

```json
{
  "dialect": "@uncutsql/sqlite",
  "schema": "./db/schema",
  "mappers": {
    "typescript": {
      "plugin": "@uncutsql/typescript",
      "options": {
        "branding": true,
        "types": { "integer": "number" }
      }
    }
  },
  "generators": {
    "kysely": {
      "plugin": "@uncutsql/generator-kysely",
      "mapper": "typescript",
      "output": "./src/db/generated",
      "options": { "fileName": "database.ts" }
    }
  }
}
```

Branding and conventional integer mapping are defaults; their explicit presence above is illustrative. Support `branding: false` as shorthand and a structured branding configuration for scoped overrides. Generator options control artifact/interface naming, file layout and formatting only. Output is a directory; artifact paths are relative to it.

```sh
uncutsql codegen
uncutsql codegen kysely
uncutsql codegen --check
uncutsql codegen kysely --check
```

The CLI loads the desired schema and resolves it once, maps once per selected profile, then renders selected generators. If configuration has no selected generator, references a missing profile, or has incompatible contracts, fail with a clear diagnostic. A database, driver and migrations configuration are not prerequisites. Retain existing config path/schema input conventions.

## Milestones

Stable IDs below supersede the earlier _unintegrated_ codegen proposal. If older IDs already exist in the repository or runner state, reconcile them in the audit without reusing an existing ID for unrelated work or resetting completed items. Each milestone may be divided into bounded tasks with stable child IDs and explicit dependencies; milestones are not necessarily single implementation tasks.

| ID     | Owner                         | Depends on                     | Deliverable                                              | Relative effort |
| ------ | ----------------------------- | ------------------------------ | -------------------------------------------------------- | --------------- |
| GEN-01 | Workspace / affected packages | —                              | Source audit and ADR (complete)                          | Medium          |
| GEN-02 | Core                          | GEN-01                         | Shared semantic schema contract (complete)               | Medium          |
| GEN-03 | SQLite                        | GEN-02                         | Dialect semantic resolution (complete)                   | High            |
| GEN-04 | Core                          | GEN-02                         | Generic mapper/generator contracts (complete)            | Medium          |
| GEN-05 | TypeScript                    | GEN-04                         | Application schema and canonical types (complete)        | Medium          |
| GEN-06 | TypeScript                    | GEN-05                         | Configurable application mapping and branding (complete) | High            |
| GEN-07 | Kysely                        | GEN-05                         | Dialect-independent rendering (complete)                 | Medium          |
| GEN-08 | CLI                           | GEN-04                         | Generic composition and configuration (complete)         | Medium          |
| GEN-09 | CLI                           | GEN-08                         | Safe publication and check mode (complete)               | Medium          |
| GEN-10 | Workspace / demo              | GEN-03, GEN-06, GEN-07, GEN-09 | Architectural and end-to-end conformance (complete)      | Medium–high     |
| GEN-11 | Workspace / demo              | GEN-10                         | Documentation and release readiness (complete)           | Medium          |
| GEN-12 | Effect SQL                    | GEN-05, GEN-10                 | Effect SQL model generator (complete)                    | Medium          |

```mermaid
flowchart TD
    G1[GEN-01 Audit] --> G2[GEN-02 Semantics]
    G2 --> G3[GEN-03 SQLite]
    G2 --> G4[GEN-04 Extension contracts]
    G4 --> G5[GEN-05 TypeScript model]
    G4 --> G8[GEN-08 CLI]
    G5 --> G6[GEN-06 Mapper]
    G5 --> G7[GEN-07 Kysely]
    G8 --> G9[GEN-09 Output]
    G3 --> G10[GEN-10 Conformance]
    G6 --> G10
    G7 --> G10
    G9 --> G10
    G10 --> G11[GEN-11 Release readiness]
    G5 --> G12[GEN-12 Effect SQL]
    G10 --> G12
```

### GEN-01 — Source audit and ADR

- [x] Inspect structural types, normalized constraints, dialect conversion, plugin exports and loading, Effect services, config decoding, workspace discovery, diagnostics and packaging.
- [x] Trace inline and table PKs, rowid exceptions, STRICT, WITHOUT ROWID, generated and defaulted columns, qualified references and views through JSON restoration. The [audit](docs/adr-0001-schema-code-generation.md#structural-schema-audit) verifies that the required facts survive and records the effects on equality, planning and lock compatibility.
- [x] Record the [ADR](docs/adr-0001-schema-code-generation.md) for dependency directions, semantic facts and runtime policy, contract identity and version, canonical branding, diagnostics, CLI composition and safe publication.
- [x] Record GEN-01 and link the ADR in this standalone roadmap.

**Acceptance:** the design is grounded in source, dependencies are acyclic, there is one canonical task status per milestone, and any required structural changes are justified. No new dependence on editor milestones or another dialect.

**Verified:** `pnpm check` and the ADR's regression probe passed. The probe confirms SQLite behavior, JSON restoration and an empty diff and migration plan across restoration.

### GEN-02 — Shared semantic schema

- [x] Define/reuse a derived semantic contract with qualified identities, effective type/value facts, enforcement/uncertainty, select and write policies, key relationships, and structured diagnostics. Separate omission, explicit NULL acceptance and write prohibition.
- [x] Define optional dialect resolution capability using current plugin/Effect conventions. Resolver accepts structural schema, not AST or live connection.
- [x] Define behavior for unresolved or unsupported relations; retain enough identity for diagnostics. Distinguish general semantic facts from opaque dialect metadata, and prevent the latter becoming a mapper requirement.
- [x] Add synthetic schema contract tests; verify existing structural serialization, comparison, migration plans and public APIs, except explicitly justified corrections.

**Acceptance:** a synthetic non-SQLite resolver can supply the same public semantics without dialect-specific imports; existing migration-only dialects/consumers still work.

**Verified:** `pnpm --filter @uncutsql/core check`, `pnpm --filter @uncutsql/core build`, and `pnpm check` passed. A synthetic resolver exercised the public contract with a JSON-restored schema, typed Effect channels, usable facts and warnings. The migration-only regression covered serialization, comparison and logical planning.

### GEN-03 — SQLite semantic resolution

- [x] GEN-03a — Resolve ordered affinity rules, absent/custom declarations, STRICT enforcement and ANY from normalized declarations and table options. Separate declared expectations from possible non-null value domains and record known numeric bounds and precision. SQLite package checks passed with table-driven parsed and JSON-restored schemas and native SQLite parity tests.
- [x] GEN-03b — Derive ordered primary and unique keys and resolve direct foreign-key edges in the child catalog, including implicit primary keys, explicit composite order, eligible indexes, and attached and TEMP catalogs. Preserve unresolved identities with diagnostics for missing, ambiguous or ineligible targets. Parsed and JSON-restored regressions and in-memory SQLite parity checks passed with the SQLite package check.
- [x] GEN-03c — Resolve column nullability, rowid identity and independent insert and update policies from structural declarations and resolved keys. Cover ordinary and composite keys, STRICT and WITHOUT ROWID, the inline DESC exception, enforced signed 64-bit rowid values, defaults and VIRTUAL/STORED generated columns. Both rowid allocation algorithms share the same identity policy. General default expressions remain conditional. Recognized compatible defaults are covered by the GEN-06 prerequisite below.
- [x] GEN-03d — Expose `dialect.resolveSemanticSchema` over the structural model. Compose key, column and type facts, retain foreign-key diagnostics, and report invalid or unrecognized STRICT declarations with qualified column diagnostics. Retain views as unsupported relations with original names, identities, declared columns when known, and omission warnings. General expression, view/query, CHECK-derived value and trigger analysis remain outside scope.
- [x] Add table-driven tests and native SQLite parity tests for metadata and actual write behavior, including JSON-restored schemas, omitted and explicit NULL rowid inserts, rowid updates and prohibited generated-column writes. `pnpm --filter @uncutsql/sqlite check` passed with 766 tests.

**Acceptance:** all SQLite-specific semantics remain inside the dialect; no production DB connection is necessary. The public semantic representation supplies enough neutral facts to implement the mapper without inspecting SQLite-specific metadata.

**Verified:** `pnpm --filter @uncutsql/sqlite check` passed with 769 tests. Public resolver tests verified equivalent facts and diagnostics for parsed and JSON-restored models without opening a database. The SQLite package build passed.

### GEN-04 — Generic mapper and generator extension contracts

- [x] Define generic typed mapper/generator contracts and plugin exports, including application contract compatibility, plugin-owned option decoding, artifacts, structured errors and diagnostics. Reuse existing Effect conventions.
- [x] Expose reusable pure/programmatic interfaces and runtime validation for dynamically loaded plugins. No concrete TypeScript, Kysely, filesystem or dialect dependency in core.
- [x] Test with synthetic mappers and generators, including incompatible contracts and unsupported/unknown inputs. Ensure the generator has no semantic/dialect context that enables policy re-interpretation.

**Acceptance:** arbitrary compatible synthetic components can compose through core; a generator can be tested with a mapped application schema alone.

**Verified:** `pnpm --filter @uncutsql/core check`, `pnpm --filter @uncutsql/core build`, and `pnpm check` passed. Public API tests cover Effect success, error and service inference, synthetic plugin composition, standalone rendering, exact contract negotiation, invalid inputs and options, and malformed exports and results. A cross-format build probe verified that structured plugin errors retain their codes and diagnostics across ESM and CommonJS entry points.

### GEN-05 — TypeScript application schema and canonical types

- [x] Scaffold `libs/typescript` with workspace package conventions, exports and package documentation; define the versioned TypeScript application schema and structured value vocabulary.
- [x] Model named types, references, imported external types, qualified identities, operation-specific value types, omission, permissions and diagnostics. Keep semantic inputs separate from mapped outputs.
- [x] Export the canonical `Brand<Base, Identity>` with one declaration shared by the published ESM and CommonJS entry points. Define collision-safe identity and reference rules independently of display aliases.
- [x] Add compile-time tests for independent consumers importing the shared brand, same identity compatibility, distinct identity rejection, and nullable/union/operation representations.

**Acceptance:** a generator can implement the full supported output contract from synthetic TypeScript application schemas without either a dialect or a mapper implementation.

**Verified:** `pnpm --filter @uncutsql/typescript check`, `pnpm --filter @uncutsql/typescript build`, and `pnpm check` passed. A synthetic mapped schema covers asymmetric operations, opaque imports, SQL property spelling and an identified unsupported view. An isolated consumer installed the packed packages with local dependencies, compiled the same strict type tests, and loaded both runtime entry points. ESM and CommonJS type imports resolved to one declaration.

### GEN-06 — TypeScript mapper, profiles and branding

- [x] GEN-06a — Decode mapper options and resolve profile precedence, including semantic-kind and qualified-column overrides, operation-specific types, structured external references, global and scoped branding, and diagnostics. Synthetic tests cover identical column keys in different relations and schemas, invalid selectors and options, contradictory branding, and explicit overrides for prohibited writes.
- [x] GEN-06b — Map conventional declared expectations and conservative possible-value domains using the resolved TypeScript profile. Preserve qualified identities, SQL property names and identified unsupported relations. Map read NULL, write NULL, permission and omission independently. Document runtime assumptions and cover the value stage with cross-dialect fixtures, runtime settings, overrides and qualified failure diagnostics.
- [x] Implement default-on branding, global opt-out, scoped overrides, stable identity/namespace, graph-based FK inheritance, shared PK/FK handling, ambiguity/cycle/conflict diagnostics, and operation-specific branded values. Do not automatically brand components of composite keys merely because of membership.
- [x] Test equivalent synthetic semantic inputs from different dialects, unknown semantics, option precedence, disabled branding, custom brands, external types, nullable/transitive FKs, conflicting references, shared PK/FK, composite cases, incompatible base mappings, and required input types.

**Acceptance:** the same semantic facts and profile yield the same application schema regardless of dialect; policy changes affect all consumers identically. The mapper is completely independent of Kysely and knows no SQL dialect syntax.

**GEN-06b verification:** `pnpm check`, the TypeScript package check and its build passed. Both built module formats expose the value stage.

**Default-expression prerequisite completed.** SQLite resolves insertion omission for compatible string, blob, signed 64-bit decimal integer and CURRENT_DATE/TIME/TIMESTAMP defaults, including STRICT tables. Native SQLite probes cover omission and explicit NULL replacement. General expressions and unproven conversions retain conditional policies. The representative `TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP` column maps through the TypeScript value stage to Kysely `Generated<string>`.

### GEN-07 — Kysely generator

- [x] GEN-07a — Scaffold `libs/generator-kysely` and render the mapped TypeScript value vocabulary with escaped literals, deterministic collision-safe aliases, type-only imports and canonical brands. Synthetic mapped schemas cover unbranded values, named and import collisions, and strict compilation of two independent outputs with equivalent and distinct brands.
- [x] GEN-07d — Export the plugin with target-specific artifact options and supported TypeScript application contract.
- [x] GEN-07c — Render exported `DB` and per-table interfaces, preserving supplied property keys. Escape identifiers safely, allocate deterministic collision-safe interface names, and fail on unrepresentable relation keys. Do not implement a data naming policy.
- [x] GEN-07b — Express mapped column operations via ordinary properties, `Generated<T>`, `GeneratedAlways<T>` or `ColumnType<Select, Insert, Update>`. Preserve asymmetric types and canonical brands, encode insert omission with `undefined` and prohibited writes with `never`. Strict column fixtures against Kysely 0.29.5 verify required and omittable inserts, forbidden writes, nullable reads, and branded inputs. Kysely treats nullable inserts as omittable. Report qualified errors for required nullable inputs and for required opaque inputs whose requiredness cannot be proved, including through named references.
- [x] Emit deterministic single-file output, LF endings, generated-file ownership header, no timestamps/absolute paths/runtime code. Relay identified unsupported relations and diagnostics without fabricating view types.
- [x] Test complete artifacts with synthetic application schemas, stable ordering, unusual relation and column keys and interface-name collisions. Strict compile tests against real Kysely cover valid selects/inserts/updates, required vs omittable fields, forbidden writes, nullable fields, asymmetric representations, correct and incorrect brands, and unbranded mode. Compile two independent full artifacts using canonical brand references to verify nominal compatibility.

**GEN-07a verification.** The generator package check, package build and workspace check passed. An isolated consumer loaded the packed renderer's ESM and CommonJS exports and compiled its generated brand reference against the packed canonical declaration.

**GEN-07c coverage.** Complete modules are tested for stable ordering, escaped property names, table alias collisions, ambiguous keys and omitted views. The Kysely strict compile fixture now imports two generated modules and passes branded values between them.

**GEN-07d verification.** The dynamic plugin validates the TypeScript application schema and accepts a relative fileName (default database.ts). Full artifact fixtures compile branded and unbranded queries against Kysely. Workspace checks passed with the versioned demo config. Core, TypeScript and generator builds passed, and both generator module formats produced an artifact.

**GEN-07b verification.** The generator package check, package build and workspace check passed. Both built module formats export the column renderer.

**Acceptance:** no imports of dialect, parser AST, driver, semantic resolver or mapper implementation; no dialect checks or data policy decisions. Identical mapped schema and generator options yield identical bytes. GEN-03 and GEN-06 are deliberately not prerequisites for unit implementation.

### GEN-08 — CLI composition and configuration

- [x] GEN-08a — Extend JSON/JS/TS and `package.json` config, `defineConfig` and the shipped JSON Schema with named mapper profiles and generator instances. Validate CLI-owned fields and profile references, preserve plugin options, and reuse config-relative plugin and output resolution. The CLI package check passed with config format, nested path, schema-only and migration compatibility regressions.
- [x] GEN-08b — Load and validate selected plugins through core and expose a reusable programmatic workflow. Reuse file, multipart and stdin inputs, resolve once, map once per selected named profile, and return grouped artifacts and diagnostics without requiring a driver or migration lock. Synthetic plugins verify selections, mapping reuse, config and compatibility failures, plugin errors and warnings.
- [x] GEN-08c — Route `codegen [generator]` through the Effect CLI to `generateCode`, preserving grouped results for GEN-09. Reuse `--config`, `--dialect` and `--schema` and report qualified diagnostics on stderr with the existing exit codes. Entry-point tests with synthetic plugins cover help, all and named selection, config-relative multipart input, stdin, invalid usage and generation failures in schema-only projects.

**Acceptance:** compatible new plugins require no CLI code changes; programmatic workflow supports returning artifacts without filesystem publication.

**GEN-08b verification:** `pnpm check` and `pnpm --filter @uncutsql/cli build` passed. The built public API exports `generateCode`.

**GEN-08c verification.** `pnpm check` and `pnpm --filter @uncutsql/cli build` passed. The built executable displays `codegen --help`.

### GEN-09 — File output and check mode

- [x] Resolve artifact paths inside configured output roots. Reject absolute/traversal paths, symlink escapes, duplicate destinations and overwrites of schema/config/migration inputs or unrelated files.
- [x] Preflight all selected outputs before writing. Establish generated ownership via recognizable header; do not automatically remove stale files in v1. Write changed files only, with atomic replacement per file and accurate partial-failure reporting (not a multi-file atomicity claim).
- [x] Implement read-only `--check` byte comparisons; missing or changed files fail with actionable paths, unchanged files succeed. Warnings remain visible; follow existing exit-code conventions.
- [x] Test path safety, ownership, collisions, no writes on preflight/generation failure, unchanged timestamps, read-only checks and I/O failures.

**Acceptance:** output cannot inadvertently rewrite inputs or unowned files; check mode never writes.

### GEN-10 — Architectural conformance and end-to-end integration

- [x] Add automated dependency-boundary checks to the existing workspace check mechanism. Disallow concrete dialect imports by mappers/generators, mapper/generator imports by dialects, target library dependencies in core/mappers, and concrete plugin imports in generic CLI orchestration. Test implementation as well as public dependency declarations; avoid adding a heavyweight tool if existing checks suffice.
- [x] Use a synthetic second dialect providing equivalent semantic facts and verify that the same mapper and unmodified Kysely generator produce identical mapped schemas and output. Verify independent synthetic application consumers agree on type and brand identity; do not ship another dialect or generator.
- [x] Add a runnable multipart demo with defaulted keys, FK brands, nullable references, required fields, generated columns, dynamic/STRICT tables, and unsupported views with diagnostics. Exercise default branding and opt-out through the CLI; test schema edits, stale check and regeneration without a live DB.
- [x] Compile and exercise the generated Kysely types against the documented runtime assumptions. Verify regressions and workspace integration, including migration and editor behavior. Tests discovered during earlier tasks stay with their implementation; this milestone adds cross-layer coverage, not deferred unit tests.

**Acceptance:** architectural invariants are mechanically checked and the complete SQLite-to-Kysely path works independently of migrations; no generator-specific decisions leak into upstream layers.

### GEN-11 — Documentation and release readiness

- [x] Document quick start, schema-only CLI usage, config defaults and precedence, branding/nominal compatibility and trust boundaries, operation-specific types, runtime profile assumptions, dynamic SQLite limitations, overrides, unsupported views, diagnostics and CI check mode.
- [x] Document extension contracts and package ownership using minimal synthetic examples, without implementing a second concrete mapper/generator. Provide a migration-independent example and explain how to consume generated types.
- [x] Verify public exports, packed-package installability outside source workspace resolution, shared brand type-only import resolution, plugin loading, workspace build/check ordering and relevant distribution metadata. Run full formatting/lint/type/test/build checks as supported.
- [x] Update canonical root/package roadmap status only after verification. Preserve unrelated gates, tasks and history.

**Acceptance:** a clean consumer can install the relevant packages, generate and import `DB` with branded types by default, disable branding, and pass check mode; the current workspace remains healthy. No publication itself is required.

**Release verification.** The workspace check and build passed, including migration regressions and package boundary checks. The VS Code host verified foreign key navigation, Outline and diagnostics in its isolated profile. A fresh project installed the six packed UncutSQL dependencies, Kysely 0.29.5 and TypeScript 5.9.3. The installed CLI generated both profiles and passed `--check`. A strict NodeNext consumer compiled branded and plain inserts, checked cross-format brand assignability and executed the example queries against native SQLite. No packages were published.

### GEN-12 — Effect SQL model generator

- [x] Scaffold `libs/generator-effect` and render one `Model.Class` per mapped table targeting Effect 4.1.4. Each column is a `Model.Field` with separate select, insert and update schemas. The JSON variants reuse the same application representations. Prohibited writes render as `Schema.optionalKey(Schema.Never)` and omittable writes as `Schema.optionalKey`. Export a `tables` lookup keyed by mapped table name.
- [x] Render named types as runtime schemas with deterministic, collision-safe aliases. Report missing and cyclic references, non-finite literals and duplicate keys as qualified errors. Opaque external types have no runtime schema and produce an `effect-opaque-type` diagnostic instead of a substitution.
- [x] Refine branded values to the canonical type-only `Brand<Base, Identity>` from `@uncutsql/typescript`. Do not use Effect's native brand helper, so a generated Effect ID is assignable to the Kysely ID of the same profile.
- [x] Extract the shared single-file plugin plumbing into `makeTypeScriptFileGenerator` in `@uncutsql/typescript` and reuse it from the Kysely generator without output changes. The plumbing covers contract negotiation, `fileName` option decoding, mapper error relay and omitted-relation warnings. Extend the package boundary check to every `generator-*` package.
- [x] Add the generator to the multipart demo with the shared branded profile. Run all four `SqlModel.makeRepository` operations against in-memory SQLite, and check that insert and update schemas reject missing required and computed fields.

**Acceptance:** the generator imports only core and the TypeScript contract and makes no data policy decisions. Identical mapped schemas and options yield identical bytes. Kysely and Effect outputs from one profile agree on key brand identity.

**Verified:** `pnpm check` passed, including formatting, lint, boundary checks, types and every package test suite. Generator tests import the generated module at runtime and verify output stability, named dependencies, operation schemas and the error cases above. The demo test compiles the Effect example, which assigns a model ID to the Kysely `AccountsId`, and runs it. `codegen --check` passed for the demo and the generator package build passed. No packed-package install outside the workspace has been run for this generator.

## Representative result

```sql
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL
);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES users(id),
  reviewer_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

Illustrative result with the conventional profile and default branding (alias names and order may follow final naming rules):

```ts
import type { Generated } from "kysely";

// Generated by UncutSQL. Do not edit.
import type { Brand } from "@uncutsql/typescript";

export type UserId = Brand<number, "users.id">;
export type OrderId = Brand<number, "orders.id">;

export interface UsersTable {
  id: Generated<UserId>;
  email: string;
}

export interface OrdersTable {
  id: Generated<OrderId>;
  customer_id: UserId;
  reviewer_id: UserId | null;
  created_at: Generated<string>;
}

export interface DB {
  users: UsersTable;
  orders: OrdersTable;
}
```

Identity strings here are simplified; the canonical scheme must handle qualification, collisions and configured namespaces. With `branding: false`, the same columns map to `number` (or `number | null`), and no brand declarations/imports are emitted. The generator is unchanged; only the mapped input differs.

## Roadmap integration and planning rules

Keep this file at repository root as `ROADMAP.codegen.md` and reference it from `ROADMAP.md` under the code generation initiative. Before integration, it may be discovered as a root `ROADMAP.*.md` file by the planner; GEN-01 is the entry milestone, subject to existing workspace priorities. The root workspace roadmap controls cross-project scheduling. Package `DEVELOPMENT.md` Roadmap sections may hold detailed task/status ownership, with links rather than duplicate actionable entries. Do not mark work done merely because this roadmap exists. Update any new package `DEVELOPMENT.md` roadmap as part of scaffolding; use workspace discovery rather than hardcoding package lists in runner prompts.

GEN-03, GEN-04 can proceed after GEN-02. GEN-05 and GEN-08 are independent after GEN-04. GEN-06 and GEN-07 can proceed independently after GEN-05. GEN-09 follows GEN-08. Only conformance requires all branches. The planner must not infer that existing editor feedback gates have been satisfied or supersede existing priorities simply because codegen is new.

## Out of scope

- Any concrete generator other than Kysely and Effect SQL, any application ecosystem other than TypeScript, new production dialects, and automatic driver discovery.
- General view/query type inference, CHECK-derived value unions, trigger/expression analysis, runtime validation and database introspection for generation.
- Watch mode, generation on migrate/save, VS Code codegen commands, automatic stale-file deletion, and publishing packages automatically.
- General TypeScript AST/compiler infrastructure, speculative type-system features and target-specific SQL workarounds.

## Verification limits and references

The initial proposal was audited against the repository in GEN-01. The implementation supports SQLite, the TypeScript application contract v1, and the Kysely and Effect SQL generators. The [quick start](docs/codegen.md) documents the tested configuration and supported runtime assumptions.

- [UncutSQL repository](https://github.com/cahnory/uncutsql)
- [SQLite CREATE TABLE](https://www.sqlite.org/lang_createtable.html), [typing and affinity](https://www.sqlite.org/datatype3.html), [STRICT tables](https://www.sqlite.org/stricttables.html), [generated columns](https://www.sqlite.org/gencol.html)
- [Kysely ColumnType](https://kysely-org.github.io/kysely-apidoc/types/ColumnType.html), [Generated](https://kysely-org.github.io/kysely-apidoc/types/Generated.html), [GeneratedAlways](https://kysely-org.github.io/kysely-apidoc/types/GeneratedAlways.html)
- [Effect SQL model API](https://effect.website/docs/v4/api/effect/sql/SqlModel)
