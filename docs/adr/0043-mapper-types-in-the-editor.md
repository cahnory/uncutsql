# ADR 0043 — Mapper types in the editor

**Accepted (2026-12-06).** This ADR decides how the VS Code extension shows the application type a configured mapper gives a table or column, and how it presents several mappers, possibly for different languages, over one schema. Paths are relative to the repository root.

## Context

A mapper decides what a column becomes in application code. Built-in defaults, the runtime profile, profile-wide options such as `types.byKind`, and qualified-column overrides combine in increasing precedence to determine the select, insert and update types. Today the only way to see the result is to run `uncutsql codegen` and read the generated file, which shows a generator's rendering rather than the mapper's decision. [Codegen guide](../codegen.md).

- **Codegen is offline.** `generateCode` delegates to `generateConfiguredCode` (`libs/cli/src/codegen.ts:83-95`). The workflow reads the schema, converts it with `toDesiredSchema` (`libs/cli/src/schema-input.ts:36`), resolves it with the dialect's optional `resolveSemanticSchema` (`libs/core/src/dialect.ts:120`), then runs `mapper.map` once per selected profile and passes the result to each generator. No database, driver, migration directory or lock is involved.
- **Mappers are loaded only through generators.** `generateConfiguredCode` loads a mapper when a selected generator names it, so a profile no generator uses is never mapped.
- **The mapped schema is contract-specific.** `MapperPlugin.map` returns a `MappingResult<Output>`. The mapper's descriptor identifies the output contract by its `ApplicationContract` (`id`, `version`) (`libs/core/src/codegen.ts`). For `@uncutsql/typescript`, `TypeScriptApplicationSchema` lists relations whose mapped columns carry a `ColumnIdentity` and `select`, `insert` and `update` type information (`libs/typescript/src/schema.ts:76-115`).
- **Mapper diagnostics name subjects, not spans.** `CodegenDiagnostic` (`libs/core/src/codegen.ts:28`) is a `SemanticDiagnostic` (`libs/core/src/semantic.ts:169-180`): it names relations or columns by identity, and has no source position.
- **The extension loads only the language service.** `projectFor` (`apps/vscode/src/extension.ts:80`) finds the nearest configuration while walking up from the document, then `loadLanguageService` (`libs/cli/src/plugins.ts:123`) imports the dialect module's `languageService` export without validating the dialect record. The hover provider (`apps/vscode/src/extension.ts:529`) shows a reference's definition lines, or a declaration's foreign key reference count.
- **Language service keys are opaque.** `SchemaDeclaration.key` (`libs/core/src/language-service.ts:33`) is a dialect-normalized string. Nothing relates it to the `TableIdentity` and `ColumnIdentity` that the semantic schema and mappers use.
- **The extension requires a trusted workspace** (`apps/vscode/package.json`, `capabilities.untrustedWorkspaces.supported: false`): it already runs the workspace's dialect module.

## Decision 1 — Mappers describe their own output

`MapperPlugin` gains an optional capability:

```ts
interface MapperSubjectDescription {
  /** Code block language, such as `typescript` or `python`. */
  readonly language: string;
  /** Labelled type texts in display order, such as select, insert and update. */
  readonly types: readonly { readonly label: string; readonly text: string }[];
  /** Named types the texts use, such as a brand declaration. */
  readonly definitions?: readonly string[];
  /** Why the subject has these types, such as `override accounts.email` or `runtime profile bigint`. */
  readonly notes?: readonly string[];
}

readonly describe?: (
  schema: Output,
  subject: { readonly table: TableIdentity } | { readonly column: ColumnIdentity },
) => MapperSubjectDescription | undefined;
```

