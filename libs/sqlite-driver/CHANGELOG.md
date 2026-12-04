# @uncutsql/sqlite-driver

## 0.3.3

### Patch Changes

- Updated dependencies [589548c]
  - @uncutsql/core@0.7.0
  - @uncutsql/sqlite@0.5.1

## 0.3.2

### Patch Changes

- Updated dependencies [a2a0d82]
  - @uncutsql/core@0.6.0
  - @uncutsql/sqlite@0.5.0

## 0.3.1

### Patch Changes

- Updated dependencies [d933ebf]
- Updated dependencies [6d49b58]
- Updated dependencies [c6ee8c6]
- Updated dependencies [24f2a7e]
- Updated dependencies [74a41cc]
- Updated dependencies [c55b0b8]
- Updated dependencies [c6ee8c6]
- Updated dependencies [ce61aaa]
  - @uncutsql/core@0.5.0
  - @uncutsql/sqlite@0.4.0

## 0.3.0

### Minor Changes

- 9191bd6: **Breaking:** `extract` returns `{ omitted: [], parts }` instead of the array of parts. The extracted SQL is unchanged. Upgrade the CLI with this package.

### Patch Changes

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

## 0.2.2

### Patch Changes

- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
- Updated dependencies [6328dbe]
  - @uncutsql/core@0.3.0
  - @uncutsql/sqlite@0.3.0

## 0.2.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/sqlite@0.2.1
  - @uncutsql/core@0.2.1

## 0.2.0

### Minor Changes

- 6b7b447: `sqliteExecutor(profile)` runs the SQLite migration protocol (apply, rollback, checkpoint, adopt, extract and compact) over another SQLite-compatible library or engine; `executor` is `sqliteExecutor(nodeSqliteProfile)`. `extract` now waits up to 5 seconds for a locked database, like the other commands, instead of failing at once.

### Patch Changes

- Updated dependencies [6b7b447]
- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
  - @uncutsql/sqlite@0.2.0
