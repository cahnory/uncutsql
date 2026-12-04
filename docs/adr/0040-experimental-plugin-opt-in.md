# ADR 0040 — Explicit opt-in for experimental plugins

**Accepted (2026-12-04).** This ADR decides how a dialect or a driver declares itself experimental, and how a project accepts one before the CLI loads it. It follows the README's [Experimental dialects](../../README.md#experimental-dialects) section, which labels MySQL, MariaDB, DuckDB, Cloudflare D1 and libSQL as proofs of concept. Paths are relative to the repository root.

## Context

The experimental packages are labelled in their READMEs, but they install and load like the others: someone can `npm install @uncutsql/mysql`, configure it, and only learn about the gaps when a statement is refused or a migration behaves differently than expected.

- **Plugins are loaded by specifier.** `load` (`libs/cli/src/plugins.ts`) imports a bare package, a relative or absolute path, or a `file:` URL, then validates the adapter. A copy, a fork or a local file can stand in for any package, so the CLI cannot tell what it loaded from the specifier.
- **Selections.** `resolveConfig` (`libs/cli/src/config.ts`) turns the `dialect` and `driver` config keys, or the `--dialect` and `--driver` flags, into `PluginSelection`s. Every CLI command, and `generateCode`, loads plugins from them. The database commands (`libs/cli/src/commands/database.ts`) load only the driver.
- **Programmatic use.** `generateMigration`, `applyGenerated` and the other API functions take adapters the caller has already imported. They never load a plugin.
- **`init`** offers the packages of `libs/cli/src/official-plugins.json`, without installing or loading them.
- **VS Code** loads only `languageService` exports, through `loadLanguageService`. Among the experimental dialects, only D1 has one.
- **Third parties.** `Dialect` and `MigrationExecutor` in `@uncutsql/core` are the contract any dialect or driver author builds against.

## Decision 1 — Each plugin declares its own maturity

`Dialect` and `MigrationExecutor` gain an optional `experimental?: boolean`. Absent means stable, so existing plugins are unaffected.

- A plugin states its own maturity, never another plugin's. A driver for an experimental dialect is not covered by its dialect's flag: a third-party stable dialect can be paired with an experimental driver, and the reverse.
- Maturity belongs to the exported plugin, never to the factory that builds it. Core splits `ExecutorCapabilities`, what `sqliteExecutor` and `mysqlExecutor` build from an engine profile, from `MigrationExecutor`, which extends it with `experimental` and `name`. libSQL shares SQLite's factory, and MariaDB shares MySQL's, without inheriting a maturity.
- All five experimental dialects and their five drivers set it.
- Graduating a plugin is a release of that plugin that removes the flag. No CLI release is needed: the installed version decides.
- The status is not derived from the specifier or a list of package names in the CLI: either would miss copies, forks and local files, and would tie graduation to CLI releases.

## Decision 2 — Drivers declare a name when experimental

`MigrationExecutor` gains an optional `name?: string`. The loader refuses a driver that sets `experimental` without a nonempty `name`, since the opt-in must identify it. `dialect` cannot: several drivers can serve one dialect.

Our drivers use their dialect's name (`mysql`, `mariadb`, `duckdb`, `d1`, `libsql`), since we ship one driver per dialect. Two third-party drivers can share a name, in which case one opt-in covers both. Using package names instead (`@uncutsql/mysql-driver`) would make names unique, and stays open: it is a convention for the value, not a change to the mechanism.

## Decision 3 — Two flat opt-in keys

The project accepts an experimental plugin with one key per plugin kind:

```json
{
  "dialect": "@uncutsql/mysql",
  "driver": "@uncutsql/mysql-driver",
  "experimentalDialect": "mysql",
  "experimentalDriver": "mysql"
}
```

- **The value is the plugin's declared name**: `Dialect.name`, or the driver's `name`. Naming the plugin, rather than `true`, makes the acceptance specific: a config copied to a project on another experimental dialect does not carry it over.
- **Flags.** `--experimental-dialect <name>` and `--experimental-driver <name>`, beside `--dialect` and `--driver`, since those work without a config. A flag replaces the config value.
- **Two keys, not one.** `experimentalDialect: "mysql"` does not cover a driver for `mysql`: it would then also cover a third-party experimental driver the user never accepted.
- **Flat keys.** The config's keys are flat. Another experimental kind (generators, features) gets its own key, added without changing these two.
- **Not package names.** The specifier can be a path, and the nearest `package.json` of a local plugin file is the user's project, so the CLI cannot read a reliable package name. A declared string is the only reliable identity (Decision 2).

## Decision 4 — The check at load time

`load` checks after it validates the adapter, so every command, `generateCode`, and any plugin source are covered:

- **Experimental plugin, matching key**: the plugin loads.
- **Experimental plugin, key missing or naming another plugin**: the load fails with a `PluginError` that names the plugin, says what experimental means, and gives the exact key and flag to add.
- **Stable plugin**: the key is ignored, whatever its value.

The message does not repeat the README caution, which describes our packages. It links to a general README section on experimental plugins, which covers third-party plugins too:

```
Cannot load dialect "@uncutsql/mysql": the "mysql" dialect is experimental: its coverage is partial and it can break between releases.
To use it anyway, add "experimentalDialect": "mysql" to the configuration or pass --experimental-dialect mysql.
See https://github.com/cahnory/uncutsql#experimental-plugins
```

Programmatic API functions take adapters, not selections, and are not checked: their caller imported the experimental package by name.

## Decision 5 — An unneeded key is ignored

A key for a stable plugin is ignored, with no warning and no removal.

- The CLI cannot tell a graduated plugin from a dialect switch, and both leave a harmless key.
- A warning on every run, CI included, teaches people to ignore warnings. The graduating release's changelog says the key can be removed.
- The CLI does not rewrite the config: `.js` and `.ts` configs cannot be edited safely, only `init` writes configs today, and whether the key is needed depends on the version installed on each branch.

The keys stay accepted by the validator once the last experimental plugin graduates.

## Decision 6 — `init`

`official-plugins.json` gives each experimental entry the name to accept (`"experimental": "mysql"`), for the dialect and the driver alike. A test checks it against each package's `experimental` and `name`.

- The menu labels experimental dialects and drivers `(experimental)`.
- Choosing one asks for confirmation, after saying what experimental means. One confirmation covers the dialect and its driver, and writes both keys.
- A dialect or driver already accepted by the configuration or a flag asks nothing.
- Declining cancels `init` and writes nothing, like declining the final confirmation.
- A custom module is not loaded by `init`, so it is not checked there. The first command that loads it applies Decision 4.

## Decision 7 — The editor is not checked

VS Code's language service only shows diagnostics, so a partial one can mislead but cannot change a database. The check guards what does: generating, applying and rolling back migrations. `loadLanguageService` stays unchecked.

## Consequences

- **Upgrading is breaking for experimental users.** A project using MySQL, MariaDB, DuckDB, D1 or libSQL stops working until it adds the keys. The CLI and the ten packages release as minor versions (breaking in 0.x), and the changelog gives the lines to add. A user who upgrades only the CLI, or only the plugins, sees no check until both are upgraded.
- **Third-party plugins get the same mechanism** by setting the same fields.
- **Later.** Package names as driver names (Decision 2), and other experimental kinds with their own keys (Decision 3).