- **The extension stays contract-neutral.** It never decodes a mapped schema. A mapper for another language implements `describe` and needs no extension release.
- **Labels belong to the mapper.** A language without separate write types returns one entry; the TypeScript mapper returns `select`, `insert` and `update`, and renders absence (omittable, write-prohibited) in its own terms.
- **Table subjects** describe the row type: the mapper renders it as one type text in its language, such as a TypeScript object type listing each property's select type. An unresolved or unsupported relation is described by its reason instead. Insert and update types stay on column hovers, so a table hover shows one type per profile.
- **Notes are optional but recommended.** The four precedence levels are the hard part to debug, and only the mapper knows which one decided a column.

**How `@uncutsql/typescript` describes a subject.**

- _Shared renderer._ The TypeScript type rendering is `renderValueTypes` in `libs/generator-kysely/src/value-types.ts`, used only by `@uncutsql/generator-kysely`; `@uncutsql/generator-effect` renders Effect Schema expressions (`libs/generator-effect/src/effect-module.ts`), not TypeScript type texts. `renderValueTypes`, and the helpers generator-kysely needs with it, move to `@uncutsql/typescript` (`libs/typescript/src/value-types.ts`, exported by the package); generator-kysely imports them from there and no longer exports `renderValueTypes`, and `scripts/check-codegen-boundaries.ts` lists them among the contract exports generators may import. `describe` prints the nodes it returns with the TypeScript printer, so a hover and a generated Kysely file write the same type the same way. Generated files do not change.
- _Notes travel in the mapped schema._ `describe(schema, subject)` receives only the mapped schema, which records each column's types but not the precedence level that decided them. Only `map` knows it while it resolves the profile: `ResolvedTypeScriptProfile.valueType` (`libs/typescript/src/profile.ts`) returns the column override, else the `types.byKind` entry, else the `types.integer` or `types.binary` representation, else the runtime profile's, else the built-in default, without saying which. `TypeScriptColumn` therefore gains an optional `notes: readonly string[]` (non-empty strings; absent when there is none), written by the mapper, checked by `decodeTypeScriptApplicationSchema` and ignored by generators. The field is additive, like `comment`, so the contract stays at version 2.
- _Note texts._ For each permitted operation (select, insert, update), the mapper lists the distinct levels other than the built-in default that supplied the operation's non-null representation, in precedence order, joined by `, `: `override <column>` for a `columns` entry, with `<column>` named as the mapper's diagnostic messages name it; `types.byKind.<kind>`; `types.integer` or `types.binary`; `runtime profile <runtime>` when the representation comes from the runtime profile. Several levels appear when several semantic kinds contribute, as in conservative mode. When every permitted operation has the same list, the column gets one note with that list; otherwise one note `<operation>: <list>` per operation with a non-empty list. A column decided only by built-in defaults has no notes. Brands get no note: they are visible in the type texts and definitions.
- _Column descriptions._ Language `typescript`; types labelled `select`, `insert` and `update`, in that order. An omittable insert renders as `<type> | undefined`, a prohibited write as `never`. `definitions` lists the named type declarations the texts use, as `renderValueTypes` returns them for the described values, printed for reading rather than as a module: without `export`, without the import of `Brand` (an import of a configured external type stays, since it says where the type comes from), and with each brand identity in a readable form (`public.accounts.id` for a column brand, the key of an explicit one, after `<namespace>:` when there is one) instead of the encoded identity generated code compares. Generated files keep the encoded identity. `notes` is the column's `notes`.
- _Table descriptions._ A mapped table has one type labelled `row`: a single-line object type listing each column's `propertyName` and select type, with the definitions of all of them. An unresolved or unsupported relation has no types; its notes are the messages of the schema diagnostics that name the relation, or `<status> <kind>` when there is none. An unknown subject returns `undefined`.
- A mapper without `describe` is mapped for its diagnostics (Decision 5) but contributes no hover section.

## Decision 2 — Declarations carry their semantic identity

`SchemaDeclaration` gains an optional `subject`, set by the language service for table and column declarations:

```ts
readonly subject?: { readonly table: TableIdentity } | { readonly column: ColumnIdentity };
```

