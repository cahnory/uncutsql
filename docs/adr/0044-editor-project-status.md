# ADR 0044 — Project status in the editor

**Accepted (2026-12-06).** This ADR decides how the VS Code extension shows, for the focused schema document, which UncutSQL configuration it uses and which versions of UncutSQL and its plugins are involved, and how a project makes the extension use its own UncutSQL installation. Paths are relative to the repository root.

## Context

- **Schema documents are plain SQL.** The extension registers its providers for `{ language: "sql", scheme: "file" }` (`apps/vscode/src/extension.ts:31`) and contributes no language of its own, so VS Code's syntax highlighting and other SQL extensions keep working on `.uncut.sql` files.
- **The configuration is implicit.** `projectFor` (`apps/vscode/src/extension.ts:80`) uses the nearest configuration while walking up from the document. Without one, a `.uncut.sql` file falls back to the bundled SQLite language service. Nothing shows which case applies, or which file was found.
- **Two sets of versions are involved.** The extension bundles `@uncutsql/cli` and `@uncutsql/core` (development dependencies built in by `tsdown`). The dialect, and the mappers of [ADR 0043](./0043-mapper-types-in-the-editor.md), are imported from the project's own installation, which may use another core version.
- **Plugins can be local files.** A specifier can be a path or a `file:` URL. For a local file, the nearest `package.json` is the user's project, not the plugin ([ADR 0040, Decision 3](./0040-experimental-plugin-opt-in.md#decision-3--two-flat-opt-in-keys)).
- **TypeScript's precedent.** The TypeScript extension shows a `{ }` item beside the language mode. It appears only for TypeScript documents, lists the TypeScript version and the `tsconfig.json` in use, and links to them. It is built on `vscode.languages.createLanguageStatusItem`.

## Decision 1 — Language status items, not a language of our own

The extension uses language status items, shown beside the `SQL` language mode, rather than contributing an `uncutsql` language.

- The document stays `sql`, so highlighting, SQL formatters and other SQL extensions keep working.
- A dedicated language would show `UncutSQL` as the language mode, but would need its own grammar, and every SQL extension would stop recognizing the files unless it also listed `uncutsql`.
- Items appear only for the documents their selector matches, as TypeScript's do. Pinning an item keeps its text visible in the status bar on matching documents. Error severity changes the shared language status icon even while the hover is closed.

## Decision 2 — Items appear for schema documents only

The items' selector matches the documents `projectFor` treats as schema documents: `**/*.uncut.sql`, plus each configuration's `schema` path when it is a single file with another name. The selector is updated when a configuration is found or changes. Down files, migrations and unrelated SQL files show no item.

