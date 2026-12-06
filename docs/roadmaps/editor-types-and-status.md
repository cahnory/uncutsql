# Editor types and project status roadmap

## Goal and scope

Show in the VS Code extension what the project's mappers make of each table and column, and which configuration and UncutSQL versions the editor is using. Today the only way to see a mapped type is to run `uncutsql codegen` and read a generator's output, and nothing in the editor says which configuration, dialect or version applies to a schema document.

This roadmap delivers [ADR 0043](../adr/0043-mapper-types-in-the-editor.md) and [ADR 0044](../adr/0044-editor-project-status.md):

- **Mapper types in the editor (ADR 0043):** the codegen pipeline moves from the CLI to core and starts from a semantic schema; language services return their parse result and each declaration's semantic identity; mappers describe their own output; the extension hovers one section per mapper profile and reports mapper diagnostics as problems.
- **Project status (ADR 0044):** language status items for the configuration, the dialect, the mappers and the UncutSQL version in use; a setting and a command to run the workspace's own UncutSQL installation instead of the bundled one.

It covers SQLite (with D1 through the shared SQLite paths) and PostgreSQL, and the `@uncutsql/typescript` mapper. libSQL has no language service and stays out of editor mapping ([ADR 0043, Decision 3a](../adr/0043-mapper-types-in-the-editor.md#decision-3a--the-analysis-carries-the-dialects-parse-result)).

## Architectural invariants

1. **The editor and the CLI cannot disagree on a type.** Both run the same core pipeline on the same semantic schema; the editor only replaces file reading with the language service's parse results.
2. **Each document is parsed once in the editor.** Schema conversion starts from `SchemaAnalysis.ast`; `dialect.parse` is only a fallback for a language service that does not set it.
3. **Core and the extension stay contract-neutral.** Neither reads a mapper's output or a dialect's AST. Mappers render their own descriptions; ASTs only travel from a language service to the dialect of the same module.
4. **Everything new is optional in the plugin contracts.** A dialect without `ast` or `subject`, and a mapper without `describe`, keep working; they only contribute less to the editor.
5. **One configuration per schema.** The nearest configuration owns the schema; several configurations sharing one schema are not supported.
6. **Existing editor features never degrade.** A dialect or mapper that fails to load, or a schema with errors, disables only mapper hovers and the affected status item; navigation, completion, rename and diagnostics keep working.
7. **No backward compatibility.** The CLI's codegen internals and the extension's bundled-only behavior are replaced outright; a workspace installation outside the supported range is refused, not adapted.
8. Every editor feature is covered in the extension-host test (`pnpm --filter uncutsql-vscode check:editor`) on the SQLite demo and the PostgreSQL fixture.

## Milestones

| ID     | Owner                      | Depends on             | Deliverable                      | Relative effort | Status  |
| ------ | -------------------------- | ---------------------- | -------------------------------- | --------------- | ------- |
| ETS-01 | Docs                       | —                      | ADRs 0043 and 0044 accepted      | Low             | ✅ Done |
| ETS-02 | Core / CLI                 | ETS-01                 | Mapping pipeline in core         | Medium          | ⬜ Todo |
| ETS-03 | Core / SQLite / PostgreSQL | ETS-01                 | Parse result in the analysis     | Low–medium      | ✅ Done |
| ETS-04 | Core / SQLite / PostgreSQL | ETS-01                 | Declaration subjects             | Medium          | ⬜ Todo |
| ETS-05 | Core / TypeScript          | ETS-01                 | Mapper descriptions              | Medium          | ✅ Done |
| ETS-06 | VS Code                    | ETS-02, ETS-03         | Mapping in the editor            | Medium          | ✅ Done |
| ETS-07 | VS Code                    | ETS-04, ETS-05, ETS-06 | Mapper hovers and problems       | Medium          | ✅ Done |
| ETS-08 | VS Code / CLI              | ETS-01                 | Project and dialect status items | Low–medium      | ✅ Done |
| ETS-09 | VS Code                    | ETS-06, ETS-08         | Mappers status item              | Low             | ✅ Done |
| ETS-10 | VS Code / CLI              | ETS-08                 | Workspace UncutSQL version       | Medium          | ✅ Done |
| ETS-11 | All                        | ETS-07, ETS-09, ETS-10 | Documentation and release        | Low             | ✅ Done |

```mermaid
flowchart TD
    E1[ETS-01 ADRs] --> E2[ETS-02 Core pipeline]
    E1 --> E3[ETS-03 Parse result]
    E1 --> E4[ETS-04 Subjects]
    E1 --> E5[ETS-05 Descriptions]
    E1 --> E8[ETS-08 Project and dialect items]
    E2 --> E6[ETS-06 Editor mapping]
    E3 --> E6
    E4 --> E7[ETS-07 Hovers and problems]
    E5 --> E7
    E6 --> E7
    E6 --> E9[ETS-09 Mappers item]
    E8 --> E9
    E8 --> E10[ETS-10 Workspace version]
    E7 --> E11[ETS-11 Docs and release]
    E9 --> E11
    E10 --> E11
```

### ETS-01 — ADRs 0043 and 0044 accepted

- [x] Review both ADRs against the code they cite; fix stale paths and line numbers.
- [x] Confirm on VS Code 1.110 that a language status item's `selector` can be updated after creation, and that pinning shows its text in the status bar (ADR 0044 Decisions 1 and 2). Record the result in ADR 0044.
- [x] Confirm that D1's dialect parses with the same codec as the SQLite language service it re-exports (`libs/d1/src/index.ts`), or record in ADR 0043 how D1 gets a matching `ast`.
- [x] Mark both ADRs Accepted.

Outcome: libSQL (no language service) is outside editor mapping and the `ast` conformance test ([ADR 0043, Decision 3a](../adr/0043-mapper-types-in-the-editor.md#decision-3a--the-analysis-carries-the-dialects-parse-result)); a fourth Version item runs _Select Version_ ([ADR 0044, Decision 3](../adr/0044-editor-project-status.md#decision-3--four-items)); checks recorded in [ADR 0044](../adr/0044-editor-project-status.md#decision-2--items-appear-for-schema-documents-only).

**Acceptance:** both ADRs are marked Accepted, cite current code, and record the two checks above.

**Depends on:** —

### ETS-02 — Mapping pipeline in core

- [x] `mapProfiles` and `generate` in `@uncutsql/core`, next to `libs/core/src/codegen-validation.ts`: per-profile mapping from a `SemanticDatabaseSchema` and loaded plugins, contract compatibility checked before generation, one profile's failure returned with its name.
- [x] `libs/cli/src/codegen.ts` keeps only file reading, the dialect steps, plugin loading and publication, and calls the core functions.
- [x] `@uncutsql/cli` re-exports both functions, so the extension can reach them through the CLI's API (ETS-10).

**Status:** ✅ Done. The CLI preserves plugin invocation and diagnostic order with the [shared pipeline](../../libs/core/DEVELOPMENT.md#mapping-pipeline).

**Acceptance:** core tests cover mapping several profiles, a failing profile not hiding the others, and an incompatible contract refused before any generator runs. Existing codegen tests and `apps/demo` codegen checks pass unchanged.

**Depends on:** ETS-01

**Design:** [ADR 0043, Decision 3](../adr/0043-mapper-types-in-the-editor.md#decision-3--the-mapping-pipeline-moves-to-core-and-starts-from-a-semantic-schema).

### ETS-03 — Parse result in the analysis

- [x] `SchemaAnalysis<Ast>` and `LanguageService<Ast>` with an optional `ast` in `libs/core/src/language-service.ts`.
- [x] The SQLite and PostgreSQL language services return the statements they already decode.
- [x] A conformance test: for every corpus document, `analyze(source).ast` deep-equals the success of the same module's `dialect.parse(source)`, for SQLite, D1 and PostgreSQL.

Conformance also covers no AST on parse failure and an AST kept alongside diagnostics; see the [language service contract](../../libs/core/DEVELOPMENT.md#language-service-contract).

**Acceptance:** the conformance test passes for every listed dialect; the extension-host test is unchanged.

**Depends on:** ETS-01

**Design:** [ADR 0043, Decision 3a](../adr/0043-mapper-types-in-the-editor.md#decision-3a--the-analysis-carries-the-dialects-parse-result).

### ETS-04 — Declaration subjects

- [x] `SchemaDeclaration.subject` in core.
- [x] The SQLite and PostgreSQL language services set it on every table and column declaration, with the identity `toDatabaseSchema` produces (normalized names, default namespace).
- [x] A test per dialect: for every corpus document, each declaration's `subject` names a table or column of the converted schema, and every converted table and column has a declaration.

Decision (ETS-04-1-a): only declarations reaching the final schema carry a `subject` (end-of-document identity); dropped, renamed-away and unconverted objects have none.

✅ Done: see the [SQLite](../../libs/sqlite/DEVELOPMENT.md#language-service-inside-a-script-adr-0036-decision-6) and [PostgreSQL](../../libs/postgresql/DEVELOPMENT.md#language-service-inside-a-script-adr-0036-decision-6) language service notes.

**Acceptance:** the identity test passes for SQLite and PostgreSQL, including quoted and case-folded names and non-default PostgreSQL schemas.

**Depends on:** ETS-01

**Design:** [ADR 0043, Decision 2](../adr/0043-mapper-types-in-the-editor.md#decision-2--declarations-carry-their-semantic-identity).

### ETS-05 — Mapper descriptions

- [x] `MapperSubjectDescription` and the optional `MapperPlugin.describe` in core; the dynamic plugin decoder accepts and checks it.
- [x] `@uncutsql/typescript` implements it, reusing the type rendering its generators share: column `select`, `insert` and `update`; table row type; definitions for brands and named types; notes naming the precedence level that decided the type.

Status: ✅ Done. Contract version 2 carries column notes, and demo generation still matches the checked-in output. See [Type rendering](../../libs/typescript/DEVELOPMENT.md#type-rendering).

**Acceptance:** TypeScript mapper tests cover a plain column, a branded key, a nullable FK, a computed column, a runtime-profile type, a `byKind` type and a qualified override, each with its expected texts and notes; an unsupported relation is described by its reason.

**Depends on:** ETS-01

**Design:** [ADR 0043, Decision 1](../adr/0043-mapper-types-in-the-editor.md#decision-1--mappers-describe-their-own-output).

**Decision:** the renderer moves from generator-kysely to @uncutsql/typescript, and notes travel in TypeScriptColumn.notes ([ADR 0043, Decision 1](../adr/0043-mapper-types-in-the-editor.md#decision-1--mappers-describe-their-own-output)).

### ETS-06 — Mapping in the editor

- [x] The extension loads the configuration's dialect and every configured mapper, with the experimental opt-in of ADR 0040; a failed load is reported once and disables mapping for that configuration.
      Loaders and shared schema steps: [CLI editor API](../../libs/cli/DEVELOPMENT.md#editor-api).
- [x] Per configuration: the cached analyses' `ast` combined in discovery order, then `toDatabaseSchema`, `resolveSemanticSchema` and `mapProfiles`.
- [x] Debounced after edits; cached until a schema document, the configuration or a plugin changes; the last successful mapping kept, and marked stale, while any schema document has errors.

**Acceptance:** extension-host tests show that editing an unsaved buffer updates the mapping after the debounce; a parse error keeps the previous mapping marked stale; a broken mapper leaves navigation and completion working.

**Depends on:** ETS-02, ETS-03

**Status:** ✅ Done. `apps/vscode/src/mapping.ts` maps all profiles per configuration ([Mapping](../../apps/vscode/DEVELOPMENT.md#mapping)); the host check was not run in the task sandbox.

**Design:** [ADR 0043, Decisions 3, 3a and 6](../adr/0043-mapper-types-in-the-editor.md).

### ETS-07 — Mapper hovers and problems

- [x] Column hovers append one section per describing profile, in configuration order; identical descriptions merged under their profile names.
- [x] Table hovers show each profile's row type, or the reason the relation is not mapped.
- [x] References resolve to their declarations' subjects, so a column in a `REFERENCES` clause shows the referenced column's types.
- [x] The `uncutsql.hover.mappers` setting, the extension's first contributed setting, filters and orders profiles.

  Status: done in `src/hover.ts` and `mapping.describe`.

- [x] Mapper diagnostics placed on the matching declaration, or the configuration file, prefixed with the profile name.

  Status: done in `publishProblems` (`src/extension.ts`), using a separate `uncutsql-mapper` collection.

**Acceptance:** extension-host tests on the SQLite demo (two TypeScript profiles, `application` and `plain`) and the PostgreSQL fixture cover column, table and reference hovers, merging, the setting, a stale mapping, and an override diagnostic shown as a problem.

**Depends on:** ETS-04, ETS-05, ETS-06

**Design:** [ADR 0043, Decisions 4 and 5](../adr/0043-mapper-types-in-the-editor.md#decision-4--one-hover-section-per-mapper-profile).

### ETS-08 — Project and dialect status items

- [x] Language status items for schema documents only: `**/*.uncut.sql` and each configuration's single-file `schema`, updated when configurations change.
- [x] Project item: `UncutSQL` with the configuration path or `No configuration: SQLite defaults`. It opens the configuration.
- [x] Dialect item: name, version, `experimental` marker or load error with error severity; opens the plugin's `package.json`.
- [x] Package version resolution shared with the CLI's loader; a local file plugin shows its relative path.

  Done: `apps/vscode/src/status.ts` and the CLI's `pluginPackage`; tested by `statusItems` in `tests/host.cjs`.

**Acceptance:** extension-host tests show the items on a schema document and not on a down file or an unrelated SQL file; versions match the installed packages; a failing dialect shows an error-severity item; the Project item's command opens the configuration.

**Depends on:** ETS-01

**Design:** [ADR 0044, Decisions 1 to 3](../adr/0044-editor-project-status.md).

### ETS-09 — Mappers status item

- [x] Mappers item: profile count, one line per profile with plugin and version; opens the configuration at its `mappers` key.

  In `apps/vscode/src/status.ts`; test `mappersItem` (`tests/host.cjs`).

**Acceptance:** extension-host test on the SQLite demo lists both profiles with their versions.

**Depends on:** ETS-06, ETS-08

**Design:** [ADR 0044, Decision 3](../adr/0044-editor-project-status.md#decision-3--four-items).

### ETS-10 — Workspace UncutSQL version

- [x] The extension calls UncutSQL only through `@uncutsql/cli`'s public API; runtime imports from `@uncutsql/core` in `apps/vscode/src` go through CLI re-exports.
      Done: per-project `installation` in `src/uncutsql.ts`, import rule enforced by `check:lint`; see [apps/vscode/DEVELOPMENT.md](../../apps/vscode/DEVELOPMENT.md#uncutsql-installation).
- [x] The extension declares its supported `@uncutsql/cli` version range.
      Done: `supportedRange` in `src/uncutsql.ts`.
- [x] Read the `uncutsql.sdk` workspace setting once accepted. Run _UncutSQL: Select Version_ from the Version item and prompt once when the workspace installs another version.
- [x] Installations cached by resolved path; an out-of-range version refused with both versions named, falling back to the bundled copy.
- [x] The Version item shows `bundled` or `workspace` with the version, and the mismatch warning when the bundled copy is in use.

**Acceptance:** extension-host tests cover the Version item's command, text and mismatch warning when switching between the bundled and workspace installations, and refusal of an out-of-range installation.

**Depends on:** ETS-08

**Design:** [ADR 0044, Decision 4](../adr/0044-editor-project-status.md#decision-4--use-the-workspaces-uncutsql-as-typescript-uses-the-workspaces-tsdk).

### ETS-11 — Documentation and release

- [x] Extension README: mapper hovers, the `uncutsql.hover.mappers` and `uncutsql.sdk` settings, the status items, the version command.
      Done: already covered in `apps/vscode/README.md`; no change.
- [x] Core and CLI development notes: the moved pipeline, `ast`, `subject`, `describe`.
      Done: core and CLI notes, with the CLI's breaking change; dialect and mapper notes already covered.
- [x] Changesets for the changed packages and the extension changelog.
      Done: `.changeset/editor-*.md` for core, CLI, sqlite, postgresql, d1, typescript, generator-kysely and the extension.

**Acceptance:** documentation covers every user-visible feature; `pnpm verify` passes; changesets name each user-visible change.

**Depends on:** ETS-07, ETS-09, ETS-10

## Planning rules

- ETS-01 comes first and alone: no implementation before both ADRs are accepted.
- ETS-02 to ETS-05 and ETS-08 are independent once ETS-01 is done.
- ETS-10 changes how the extension imports UncutSQL; land it after ETS-07 if both are in flight, to avoid rebasing the hover work onto new imports.
- Every task leaves `pnpm verify` green.

## Out of scope

- Several configurations sharing one schema (ADR 0043, Decision 7).
- Generator-level hovers and a `describe` for generators.
- Mappers for languages other than TypeScript.
- Language services, `ast` and `subject` for the experimental dialects (MySQL, MariaDB, DuckDB).
- Moving configuration resolution and plugin loading out of the CLI into their own library.
- An `uncutsql` language id or grammar.

## References

- [ADR 0043](../adr/0043-mapper-types-in-the-editor.md), [ADR 0044](../adr/0044-editor-project-status.md), [ADR 0040](../adr/0040-experimental-plugin-opt-in.md) (experimental opt-in), [ADR 0001](../adr/0001-schema-code-generation.md) (code generation).
- [Editor roadmap](editor.md), [editor autocomplete roadmap](editor-autocomplete.md), [codegen roadmap](codegen.md).
- `apps/vscode/src/extension.ts`, `apps/vscode/src/index.ts`, `libs/core/src/codegen.ts`, `libs/core/src/codegen-validation.ts`, `libs/core/src/language-service.ts`, `libs/cli/src/codegen.ts`, `libs/cli/src/plugins.ts`, `libs/sqlite/src/language-service.ts`, `libs/postgresql/src/language-service.ts`, `libs/typescript/src/schema.ts`.