- The language service already normalizes names for its keys, so it is the place that can produce the same identity `toDatabaseSchema` produces. Dialect tests assert that both agree for every corpus document (see below).
- **Only declarations that reach the final schema carry a subject.** A document can declare objects that `toDatabaseSchema` never produces: a table that a later `DROP TABLE` removes, the old name of a table that `ALTER TABLE … RENAME TO` renames, the intermediate table of a rebuild, and relations that the dialect's conversion rejects or does not represent as tables, such as SQLite's `CREATE TABLE … AS`. Their declarations stay for navigation, rename and completion, but carry no `subject`: they have no identity in the converted schema, so no mapper describes them. A table and its columns carry the identity they have at the end of the document: a column declared in `CREATE TABLE a` of a table later renamed to `c` has the identity of column of `c`, and the declaration of `c` is the name in `RENAME TO`. A column that a document adds to a table another document declares carries that table's normalized identity as written, which is the identity the combined schema gives it. The language service already knows which declarations live to the end of the document (in SQLite, `libs/sqlite/src/script-lifetimes.ts`, where an ended lifetime loses its `kind`); `subject` follows the same rule. Historical identities are not represented: no mapper output contains them, and Decision 5 must place a mapper diagnostic on a declaration that defines the object, never on a dropped or renamed-away namesake. The dialect test asserts, for every corpus document that parses and converts with `toDatabaseSchema(…, "after")`: each `subject` names a table or column of the converted schema; every converted table and column has at least one declaration whose `subject` deep-equals its identity; declarations of dropped, renamed-away or unconverted objects have no `subject`. For a document the conversion rejects, only the last point is checked.
- A reference resolves to its declarations through the existing `definitions`, then to their `subject`. Hovering a column name in a `REFERENCES` clause shows the referenced column's types.
- Mapping identity back to a span (Decision 5) uses the same field.
- A dialect whose language service sets no `subject` gets no mapper hovers; nothing else changes.

## Decision 3 — The mapping pipeline moves to core and starts from a semantic schema

The steps that only concern mappers and generators move from `libs/cli/src/codegen.ts` to `@uncutsql/core`, next to the plugin contracts and the validation that already live there (`libs/core/src/codegen.ts`, `libs/core/src/codegen-validation.ts`):

```ts
mapProfiles(
  schema: SemanticDatabaseSchema,
  profiles: readonly { name: string; mapper: DynamicMapperPlugin; options: unknown }[],
): Effect<readonly { name: string; mapper: DynamicMapperPlugin; result: MappingResult<unknown> | MappingFailure }[]>

generate(
  mapped: /* one mapProfiles entry */,
  generators: readonly { name: string; generator: DynamicGeneratorPlugin; options: unknown }[],
): Effect<...>
```

- **The input is a semantic schema.** Parsing, combining parts, conversion and semantic resolution are dialect operations and are not mapper-specific. Each caller runs them with its own dialect and passes the result in. The pipeline never parses, reads files or loads modules.
- **Plugins are passed in already loaded.** Resolving the configuration and importing plugins by specifier stays with the caller. Today that is `@uncutsql/cli` (`resolveConfig` in `libs/cli/src/config.ts:233` and the loaders in `libs/cli/src/plugins.ts`), which the extension already uses. Whether these move to their own library is a separate decision.
- **Every profile is mapped once,** with contract compatibility checked before any generator runs, as `generateCode` does today. A profile's failure is returned with its name, not thrown, so one broken profile does not hide the others.
- **The CLI and the extension compose the same pieces.** `generateCode` becomes: read files, run the dialect steps, `mapProfiles` for the profiles its generators use, `generate`, publish. The extension: take each document's parse result from its analysis (Decision 3a), run the remaining dialect steps, `mapProfiles` for every configured profile. The editor and the CLI cannot disagree on a type.
- **Every configured mapper is mapped in the editor, not only the ones generators use.** A profile is a declared application view whether or not a generator renders it.
- **The extension loads the full dialect.** It needs `toDatabaseSchema` and `resolveSemanticSchema`, which `loadLanguageService` does not provide. Loading goes through the same validation as the CLI, so the experimental opt-in of [ADR 0040](./0040-experimental-plugin-opt-in.md) applies. A failed load is reported once, as the extension already does for language services, and mapper hovers are disabled for that configuration; navigation and completion keep working.
- **Each document is parsed once.** See Decision 3a.

