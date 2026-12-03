# @uncutsql/libsql

## 0.1.3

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
- Updated dependencies [59160d5]
- Updated dependencies [2b1a582]
- Updated dependencies [a6c0b55]
  - @uncutsql/core@0.4.0
  - @uncutsql/sqlite@0.3.1

## 0.1.2

### Patch Changes

- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
- Updated dependencies [6328dbe]
  - @uncutsql/core@0.3.0
  - @uncutsql/sqlite@0.3.0

## 0.1.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/sqlite@0.2.1
  - @uncutsql/core@0.2.1
  - @uncutsql/codec@0.1.1

## 0.1.0

### Minor Changes

- 6b7b447: First release of libSQL 0.9 support: `@uncutsql/libsql` reads SQLite schemas with libSQL's additions (`RANDOM ROWID`, vector columns and indexes) and writes migrations; `@uncutsql/libsql-driver` applies, rolls back, extracts, adopts and compacts on a local libSQL database file.

### Patch Changes

- Updated dependencies [6b7b447]
- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
  - @uncutsql/sqlite@0.2.0
