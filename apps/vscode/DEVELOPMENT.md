# UncutSQL for VS Code — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Open an UncutSQL schema in a trusted local workspace to see parser errors in Problems and declarations in Outline. Press F12 on the table or a column in a `REFERENCES` clause to jump to its declaration. Navigation reads closed files from disk and uses the current text of open files.

## Try the multipart demo

Run these commands from the repository root with VS Code 1.110 or later installed.

```sh
pnpm install
pnpm --filter uncutsql-vscode build
code --new-window --extensionDevelopmentPath="$PWD/apps/vscode" apps/demo/examples/multipart
```

Open `schema/blog/posts.uncut.sql`. In `REFERENCES users(id)`, F12 on `users` opens the table declaration in `schema/users.uncut.sql`. F12 on `id` selects the column.

The extension searches from the SQL file up to its workspace folder for the nearest CLI configuration. A configured schema file is checked individually. A configured directory includes its recursive `*.uncut.sql` files. Without a schema path, a `*.uncut.sql` file is checked on its own. A parser error appears at its UTF-16 offset. Outline and navigation use successfully parsed documents.

## Dialect selection

The extension takes the configured module's `languageService` from the CLI's `loadDialectModule` result. Bare packages resolve from the configuration directory, so the project's installed version is used. Relative paths, absolute paths and `file:` URLs also work. Dialect validation errors leave the service available. The pure selectors in `src/providers.ts` — `languageServiceOf`, `dialectOf`, `dialectErrorOf` — are what `serviceFor` and `downFor` in `src/extension.ts`, `src/mapping.ts` and `src/status.ts` read from that result, so regular providers keep the exact service on a refusal while mapping, down and status read the same guards.

- Without a configuration, or with a configuration that selects no `dialect`, the extension uses its bundled SQLite service.
- If the configured module has no `languageService` export, or cannot be loaded, the extension shows one warning per dialect selection and session and stays inactive for that project's files. It never falls back to SQLite.

**Managed-schema boundary.** The configuration walk (`findProjectConfig` in `src/projectConfig.ts`, used by `findConfig`) resolves structurally through `resolveStructuralConfig` and performs no dialect-dependent `managedSchemas` validation — malformed structural lists still fail early, and structural resolution loads no plugins (JavaScript and TypeScript configuration files may still be imported): any path that never reaches `loadDialectModule` — the walk itself, status recording, Select Version, and configurations that select no dialect — performs no editor managed-schema validation, including its early returns. A defined list is validated only when a path consumes the dialect through `loadDialectModule`. That result keeps the exact `languageService` on `{ dialectError, languageService }`: regular schema providers continue with that service, mapping and down analysis/completion that require the dialect stay disabled, and the status items report the error. No universal provider continuation or universal early validation is claimed, and the cached module loads carry no freshness guarantee.

Two dialects provide a language service:

- `@uncutsql/sqlite`: the bundled default.
- `@uncutsql/postgresql`: Outline lists schemas, tables with their columns, indexes and views. F12 resolves `REFERENCES` targets across the schema files: unquoted names fold to lower case, quoted names match exactly, and an unqualified table resolves in `public`.

Loaded services are cached until a configuration file changes. Node never reloads a module it has already imported, so after editing a relative dialect module such as `./dialect.mjs`, run **Developer: Restart Extension Host**.

In this repository, `@uncutsql/*` packages resolve to their TypeScript sources. The development command above still works because VS Code's Electron runtime (verified with Electron 43, Node 24.22) strips TypeScript types when it imports them.

## Project index