## Decision 3a — The analysis carries the dialect's parse result

`SchemaAnalysis` gains an optional, dialect-typed AST:

```ts
interface SchemaAnalysis<Ast = unknown> {
  // ...existing fields
  /** The document's parse result, equal to what `Dialect.parse` succeeds with. Absent when parsing failed. */
  readonly ast?: Ast;
}

interface LanguageService<Ast = unknown> {
  readonly analyze: (source: string) => SchemaAnalysis<Ast>;
  // ...
}
```

- **It costs nothing to produce.** Both language services already parse with the dialect's own codec and drop the result. SQLite's `analyze` runs `schema.decodeWithSourceMap` (`libs/sqlite/src/language-service.ts:170`) and its dialect parses with `schema.decode` (`libs/sqlite/src/dialect.ts:32`). PostgreSQL's runs `document(grammar.schema, trivia).decodeWithSourceMap` (`libs/postgresql/src/language-service.ts:49`, `:282`) and its dialect `document(schema, trivia).decode` (`libs/postgresql/src/dialect.ts:20`, `:45`), the same codec. Each returns the statements it already holds.
- **The extension feeds it to the dialect.** It takes each schema document's cached `ast`, combines them with `combineSchemas` in discovery order, then runs `toDatabaseSchema` and `resolveSemanticSchema`. No document is parsed outside `analyze`, and the cached analyses are the ones the extension already keeps per document version.
- **The AST stays opaque to core and the extension.** Only the dialect exported by the same module reads it. The loader returns the module's `dialect` and `languageService` as a pair, and the extension never passes one module's AST to another module's dialect.
- **A conformance test enforces the equality**: for every document of the dialect's corpus, `analyze(source).ast` deep-equals the success of `parse(source)`. Without it, the editor could type a schema the CLI reads differently.
- **Absent means no mapping.** A parse failure already suspends project checks; the last successful mapping is kept (Decision 6). A language service that never sets `ast` makes the extension fall back to `dialect.parse` for that module.
- **libSQL is outside editor mapping until it has a language service.** `@uncutsql/libsql` exports no language service (`libs/libsql/src/index.ts`; `libs/libsql/DEVELOPMENT.md`, dialect record: "no `languageService`"), and its dialect parses with its own `libsqlGrammar()` codec, which accepts `RANDOM ROWID` (`libs/libsql/src/dialect.ts`). The extension already gives libSQL schema documents no editor features: `serviceFor` in `apps/vscode/src/extension.ts` warns that the module provides no UncutSQL language service and `projectFor` returns no project. There is therefore no `analyze` whose `ast` could be compared with libSQL's `parse`. The conformance test covers each module that exports both a dialect and a language service: SQLite, D1 (which re-exports SQLite's language service and inherits SQLite's `parse`) and PostgreSQL. A libSQL language service built on its own codec is a separate feature outside this ADR; once one exists, it sets `ast` and joins the conformance test under the same rule. libSQL's mapping through `uncutsql codegen` uses the core pipeline of Decision 3 like every dialect and is unchanged.

**Verification.** D1's `dialect` spreads SQLite's `dialect` without overriding `parse` (`libs/d1/src/dialect.ts`), and D1 re-exports SQLite's `languageService` (`libs/d1/src/index.ts:6`). SQLite's `dialect.parse` calls `schema.decode` (`libs/sqlite/src/dialect.ts:32`) and `analyze` calls the same codec's `schema.decodeWithSourceMap` (`libs/sqlite/src/language-service.ts:170`). Returning its decoded value as `ast` gives D1 the same AST as `dialect.parse`.

