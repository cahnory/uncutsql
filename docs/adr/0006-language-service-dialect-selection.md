# ADR 0006 — Language service contract and dialect selection in the VS Code extension

**Accepted (DIA-09-1, 2026-11-30).** This ADR records the design decisions that DIA-09 needs before implementation starts. The [multi-dialect roadmap](../roadmaps/dialects.md#dia-09--language-service-selects-the-dialect) tracks implementation status. The decisions are based on the source at `8775d07`, the [integration-boundary audit](../dialects-audit.md#5-language-service-and-vs-code-extension) and [ADR 0003](0003-postgresql-schema-subset.md), which assigns `./language-service` to DIA-09 (`docs/adr/0003-postgresql-schema-subset.md:32`). Paths are relative to the repository root. [ADR 0018](0018-language-service-rename.md) extends the contract with optional rename support.

## Context

- **The SQLite service.** `libs/sqlite/src/language-service.ts` is published as `@uncutsql/sqlite/language-service` (`libs/sqlite/package.json:14,28-31`, built by `libs/sqlite/tsdown.config.ts:7`). It is not reachable through the `Dialect` contract (`libs/core/src/dialect.ts:9-37`).
  - `SchemaSymbol.kind` is `Statement["_tag"] | "Column"` (`language-service.ts:14-20`), SQLite's statement union. `SchemaDocument` (`:26-31`) holds diagnostics, references (`schema`, `table`, `column?`, `:21-25`), symbols and the declared `tables`.
  - `analyzeSchema` (`:43-111`) calls `schema.decodeWithSourceMap` (`:45`). SQLite's schema is wrapped in a document at assembly (`libs/sqlite/src/grammar.ts:418`). A parse failure becomes one diagnostic at the failure offset (`:46-49`). Names are read from `Identifier` nodes with SQLite's `nameIdentifier` (`:51-53`). The selection of a statement is the last child of its `TableReference` node (`:56,62`). View column lists become `Column` children (`:65-77`). Only `CreateTable` and `CreateTableAs` are navigation targets (`:78-82`), in the namespace `main` or `temp` by default (`:81`). Foreign keys are found through `ForeignKeyClause` and `ReferencedColumns` nodes (`:93-108`).
  - `referenceAt` (`:113-115`) finds the reference under an offset. `definitions` (`:117-130`) compares namespaces, tables and columns with `uppercaseAscii` (`:118`), SQLite's case-insensitive rule.
  - Other users: `libs/sqlite/tests/language-service.test.ts:4` and the baseline script (`scripts/bench/dialect-baseline.ts:15,202-204,264-268`).
- **The extension** (`apps/vscode/src/extension.ts`).
  - It imports `resolveConfig` and `schemaFiles` from `@uncutsql/cli` and the service statically from `@uncutsql/sqlite/language-service` (`:7-9`). The document selector is the `sql` language on `file` URIs (`:11`), and `activationEvents` is `onLanguage:sql` (`apps/vscode/package.json:29-31`).
  - `schemaPath` (`:16-45`) walks from the document up to its workspace folder and calls `resolveConfig` in each directory (`:24`). A config whose dialect specifier is not exactly `"@uncutsql/sqlite"` disables the extension for that file (`:26-28`). Without a config, a `*.uncut.sql` file is analyzed on its own (`:18`).
  - `kinds` (`:47-54`) maps SQLite statement tags to VS Code symbol kinds, which `outline` uses (`:56-66`). The analysis cache is a per-activation `WeakMap` keyed by document and version (`:70-82`). Diagnostics carry the source `UncutSQL` (`:95-108`), and errors go to `console.error` (`:109-114`).
  - Navigation (`:141-181`) lists the project's files with `schemaFiles` (`:152`). It analyzes open documents from their buffer and closed files from disk (`:164-177`).
  - Packaging: `@uncutsql/cli`, `@uncutsql/sqlite` and `effect` are dev dependencies (`apps/vscode/package.json:22-28`), bundled into one CommonJS file with only `vscode` external (`apps/vscode/tsdown.config.ts:4-8`). The extension refuses untrusted workspaces (`package.json:36-38`). It therefore already runs project code: `resolveConfig` imports `uncutsql.config.{js,ts,…}` files (`libs/cli/src/config.ts:209-212`).
- **Tests.** `apps/vscode/tests/run.ts` copies `apps/demo/examples/multipart` into a temporary directory and adds a decoy file (`:8-11`). It starts VS Code with an isolated profile (`:12-28`). `apps/vscode/tests/host.cjs` checks F12 navigation on open and closed targets (`:10-37`), Outline children (`:38-46`) and a parse diagnostic that appears and clears (`:47-68`). The test runs with `pnpm --filter uncutsql-vscode check:editor` (`apps/vscode/package.json:19`). It is not part of `pnpm check` (`package.json:15`), because it needs a VS Code executable.
- **CLI selection and loading.** `UncutConfig.dialect` is one specifier string (`libs/cli/src/config.ts:25`). `resolveConfig` (`config.ts:181`) returns it as a `PluginSelection { directory, specifier }` (`:128-131`). A flag resolves from the working directory, a config value from the config directory (`select`, `:255-262`). `load` (`libs/cli/src/plugins.ts:22-65`) accepts `file:` URLs, relative or absolute paths, and bare packages through `import-meta-resolve` from the selection directory (`:33-37`). It imports the module and takes the named export from `exportNames` (`:15-20`), falling back to `default` (`:40`). For a dialect it requires `name` and five functions, `parse` through `encodeMigration` (`:50-62`). `loadDialect` is not part of the published CLI API. `libs/cli/src/api.ts:11-12` exports only `resolveConfig` and `schemaFiles` of this area.
- **PostgreSQL.** `@uncutsql/postgresql` exports only `.` and `./tokens` (`libs/postgresql/package.json:11-15`), and no `dialect` record until DIA-05-5 (`docs/adr/0003-postgresql-schema-subset.md:33`).
  - The published `schema` is a plain `Codec` (`libs/postgresql/src/grammar.ts:182`). It has no `decodeWithSourceMap`, but `document(codec, trivia)` from `@uncutsql/codec` (`libs/codec/src/document.ts:14-35`) adds one, as the tests do (`libs/postgresql/tests/create-table.test.ts:415,455`). `schemaRule` emits one node per statement, whose kind is the statement tag (`libs/postgresql/src/codecs/schema.ts:168`).
  - Located kinds today: `CreateSchema`, `CreateTable`, `ColumnDefinition`, `CreateIndex`, `CreateView`, `ColumnConstraint`, `TableConstraint` and `TypeName`, plus the lexical `Identifier`, `String`, `Number` and `Operator` (`codecs/create-table/create-table.ts:64-65,170-171`, `codecs/create-table/table-constraints.ts:180-185`, `codecs/lexical.ts:76-105`).
  - `decodeQualifiedName` (`codecs/create-table/clauses.ts:108-121`) pushes one or two flat `Identifier` nodes into the caller's node list. `decodeReferences` (`clauses.ts:285-291`) reads the target through it, then the referenced columns, without a node of its own. In `FOREIGN KEY (a) REFERENCES s.t (b)`, the local columns, the target and the referenced columns are therefore sibling `Identifier` nodes of one `TableConstraint` node (`table-constraints.ts:155`). The same function reads the names of `CREATE TABLE`, the `ON` target of `CREATE INDEX` (`create-index.ts:265`) and `CREATE VIEW` (`create-view.ts:125`).
  - Names are semantic. Unquoted words fold to lower case, ASCII only (`libs/postgresql/src/lexer/identifier.ts:65`), and quoted names stay verbatim (`identifier.ts:41-43`). Unqualified objects belong to `defaultNamespace = "public"` (`libs/postgresql/src/model/identity.ts:13`, `database.ts:109-110`).
- **Latency.** `analyzeSchema` latency is essentially parse latency (`docs/dialects-baseline.md:116`). Demo files stay under 6 ms median, and the 200-table synthetic schema takes about 3 s (`:63-96`). The reduced gate configuration is `node scripts/bench/dialect-baseline.ts --tables 25 --synthetic-runs 3 --synthetic-warmup 0` (`docs/adr/0002-multi-dialect-grammar-composition.md:120`). No PostgreSQL language-service measurement exists.

## Decision 1 — A dialect-neutral language-service contract in core

New module `libs/core/src/language-service.ts`, re-exported from `libs/core/src/index.ts`:

```ts
/** Zero-based UTF-16 offsets into the analyzed text; `end` is exclusive. */
export interface SourceSpan {
  readonly end: number;
  readonly start: number;
}

export type SchemaSymbolKind = "column" | "index" | "namespace" | "table" | "trigger" | "view";

export interface SchemaSymbol {
  readonly children: readonly SchemaSymbol[];
  /** Short context shown next to the name, such as the written namespace. */
  readonly detail?: string;
  readonly kind: SchemaSymbolKind;
  readonly name: string;
  readonly range: SourceSpan;
  readonly selection: SourceSpan;
}

export interface SchemaDiagnostic extends SourceSpan {
  readonly message: string;
}

/** A declaration that references can target. `key` is opaque and normalized by the dialect. */
export interface SchemaDeclaration {
  readonly key: string;
  readonly selection: SourceSpan;
}

export interface SchemaReference extends SourceSpan {
  readonly key: string;
}

export interface SchemaAnalysis {
  readonly declarations: readonly SchemaDeclaration[];
  readonly diagnostics: readonly SchemaDiagnostic[];
  readonly references: readonly SchemaReference[];
  readonly symbols: readonly SchemaSymbol[];
}

export interface LanguageService {
  /** Analyzes one document. Synchronous and total: it never throws, and a parse failure is a diagnostic. */
  readonly analyze: (source: string) => SchemaAnalysis;
}

export const referenceAt: (analysis: SchemaAnalysis, offset: number) => SchemaReference | undefined;
export const definitions: (reference: SchemaReference, analysis: SchemaAnalysis) => SourceSpan[];
```

- **Neutral kinds.** The vocabulary names object kinds, not statement tags. The extension maps them to VS Code: `namespace` → `Namespace`, `table` → `Struct`, `view` → `Interface`, `index` → `Key`, `trigger` → `Event`, `column` → `Field`. Today's mapping (`extension.ts:47-54`) gives the same VS Code kinds for every SQLite symbol. A new object kind extends the vocabulary explicitly, as invariant 9 requires for semantic data.
- **Opaque keys replace name comparison.** A reference and a declaration match when their keys are equal (`===`). Each dialect builds keys from its own normalization: SQLite from `uppercaseAscii` (Decision 4), PostgreSQL from semantic names (Decision 3). The extension and core therefore never fold case or default a namespace. `definitions` returns the selections of the declarations whose key equals the reference's key, in declaration order. `referenceAt` returns the first reference with `start <= offset < end`, as today (`language-service.ts:113-115`). These two helpers are the only runtime code in the module. They read no SQL.
- **Plain data, synchronous.** `analyze` returns plain objects and runs no Effect across the module boundary. A dynamically loaded dialect brings its own copy of `effect`, distinct from the one bundled in the extension (Decision 2). Plain data keeps that safe. SQLite already runs its parse with `Effect.runSync` inside the service (`language-service.ts:45`), so a synchronous contract changes no timing.
- **Diagnostics are parse errors.** Both services report one diagnostic at the parse failure offset, spanning one character, as today (`:46-49`). `toDatabaseSchema` diagnostics carry no source position, so they stay out of DIA-09.
- **Where the types live.** In core, next to the other plugin contracts (`Dialect`, `MigrationExecutor`, `GeneratorPlugin`, `libs/core/src/index.ts:4-26`). Every dialect package already depends on core, and the extension imports core. The module names no dialect, SQL construct or identifier rule, so invariant 7 holds.
- **A separate export, not a `Dialect` member.** A dialect package provides the service as a named export `languageService: LanguageService` from the module that its specifier resolves to (the package root), next to `dialect`. It also keeps a `./language-service` entry point for direct consumers. The service never requires a `dialect` record. Selection (Decision 2) imports only this export.

## Decision 2 — Selection from project configuration

**Loader in the CLI.** `libs/cli/src/plugins.ts` gains `loadLanguageService(selection: PluginSelection): Effect<LanguageService | undefined, PluginError>`, exported from `libs/cli/src/api.ts`.

- It resolves and imports the specifier exactly as `load` does (`plugins.ts:33-38`), so `file:` URLs, relative and absolute paths, and bare packages resolved from the config directory all work as they do for the CLI.
- It reads only the named `languageService` export. It ignores `default`, which is the dialect adapter's fallback (`:40`).
- A missing export gives `undefined`. A present export that is not a record with an `analyze` function, or a module that cannot be resolved or imported, fails with `PluginError`.
- It does not validate the `dialect` export. A package that has a service and no `dialect` record yet, as PostgreSQL before DIA-05-5, is accepted.

**Extension flow.** `schemaPath` becomes `projectFor(doc)`. It returns `{ path, service }` or `undefined`, and keeps today's config walk and schema-path rules (`extension.ts:16-45`) unchanged.

- **No config, or a config without `dialect`:** the bundled SQLite service, imported statically from `@uncutsql/sqlite/language-service`. That preserves today's behavior for `*.uncut.sql` files without configuration (`:18`) and for configs without a dialect, which the CLI also treats as unselected. This import is the only place the extension names a dialect package. It is a default, not a branch: no code compares a configured specifier with it.
- **A configured `dialect`:** `loadLanguageService(config.dialect)`. The exact-string check (`:26-28`) is removed. A configured `@uncutsql/sqlite` is loaded from the project like any other specifier, so the project's installed version is used.
- **The module provides no `languageService`:** the extension stays inactive for that project's documents, as it does today for non-SQLite specifiers. It shows one warning per selection and session (`window.showWarningMessage`): "<specifier> provides no UncutSQL language service". It never falls back to SQLite, which would report SQLite parse errors in another dialect's files.
- **Loading fails:** the same inactive state, with one warning carrying the `PluginError` message, such as an uninstalled package.
- **Cache.** Loaded services are cached per activation in a `Map` keyed by `directory` and `specifier`. Entries are cleared when the existing config watcher fires (`:117-128`). Node's module cache is never evicted, so editing a relative dialect module requires restarting the extension host. The README says so. The analysis cache keeps its `WeakMap` and also records the service, so a document whose project switches dialect is re-analyzed.
- **Navigation** analyzes the other schema files with the service of the requesting document's project, the same project that `schemaFiles` lists.
- The selector (`sql` on `file` URIs) and the activation event are unchanged. Every service runs inside the trusted workspace that the extension already requires.

**Packaging.**

- `apps/vscode/package.json` dev dependencies become `@uncutsql/cli`, `@uncutsql/core` (contract types and the two helpers), `@uncutsql/sqlite` (the bundled default) and `effect`. `@uncutsql/postgresql` is **not** a dependency of the extension.
- The bundle grows only by the core helpers and the loader. PostgreSQL support comes from the project's own `node_modules`, which the CLI needs anyway. The extension supports PostgreSQL as soon as `@uncutsql/postgresql` exports `languageService` (DIA-09-6), independently of the DIA-05 `dialect` record.
- The bundled extension already performs `import()` of project files for JavaScript configs (`config.ts:212`), so dynamic loading adds no new mechanism to the bundle.
- **Development risk.** In this workspace, `@uncutsql/*` packages resolve to their TypeScript sources (`libs/sqlite/package.json:12-16`). Loading them in the extension host requires its Node to strip types. That is unverified for VS Code's Electron, so the tests do not depend on it (Decision 5). DIA-09-4 records whether the README's development command (`apps/vscode/README.md:9-13`) still works. If not, it documents a preparation step that reuses the test's stand-in packages.

## Decision 3 — The PostgreSQL language service

`libs/postgresql/src/language-service.ts` exports `languageService`. `src/index.ts` re-exports it, and the package adds the `./language-service` entry point (`package.json` `exports` and `publishConfig.exports`, `tsdown.config.ts` entries), as ADR 0003 reserved. It imports only `@uncutsql/codec`, `@uncutsql/core` and its own modules.

**Parsing.** `const parser = document(grammar.schema, trivia)` is built once at module load from the default grammar (`grammar.ts:173,182`) and the package's `trivia`. `analyze` runs `parser.decodeWithSourceMap` with `Effect.runSync(Effect.result(…))`. A failure gives the single diagnostic of Decision 1. The grammar and its published codecs do not change.

**Names** come from `Identifier` nodes decoded with `grammar.names.columnLabel` at the node's start. That gives the semantic name the AST holds: folded when bare, verbatim when quoted.

**Symbols (Outline)**, flat and in document order like SQLite:

| Statement       | Kind        | Name and selection                                | Children                                                             | `detail`                         |
| --------------- | ----------- | ------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------- |
| `CREATE SCHEMA` | `namespace` | the schema name                                   | none                                                                 | none                             |
| `CREATE TABLE`  | `table`     | the last `Identifier` of the `QualifiedName` node | one `column` per `ColumnDefinition`, named by its first `Identifier` | the written schema, if qualified |
| `CREATE INDEX`  | `index`     | the index name                                    | none                                                                 | the target's written schema      |
| `CREATE VIEW`   | `view`      | the last `Identifier` of the `QualifiedName` node | one `column` per name in the optional column list                    | the written schema, if qualified |

Table constraints are not listed, as in SQLite. `range` is the statement's node in every case.

**Foreign key navigation.** The model and source maps allow it once the nodes below exist.

- Declarations: each `CREATE TABLE` declares the key `JSON.stringify([namespace, table])`, and each of its columns `JSON.stringify([namespace, table, column])`. The namespace is the written schema or `defaultNamespace` (`public`). The subset fixes `search_path` (ADR 0003 Decision 3), so that default is exact.
- References: each `ReferencesClause`, in a column constraint or in a `FOREIGN KEY` table constraint, gives one reference over its `QualifiedName` node, with the table key. Each `Identifier` in its `ReferencedColumns` node gives one reference with the column key.
- Case folding is handled by the keys: `REFERENCES App.Accounts (ID)` targets `app.accounts (id)`, while `"Accounts"` targets only a table declared with the quoted name `Accounts`.
- Without a referenced column list, PostgreSQL targets the primary key. Navigation then goes to the table only, as in SQLite. Views, `CREATE INDEX … ON` targets and query tables are not references in DIA-09, also as in SQLite.

**Source-map support to add in `libs/postgresql`.** These are node additions only. AST values, encoding and fixtures do not change.

1. `decodeQualifiedName` (`clauses.ts:108-121`) wraps what it reads in one `QualifiedName` node, whose children are the one or two `Identifier` nodes. Its four callers (CREATE TABLE, CREATE INDEX target, CREATE VIEW, `decodeReferences`) inherit it.
2. `decodeReferences` (`clauses.ts:285`) emits a `ReferencesClause` node from the target to the end of the clause. Its children are the `QualifiedName` node, a `ReferencedColumns` node around the nodes of the referenced-columns codec when present, and the remaining clause nodes.

Without these nodes, a `FOREIGN KEY` constraint has only sibling identifiers (Context). Recovering roles from their order would couple the service to every optional clause of the grammar.

**Model diagnostics** (undeclared schema, `CREATE SCHEMA public`, name length) stay out of scope, because `toDatabaseSchema` diagnostics carry no span (Decision 1).

## Decision 4 — SQLite moves to the contract

`libs/sqlite/src/language-service.ts` exports `languageService: LanguageService`, and `src/index.ts` re-exports it. The walk over source nodes stays as it is (`language-service.ts:43-111`), with these changes:

- **Kinds.** `CreateTable` and `CreateTableAs` become `table`, `CreateIndex` becomes `index`, `CreateTrigger` becomes `trigger`, `CreateView` becomes `view`, and `Column` becomes `column`. SQLite sets no `detail`, so its Outline is unchanged.
- **Keys.** A table declares `JSON.stringify([uppercaseAscii(namespace), uppercaseAscii(table)])`, and each column the same key with `uppercaseAscii(column)` appended. The namespace is computed as today (`:81`). References use the same construction. Key equality is exactly the `uppercaseAscii` comparison of `definitions` (`:117-130`), so navigation targets do not change. Views remain non-targets.
- **Diagnostics, ranges and selections** are unchanged.

**Breaking changes**, recorded in `libs/sqlite/README.md` under "Breaking changes" (`libs/sqlite/README.md:190`) with an introduction line for DIA-09:

- `@uncutsql/sqlite/language-service` no longer exports `analyzeSchema`, `referenceAt`, `definitions`, `SchemaSymbol`, `SchemaDocument` or `Span`. Use `languageService.analyze(source)`, and `referenceAt`, `definitions`, `SchemaSymbol`, `SchemaAnalysis` and `SourceSpan` from `@uncutsql/core`.
- `SchemaSymbol.kind` holds the neutral kinds instead of statement tags (mapping above).
- `SchemaDocument.tables` and `references` with `schema`, `table` and `column` fields are replaced by `declarations` and `references` with opaque keys.
- Added: `languageService` is also exported from `@uncutsql/sqlite`.

`scripts/bench/dialect-baseline.ts` calls `languageService.analyze` and keeps its operation label, so rows stay comparable with `docs/dialects-baseline.md`.

## Decision 5 — Test plan

**Unit tests.**

- **Core** (`libs/core/tests/language-service.test.ts`): `referenceAt` with half-open spans, overlapping and missing references; `definitions` with several matches, no match, and keys that differ only in case (no folding in core).
- **CLI** (`libs/cli/tests/plugins.test.ts`): `loadLanguageService` with a bare package, a relative path, an absolute path and a `file:` URL; `undefined` for a module without the export, even with a `default`; `PluginError` for a non-record export, a missing `analyze` and an unresolvable specifier; and acceptance of a module that exports a service but no `dialect`.
- **SQLite** (`libs/sqlite/tests/language-service.test.ts`): the existing cases rewritten against the contract, with the same spans, plus the kind mapping for every statement kind. A key-parity case covers mixed-case and `temp`/`main` references. `analyze` returns a diagnostic, never throws, for empty input, a lone `;` and random bytes.
- **PostgreSQL** (`libs/postgresql/tests/language-service.test.ts`):
  - a diagnostic at the failure offset;
  - Outline kinds, names, selections, `detail` and children for each statement kind;
  - navigation from column and table constraints, qualified and unqualified targets, folding of bare names, quoted names that do not match folded ones, `public` against another schema of the same table name, and a reference to a table in another document through keys;
  - totality on malformed input.
    The node additions get assertions in `tests/create-table.test.ts`, `create-index.test.ts` and `create-view.test.ts`, and the conformance and native suites pass unchanged.

**Extension host** (`pnpm --filter uncutsql-vscode check:editor`). `run.ts` builds a temporary multi-root workspace (`.code-workspace`) with these folders:

| Folder       | Content                                                                                         | Checks in `host.cjs`                                                                                                             |
| ------------ | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `sqlite`     | `apps/demo/examples/multipart` plus the decoy, config `"dialect": "@uncutsql/sqlite"`           | today's navigation, Outline and diagnostic checks, now through the dynamically loaded module                                     |
| `postgresql` | `apps/vscode/tests/fixtures/postgresql/`, config `"dialect": "@uncutsql/postgresql"`, two files | Outline (namespace, table with columns, index, view), F12 across files with folding and `public`, a parse diagnostic that clears |
| `loose`      | one `*.uncut.sql` file and no config                                                            | Outline from the bundled SQLite default                                                                                          |
| `relative`   | config `"dialect": "./dialect.mjs"`, which re-exports `languageService` from `@uncutsql/sqlite` | Outline present: relative specifiers resolve from the config directory                                                           |
| `no-service` | config `"dialect": "./dialect.mjs"` with no `languageService` export                            | no Outline and no diagnostics after a broken edit                                                                                |

- The PostgreSQL fixture lives under `apps/vscode/tests/` rather than `apps/demo/examples/`. The baseline script parses every `apps/demo/examples/**/*.sql` file with SQLite (`docs/dialects-baseline.md:32`), and the fixture must not depend on the DIA-06 demo.
- **Stand-in packages.** Bare specifiers must resolve from the temporary directory, and the test must not rely on type stripping in the extension host (Decision 2). `run.ts` therefore bundles `libs/sqlite/src/index.ts` and `libs/postgresql/src/index.ts` with tsdown (already an `apps/vscode` dev dependency) into self-contained ESM files. It writes them as `node_modules/@uncutsql/{sqlite,postgresql}/` at the root of the temporary directory, each with a minimal `package.json`. The entries are build inputs, not imports, so `apps/vscode` gains no dialect dependency.
- `check:editor` is not part of `pnpm check`. Every slice that changes the extension runs it explicitly. If no VS Code executable is available (`code` or `VSCODE_CLI`), the slice reports `blocked` rather than `done`.
  - **Amended (2026-12-05).** Where VS Code cannot start, because there is no executable or because the slice runs in a sandbox that cannot launch applications, the slice says so in its summary instead of reporting `blocked`. The check must then pass before the change is committed, run where VS Code can start; the roadmap runner's validation does this whenever `apps/vscode` changes.

**Latency.**

- SQLite: DIA-09-3 runs the reduced baseline configuration before and after its change on the same machine. The `analyze` medians of the demo files and of the 25-table synthetic schema must stay within 5 % of the "before" run. The slice also compares them with `docs/dialects-baseline.md`.
- PostgreSQL: no baseline exists. DIA-09-6 adds PostgreSQL rows to the baseline script: the fixture files and a deterministic 25-table synthetic PostgreSQL schema with foreign keys. It records them in a "PostgreSQL language service (DIA-09)" section of `docs/dialects-baseline.md` as the reference for later milestones.
- Extension: DIA-09-4 records the one-time cost of loading a service dynamically, which is paid once per project and activation.

## Decision 6 — Implementation slices

Each slice fits one session, ends with `pnpm check` green, and updates the DIA-09 status in `docs/roadmaps/dialects.md`. No slice extracts shared components between dialects (DIA-08). The contract of Decision 1 is the only shared addition.

1. **DIA-09-2 — Contract and loader.** Files: `libs/core/src/language-service.ts`, `libs/core/src/index.ts`, `libs/core/tests/language-service.test.ts`; `libs/cli/src/plugins.ts` (`loadLanguageService`), `libs/cli/src/api.ts`, `libs/cli/tests/plugins.test.ts` with fixture modules. Tests: the core and CLI cases of Decision 5. No consumer changes.
2. **DIA-09-3 — SQLite on the contract; the extension consumes it statically.** Files: `libs/sqlite/src/language-service.ts`, `src/index.ts`, `tests/language-service.test.ts`, `README.md` (breaking changes); `scripts/bench/dialect-baseline.ts`; `apps/vscode/src/extension.ts` (neutral `kinds`, core helpers, keys; the exact-string check stays for now), `apps/vscode/package.json` (`@uncutsql/core`), `pnpm-lock.yaml`. Checks: SQLite unit tests, the unchanged host test through `check:editor`, and the before/after latency comparison.
3. **DIA-09-4 — Selection from configuration.** Files: `apps/vscode/src/extension.ts` (`projectFor`, loader, fallback, warnings, caches), `apps/vscode/tests/run.ts` (multi-root workspace, SQLite stand-in package, `loose`, `relative` and `no-service` folders), `apps/vscode/tests/host.cjs`, `apps/vscode/README.md` (selection, fallback, restart note, development command), `apps/vscode/package.json` (dialect-neutral `description`). Checks: `check:editor` for every SQLite-side row of Decision 5, a grep showing that `apps/vscode/src` names no dialect except the default import, and the recorded load cost.
4. **DIA-09-5 — PostgreSQL source-map nodes.** Files: `libs/postgresql/src/codecs/create-table/clauses.ts` (`QualifiedName`, `ReferencesClause`, `ReferencedColumns`), and the constraint codecs only if the referenced-columns wrapping needs it; `tests/create-table.test.ts`, `create-index.test.ts`, `create-view.test.ts`. Checks: node assertions; conformance and native suites unchanged.
5. **DIA-09-6 — PostgreSQL language service.** Files: `libs/postgresql/src/language-service.ts`, `src/index.ts`, `package.json` (`./language-service` entry point), `tsdown.config.ts`, `tests/language-service.test.ts`, `tests/package.test.ts` (the new entry imports), `README.md`; `scripts/bench/dialect-baseline.ts` and `docs/dialects-baseline.md` (PostgreSQL rows). Checks: the PostgreSQL unit cases of Decision 5 and the recorded latency. Depends on DIA-09-5.
6. **DIA-09-7 — PostgreSQL in the extension host and closure.** Files: `apps/vscode/tests/fixtures/postgresql/` (config and two schema files), `apps/vscode/tests/run.ts` (PostgreSQL stand-in and folder), `apps/vscode/tests/host.cjs`, `apps/vscode/README.md` (PostgreSQL support), `docs/roadmaps/dialects.md` (DIA-09 items and acceptance), `docs/architecture.md` (one paragraph under "Portable engine and dialect adapters" that points to this ADR). Checks: `check:editor` with every row of Decision 5, then the full `pnpm check`. Depends on DIA-09-4 and DIA-09-6.

## Rejected alternatives

- **An optional `languageService` member of `Dialect`.** Selection would have to load and validate a full dialect record, including `lowerMigration` and `encodeMigration` (`plugins.ts:50-62`), just to provide an editor feature. PostgreSQL would have no service until DIA-05-5. The `Dialect` generics (`Ast`, `PhysicalPlan`, Effect channels) mean nothing to the editor.
- **Contract types in the extension, or a new `@uncutsql/language-service` package.** Dialect packages cannot depend on an application. A new package would add a manifest, a build and boundary rules for six interfaces and two functions, while core already holds every plugin contract.
- **Bundling known dialect packages in the extension.** Choosing among them needs a table of specifiers, which means branching on names. It ignores relative and third-party dialects, can disagree with the version the project installs for the CLI, and grows the bundle with each dialect.
- **Comparing names in the extension, or a dialect-provided `definitions` function.** The extension would need each dialect's case-folding and default-namespace rules. Normalized opaque keys move that knowledge into the service and let the extension match across files with `===`.
- **Exposing the AST and source map and walking node kinds in the extension.** Node kinds are grammar internals that differ per dialect (`TableReference` in SQLite, `QualifiedName` in PostgreSQL), so the extension would branch on them.
- **An Effect-returning `analyze`.** The loaded dialect and the bundled extension use different `effect` instances, and the extension runs every call synchronously anyway.
- **Falling back to SQLite when the configured dialect has no service or fails to load.** That would report SQLite parse errors in PostgreSQL files.
- **Reading the service from the `default` export or from a new `languageService` config key.** `default` is already the dialect adapter's fallback. A second key could disagree with `dialect`, and the dialect specifier already identifies the package.
- **Model diagnostics in the editor now, or an LSP server.** Model diagnostics need spans that `toDatabaseSchema` does not produce. An LSP server is outside DIA-09, and the contract can serve one later.

## Consequences

- Core gains six types and two pure helpers, and stays dialect-neutral. A new dialect gets editor support by exporting `languageService`, with no change to the extension (invariant 9 applied to the editor).
- The extension loads project code for configured dialects, within the workspace trust it already requires. Projects without configuration behave exactly as before.
- `@uncutsql/sqlite/language-service` has a breaking API change, documented in its README. The extension's SQLite behavior is unchanged.
- PostgreSQL gains three source-node kinds and a `./language-service` entry point. Its AST and output do not change.
- The extension-host test grows to five workspace folders and builds two stand-in packages, which makes `check:editor` slower. It still runs outside `pnpm check`.