`src/index.ts` keeps one index per project (schema path and language service), in memory only. It caches the schema file list and one analysis per file. Open buffers are analyzed from their current text, cached by document version, and win over disk. Closed files are re-read and analyzed only when their modification time changes. Entries expose the path, URI, analysis, offset-to-position mapping and line text; `onDidChange` fires on any project file or open buffer change. A watcher on `**/*.uncut.sql` drops file lists on create and delete and the file's entry on create, change and delete. A configuration change clears the whole index with the loaded services. F12 and hover read from this index; hover on a reference lists its target declarations, hover on a declaration counts the references with its key, and an unresolved reference returns no hover. Mapper sections are appended after that content (`src/hover.ts`). The subject is the declaration under the cursor or, for a reference, the first declaration with its key that carries a `subject`. `mapping.describe` calls `mapper.describe(schema, subject)` for each successful profile (a thrown error or `undefined` skips it), filtered and ordered by `uncutsql.hover.mappers` read at hover time with `inspect` (VS Code defaults an unset array setting to `[]`, so only a value the user set counts), and merges deep-equal descriptions under comma-separated profile names. A section is a separator, a bold `<profiles> (<language>)` header with ` (stale)` when the mapping is stale, a code block of `label: text` lines then definitions, and the notes as plain lines. Find references scans the same index for the key under the cursor, using `referencesTo` in core.

## Project diagnostics

`refresh` in `src/extension.ts` publishes parser errors and project findings for a document in one `DiagnosticCollection` (source `UncutSQL`). Findings come from the index entries of the document's project and compare keys exactly, never parsing them. A reference whose key matches no declaration in any entry is a warning, naming the reference's source text. A declaration whose key appears more than once in the project (also within one file) is an error, with related information pointing to the other declarations. Invariant 5 uses the simplest rule: if any other project file has parser errors, the whole project is suspended and each open file gets one information diagnostic at its start naming the first failing file (a failing file shows only its own parser errors and, if another file also fails, the notice). Files outside the project (for example outside `config.schema`) get parser errors only. Every `index.onDidChange` (buffer edit, watcher event, configuration reload) refreshes all open SQL documents; stale refreshes are dropped per document.

## Down files

[ADR 0046](../../docs/adr/0046-data-statements-in-migrations.md) Decision 6. `downFor` in `src/extension.ts` serves files named like migration downs (`NNNNNN`, `draft`, `baseline-*`) under a configuration, with the CLI's `downContext`. Only `refresh` and completion use it; `projectFor` still returns nothing for downs, so the other providers do too. The context's documents and externals go to the language service as its `SchemaContext`; no project findings or mapping apply. Completion names each candidate's file from `SchemaDeclaration.document`. The context is recomputed on every refresh, and a watcher on `**/{*.up.sql,*.down.sql,uncutsql.lock.json}` refreshes when the files on disk change. For a skip, the Project status item's detail is the `check` skip message with the reason; a down matches the status selector once shown. A `dialectError` (including a managed-schema validation refusal) disables down analysis and completion, since `downFor` requires the loaded dialect in the module result.

## Rename

`renamePlan` in `src/extension.ts` serves `prepareRename` and `provideRenameEdits` per [ADR 0018](../../docs/adr/0018-language-service-rename.md). It reads the project index (open buffers win) and refuses by throwing, in this order: no `service.name`; any file with a parse diagnostic (named); a position that is not a site (`renameSiteAt`); a key with no declaration, several declarations or no `nameKey`; an `unresolvedNames` entry whose `nameKey` equals the declaration `nameKey` (file, line and context; skipped when the new `nameKey` is unchanged); an invalid new name (`service.name` returns `undefined`); and a new `nameKey` already declared with the same `scope`. The edit replaces `renameSpans(key)` with `SchemaName.text` in every entry, closed files included. A table rename edits no column: column keys follow the table when the files are re-analyzed. Keys, name keys and scopes are compared with `===`; the extension never folds or quotes. Index columns are `occurrences`, so F12, hover and Find references do not see them.

## Completion

Per [ADR 0025](../../docs/adr/0025-language-service-completion.md) Decisions 7 and 8:

- `src/extension.ts` registers one completion provider (triggers space, `(`, `,` and `.`) while at least one open document belongs to a project whose service has `complete`. `refresh` re-evaluates this on every project change, and closing a document does too. The request checks its own document's service again.
- The per-document version cache also keeps `good`, the last analysis without diagnostics of the same service, in memory only; it is dropped when the document closes.
- A request calls `service.complete(text, offset)`, then `completionCandidates` over the completion's own declarations (source 0, the current file) followed by `index.completionSources`: `good` for each open buffer, the disk entry for each closed file that parses, in schema file order. It never analyzes a buffer; a closed file not yet cached, or changed on disk, is read and analyzed.
- The stale offsets of `good` are never read. Items use the candidate text as label, insert and filter text, replace `completion.span`, and name the declaring file. The extension never parses, folds, quotes or qualifies names.