## Decision 4 — One hover section per mapper profile

A column hover keeps its current content and appends one section per mapper profile that describes the subject, in configuration order:

```
accounts.id
── application (typescript)
   select AccountId   insert AccountId | undefined   update AccountId
── plain (typescript)
   select number
── billing (python)
   select int
```

- **Sections are named by profile**, the key under `mappers`, followed by the description's language.
- **Layout.** A section's code block lists the labelled types (`select: AccountId`), then a blank line, then the definitions they use (`type AccountId = Brand<number, "public.accounts.id">;`).
- **Identical descriptions are merged** into one section listing the profile names, so `application, plain` show `email: string` once.
  A table hover shows the row type the same way:

```
accounts
── application (typescript)
   { id: AccountId; email: string; created_at: string }
── billing (python)
   class Accounts: id: int; email: str; created_at: str
```

- **A VS Code setting**, `uncutsql.hover.mappers`, lists the profile names to show and their order. Absent shows all. It is the extension's first contributed setting (`contributes.configuration` in `apps/vscode/package.json`), set in user or workspace settings (`.vscode/settings.json`), not in the UncutSQL configuration: which profiles a developer wants to see is an editor preference, not a project fact.
- **Hovers are per mapper, not per generator.** The mapper decides the types; generators render them (`Generated<>`, Effect schema classes). A generator-level view stays open as a later addition, contributed by an equivalent optional `describe` on generators.

## Decision 5 — Mapper diagnostics become editor problems

Each mapper diagnostic is placed on the declaration whose `subject` matches its first subject, or on the configuration file when none does. Its message is prefixed with the profile name (`[application] …`). Codegen warnings, such as an override contradicting nullability, then appear while the schema is being edited instead of at the next `codegen` run.

## Decision 6 — Caching and stale results

- The mapping is computed per configuration, debounced after edits, and cached until a schema document, the configuration file or a loaded plugin changes.
- While any schema document has errors, which already suspend project checks, the last successful mapping is kept and its hover sections are marked as stale.
- An edited local mapper module still needs an extension host restart: Node's module cache is never evicted, as already noted for dialects (`apps/vscode/src/extension.ts:41-43`).

## Decision 7 — Polyglot projects use one configuration with several mappers

Several applications in different languages sharing one schema declare one mapper profile per application in the schema's configuration. Each profile uses its language's mapper plugin and contract, and that contract's generators write into each application's tree.

Several configurations pointing at one shared schema are not supported. A schema has one owner: its configuration, which selects one dialect and declares every application view of it. With several configurations, two applications could read the same SQL under different dialects or managed-schema lists, and the editor would have to pick one or merge them. `projectFor` keeps using the nearest configuration.

## Alternatives considered

- **The extension renders `@uncutsql/typescript` schemas itself.** Simplest for TypeScript, but every new contract would require an extension release, and the extension would depend on a contract's decoder.
- **Hover from generated files.** Requires a prior `codegen` run, is stale while editing, and shows a generator's rendering instead of the mapper's decision.
- **Run `codegen --check` in the background.** Writes nothing, but covers only profiles that generators use and returns files, not per-subject types.

## Consequences

- `@uncutsql/core` gains `MapperSubjectDescription`, `MapperPlugin.describe` and `SchemaDeclaration.subject`, all optional: existing third-party mappers and dialects keep working.
- `SchemaAnalysis` and `LanguageService` gain an `Ast` type parameter and an optional `ast`. The SQLite and PostgreSQL language services set it.
- `@uncutsql/core` gains `mapProfiles` and `generate`. `libs/cli/src/codegen.ts` keeps only file reading, the dialect steps, plugin loading and publication.
- The extension imports full dialect and mapper modules, not only the language service. This needs no new trust: the workspace is already trusted, and the dialect module was already imported.
- Mapping cost grows with schema size. It runs only after the debounce, not on every keystroke.