**Verification (VS Code 1.110).** The pinned `@types/vscode@1.110.0` declaration in `apps/vscode/node_modules/@types/vscode/index.d.ts:7287-7291` makes `LanguageStatusItem.selector` writable and documents which editors it controls. Current VS Code source shows that assigning the selector after creation replaces the registration and reevaluates it against the active editor. [Extension host](https://raw.githubusercontent.com/microsoft/vscode/main/src/vs/workbench/api/common/extHostLanguages.ts#L111-L157), [main thread](https://raw.githubusercontent.com/microsoft/vscode/main/src/vs/workbench/api/browser/mainThreadLanguages.ts#L111-L119), [language status service](https://raw.githubusercontent.com/microsoft/vscode/main/src/vs/workbench/services/languageStatus/common/languageStatusService.ts).

The workbench displays pinned item text on matching documents. An unpinned error is visible through the shared error icon with the hover closed. The API and pinning predate 1.110. The behavior check uses current source and release history. [Workbench rendering](https://raw.githubusercontent.com/microsoft/vscode/main/src/vs/workbench/contrib/languageStatus/browser/languageStatus.ts#L154-L270), [pin action and error icon](https://raw.githubusercontent.com/microsoft/vscode/main/src/vs/workbench/contrib/languageStatus/browser/languageStatus.ts#L312-L343), [API release notes](https://code.visualstudio.com/updates/v1_65#_language-status-items), [pinning history](https://github.com/microsoft/vscode/issues/140241).

The source links stay on `main`: `microsoft/vscode` has no `1.110.0` tag (its tags API returns 404 for it, and 200 for `1.109.0`), and the raw source could not be re-fetched for the line ranges in this review.

## Decision 3 — Four items

| Item    | Text                                                 | Detail                                                                               | Command                                     |
| ------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------- |
| Project | `UncutSQL`                                           | Configuration path relative to the workspace, or `No configuration: SQLite defaults` | Open the configuration file                 |
| Dialect | Dialect name and version, such as `postgresql 0.9.0` | `experimental` when the plugin declares it; the load error when it failed            | Open the plugin's `package.json`            |
| Mappers | Number of profiles, such as `2 mappers`              | One line per profile: `application: @uncutsql/typescript 0.7.0`                      | Open the configuration at its `mappers` key |
| Version | `bundled 0.8.0` or `workspace 0.9.0`                 | Version mismatch warning when applicable                                             | _UncutSQL: Select Version_                  |

- **Versions are read from the resolved module's package.** The specifier is resolved as the CLI resolves it, then the nearest `package.json` whose `name` matches the specifier gives the version. A local file plugin shows its relative path instead of a version.
- **The Version item shows the UncutSQL installation in use** (Decision 4). When the bundled version is in use and the project installs another one, the Version item shows a warning and offers the command to switch. Dialect and mapper plugins built against another core version may behave differently in the editor than in the CLI.
- **Severity reflects health.** A configuration or dialect that fails to load sets the item's severity to error, which is visible through the language status icon with the hover closed. The current one-time warning message stays for the first failure.
- The Project and Dialect items stand on their own. The Mappers item is added with ADR 0043 and the Version item is added with workspace version selection (Decision 4).

## Decision 4 — Use the workspace's UncutSQL, as TypeScript uses the workspace's `tsdk`

The extension can run the project's own `@uncutsql/cli` and `@uncutsql/core` instead of the copies it bundles, as TypeScript's `typescript.tsdk` setting and its _Select TypeScript Version_ command do.

- **What is swapped.** The extension keeps its VS Code code: providers, status items, settings. Everything it calls in UncutSQL comes from the selected installation: configuration resolution, plugin loading, `mapProfiles` and `completionCandidates`. `@uncutsql/cli` is the entry point, and its own `@uncutsql/core` dependency comes with it, so cli and core never mix versions.
- **Setting.** `uncutsql.sdk` is the path to an `@uncutsql/cli` package directory, relative to the workspace folder. Absent, the extension uses its bundled copy. Like `typescript.tsdk`, it is read from workspace settings only after the user accepts it (below), because it runs code from the workspace.
- **Command.** _UncutSQL: Select Version_, also run by clicking the Version item, offers the bundled version and the one resolved from the configuration's directory, with their version numbers. Choosing the workspace version writes `uncutsql.sdk` to workspace settings.
- **Prompt.** When the workspace installs an UncutSQL version different from the bundled one and `uncutsql.sdk` is unset, the extension offers the switch once per workspace.
- **Compatibility.** The extension declares the range of `@uncutsql/cli` versions whose API it calls. A workspace version outside it is refused with a message naming both versions, and the bundled copy is used. There is no adapter for older APIs: an older project uses the bundled copy or upgrades.
- **One installation per configuration.** Different workspace folders may select different installations. A loaded installation is cached by its resolved path, like language services today.

## Alternatives considered

- **A regular status bar item.** It would be visible for every file unless the extension hides it on every editor change, and would not sit with the language mode where TypeScript users look.
- **An `uncutsql` language with a grammar that embeds SQL's.** Shows `UncutSQL` as the language mode, at the cost of breaking every extension that targets `sql` (Decision 1).
- **Show only the extension's version.** Misses the versions that decide behavior: the dialect and mappers are the project's own installation.

## Consequences

- The extension resolves plugin package metadata, which `loadLanguageService` does not do today. Resolution is shared with the CLI's loader so both report the same package.
- A core version mismatch between the extension and the project becomes visible instead of silent, and can be fixed by switching to the workspace version.
- The extension calls UncutSQL only through `@uncutsql/cli`'s public API, which becomes the contract between the extension and a workspace installation.
- Users who want `UncutSQL` permanently in the status bar pin the Project item.