## Mapping

`src/mapping.ts` maps every configured mapper profile on the schema as currently edited (ADR 0043, Decisions 3, 3a and 6). Nothing is shown to users yet.

- **Loading.** `moduleFor` in `src/extension.ts` loads the configuration's dialect once with `loadDialectModule`, cached by configuration directory and specifier. The project's language service and the mapping's dialect come from that one load, so an AST only reaches the dialect of the module that produced it. `loadMapper` loads every profile of `config.mappers`, in configuration order, cached the same way. A `dialectError` (including a managed-schema validation refusal) or a failed mapper load is reported once through `warnOnce` and disables mapping for that configuration; navigation, completion, rename and diagnostics are unaffected. No dialect or no mappers: no mapping and no warning. A configuration change clears the loads, as for language services; an edited local plugin module still needs an extension host restart.
- **Compute.** Entries come from the project index in discovery order. If any has diagnostics, the last successful mapping is kept and marked stale. Otherwise each analysis's `ast` goes through `combineSchemaParts`, `resolveConfiguredSchema` (with `managedSchemas`) and `mapProfiles`; `dialect.parse` is only a fallback for an analysis without `ast`. A dialect step failure keeps the last mapping, stale. A mapping records only each profile's name and whether it succeeded; a mapper's output is never read.
- **Scheduling.** `refresh` registers the project (`track`, first computation at once); every `index.onDidChange` reschedules it after 250 ms. The result is cached until a schema document or the configuration changes.
- **Problems.** After each computation `mapping` calls `publish` with the problems of a current mapping, or `undefined` when the project is not mapped (then they are cleared); a stale mapping does not call it, so the last problems stay. A problem is a profile's diagnostic (`diagnostics` of a success, `error.diagnostics` of a failure, or one error with `error.message` when a failure has none); only `message`, `severity` and the first subject are read. `publishProblems` in `src/extension.ts` places it on the first declaration, in any project file, whose `subject` deep-equals the first subject (`{ kind: "column", identity }` is `{ column: identity }`, `{ kind: "relation", identity }` is `{ table: identity }`), else at 0:0 of `config.source.path`. The message is `[<profile>] <message>`, the source `UncutSQL`. They live in their own `uncutsql-mapper` collection, rebuilt from the per-project results, so parser and project diagnostics are never touched; a configuration change clears them until the next mapping.
- **Test hook.** `activate` returns `{ mapping(uri) }`, for the extension-host tests only. It waits for pending debounces and returns `{ profiles: { name, ok }[], stale, version }` (`version` counts successful mappings) or `undefined` when there is no mapping.

## UncutSQL installation

`src/uncutsql.ts` defines `UncutSQL` (the `@uncutsql/cli` module type) and `installationFor(directory)`, which returns the installation of a
configuration directory, asynchronously (ADR 0044, Decision 4). Every runtime UncutSQL
call goes through the project's `installation`, and its Effects run with `installation.runPromise`;
the extension composes no Effect pipeline. `src/` imports `@uncutsql/core` and `effect` for types
only: core functions come from the CLI's re-exports, and `scripts/check-codegen-boundaries.ts`
(`pnpm check:lint`) fails on any other import. The bundled `@uncutsql/sqlite/language-service`
default is the one exception.

### Workspace version

