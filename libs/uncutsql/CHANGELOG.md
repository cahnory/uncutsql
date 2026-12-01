# uncutsql

## 0.2.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.

## 0.2.0

### Minor Changes

- 657cae8: **Breaking:** The `uncutsql` package is now only a placeholder: the SQLite configuration preset (`uncutsql/sqlite-config.json`) is gone, as `npx uncutsql init` writes the same configuration. Install `@uncutsql/cli` for the `uncutsql` command; this package's command runs it when it is installed, and otherwise explains what to install.
