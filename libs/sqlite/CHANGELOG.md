# @uncutsql/sqlite

## 0.3.1

### Patch Changes

- 59160d5: A schema model that holds comments is refused with `UnsupportedComment`, naming each commented object, instead of being written without them. Comments are not supported in this dialect yet.
- 2b1a582: A schema model that holds extensions is refused with `UnsupportedExtension`, naming each extension, instead of being written without them. Extensions are not supported in this dialect yet.
- Updated dependencies [5a4c78e]
- Updated dependencies [59160d5]
- Updated dependencies [e7dd32d]
- Updated dependencies [2b1a582]
- Updated dependencies [9191bd6]
- Updated dependencies [520eed0]
- Updated dependencies [2b1a582]
- Updated dependencies [a6c0b55]
  - @uncutsql/core@0.4.0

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
