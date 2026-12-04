# uncutsql

## 0.3.0

### Minor Changes

- a2a0d82: Run on Node.js 22.19 or later instead of 24.11. The SQLite, Cloudflare D1 and libSQL drivers still need Node.js 24.11 or later: the SQLite and D1 drivers check migration scripts with `node:sqlite` features that Node.js 22 does not have, and the libSQL driver builds on the SQLite one.

## 0.2.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.

## 0.2.0

### Minor Changes

- 657cae8: **Breaking:** The `uncutsql` package is now only a placeholder: the SQLite configuration preset (`uncutsql/sqlite-config.json`) is gone, as `npx uncutsql init` writes the same configuration. Install `@uncutsql/cli` for the `uncutsql` command; this package's command runs it when it is installed, and otherwise explains what to install.