`supportedRange` is the caret range of the bundled `@uncutsql/cli` version, read from its `package.json` at build time; `inSupportedRange` implements it without a dependency (same major, same minor for 0.x, not lower, no prerelease). `installationFor` serves the bundled copy unless `uncutsql.sdk` (workspace-folder or workspace value) equals the value recorded for that folder in `workspaceState` (`uncutsql.acceptedSdk`, written by Select Version and the prompt). The package directory is resolved against the folder, its `package.json` read, and `exports["."]` imported with `pathToFileURL`. Loads are cached by resolved directory, so folders sharing a directory share the installation. An out-of-range version or a failing import shows one warning naming both versions (or the error), is remembered per directory, and the bundled copy is used. An in-range module must also declare the atomic capability marker — `configValidationCapability === 1` with a `resolveStructuralConfig` function, decided by `configCapabilityProblem` in `src/installation.ts` — before `load` returns it as an installation, so an older configuration API is refused before any configuration API is called, whatever list the configuration holds, including an absent one; the refusal warns once per directory and falls back to the bundled copy like an out-of-range version, and `versionOf` reads the same cached decision, so a refused in-range module reports bundled consistently. The pure helpers in `src/installation.ts` are the production wiring: `loadedModule` produces the load result after the import and capability check, `createInstallationFallback` gives the one-warning-per-directory fallback and the bundled installation, and `versionOfLoad` the Version item decision from the same load result; `load()`, `installationFor()` and `versionOf()` in `src/uncutsql.ts` run through them, with import, manifest and range handling kept in `uncutsql.ts`. `supportedRange` names the range plus this capability check. A change of `uncutsql.sdk` runs the same reset as a configuration change. `uncutsql.selectVersion` (optional argument `"bundled" | "workspace"`) resolves the workspace version with `createRequire` from the active schema's configuration directory; the prompt (`uncutsql.sdkPrompted` flag) fires from `inspect`. **Test hook.** `refusals()` lists the warnings shown.

## Status items

`src/status.ts` owns the `uncutsql.project`, `uncutsql.dialect`, `uncutsql.mappers` and `uncutsql.version` language status items (ADR 0044, Decisions 1 to 4). The Version item shows `bundled <version>` or `workspace <version>`, a warning when the bundled copy is in use and the workspace installs another version, and runs `uncutsql.selectVersion`. The Mappers item counts the resolved configuration's `mappers`, lists each profile's `pluginPackage` (or the specifier when it fails), and opens the configuration at the first `"mappers"` or `mappers:` text (`openMappers`; without one, at the top). The selector is `**/*.uncut.sql` plus one absolute pattern per known configuration whose `schema` is a single file not named `*.uncut.sql` or `*.down.sql`; `findConfig` in `src/extension.ts` resolves structurally through `findProjectConfig` (the walk performs no dialect-dependent `managedSchemas` validation) and records each configuration it finds (`known`) and a configuration change resets them. Texts follow the active editor (`show`, also called from `refreshAll`), using `inspect`, which resolves the configuration and the cached `moduleFor` load; import failures are kept in `failures` for the item's detail. The dialect version comes from the CLI's `pluginPackage`; without a configured dialect the item shows the bundled `dialect.name` and the `@uncutsql/sqlite` version imported from its `package.json` at build time (this bundles the SQLite dialect, about 100 kB). The one-time warning messages are unchanged.

**Test hook.** `activate` also returns `status()`, the items' `{ text, detail, severity, command, selector }`.

## Verification

Run `pnpm --filter uncutsql-vscode check:editor` to exercise the providers with an isolated VS Code profile. The command bundles `@uncutsql/sqlite` and `@uncutsql/postgresql` into self-contained stand-in packages and opens a temporary multi-root workspace: a copy of the demo with the `@uncutsql/sqlite` dialect, the PostgreSQL schema in `tests/fixtures/postgresql`, a file without configuration, a relative dialect module, a module without a language service and a draft migration whose down is analyzed. If a check fails, the command prints the extension-host error. It uses `code` on PATH or the executable named by `VSCODE_CLI`. On macOS it starts the app bundle that holds that CLI through `open -n -g -j`, so the test instance runs hidden and does not take focus.

## Roadmap

The [editor quick wins roadmap](../../docs/roadmaps/editor.md) has shipped the project index, hover, project diagnostics and foreign key references (ED-01 to ED-04) and the release (ED-06). Safe rename (ED-05) has shipped for SQLite and PostgreSQL. The editor-independent service in `@uncutsql/sqlite/language-service` can also support a future LSP server.
