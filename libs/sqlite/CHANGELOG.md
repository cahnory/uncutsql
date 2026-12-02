# @uncutsql/sqlite

## 0.3.0

### Minor Changes

- 6328dbe: Completion of table and column names in the editor at `REFERENCES`, in key lists and in `CREATE INDEX`. `@uncutsql/d1` inherits it.

### Patch Changes

- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
  - @uncutsql/core@0.3.0

## 0.2.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/core@0.2.1
  - @uncutsql/codec@0.1.1

## 0.2.0

### Minor Changes

- 6b7b447: Dialects built on SQLite can reuse its grammar, schema model and migrations: `sqliteGrammar({ tableOptions })` accepts other table options (with `sqliteTableOptions` and `tableOptionsRule`), `sqliteModel(profile)` maps them to the schema model, and `sqliteLowering(profile)` writes migrations for engines with other script requirements. The default grammar, model and migration scripts are unchanged.

### Patch Changes

- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
