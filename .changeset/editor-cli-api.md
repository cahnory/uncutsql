---
"@uncutsql/cli": major
---

The CLI exports an editor API: `loadDialectModule` loads a configured dialect with its language service, `loadMapper` loads a mapper profile, `pluginPackage` names a plugin's package and version, `combineSchemaParts` and `resolveConfiguredSchema` build the schema of a project, and `runPromise` runs its Effects. The VS Code extension uses it.

**Breaking.** `loadLanguageService` is removed; `loadDialectModule` replaces it. Codegen uses core's `mapProfiles` and `generate` instead of its own internals.
