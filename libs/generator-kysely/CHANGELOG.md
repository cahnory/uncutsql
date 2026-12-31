# @uncutsql/generator-kysely

## 0.8.0

### Minor Changes

- 6bc2cde: SQLite virtual tables of known modules are typed as tables, read-only modules as read-only ones; the generators take application contract version 5. A query may name a hidden column such as `rowid` or `rank`, which is in no whole row (`GraphColumn.hidden`). Output for schemas without virtual tables is unchanged.

### Patch Changes

- Updated dependencies [6bc2cde]
- Updated dependencies [6bc2cde]
  - @uncutsql/core@0.22.0
  - @uncutsql/typescript@0.10.0

## 0.7.5

### Patch Changes

- Updated dependencies [2dc007d]
  - @uncutsql/core@0.21.0
  - @uncutsql/typescript@0.9.5

## 0.7.4

### Patch Changes

- Updated dependencies [cee34b4]
  - @uncutsql/core@0.20.0
  - @uncutsql/typescript@0.9.4

## 0.7.3

### Patch Changes

- Updated dependencies [5311ad9]
  - @uncutsql/core@0.19.0
  - @uncutsql/typescript@0.9.3

## 0.7.2

### Patch Changes

- Updated dependencies [44e90a9]
  - @uncutsql/core@0.18.0
  - @uncutsql/typescript@0.9.2

## 0.7.1

### Patch Changes

- Updated dependencies [0ca29e5]
  - @uncutsql/core@0.17.0
  - @uncutsql/typescript@0.9.1

## 0.7.0

### Minor Changes

- 48e9d46: Generated modules declare and export their own `Brand`: a phantom string key, `"~uncutsql/brand"`, that every generator of a project declares alike, so their branded keys still agree and the application no longer needs `@uncutsql/typescript` for them. The mapper's `branding.propertyName` names the key otherwise, and `branding.property: "symbol"` keeps the `unique symbol` of `@uncutsql/typescript`, imported and re-exported by each module. A type written with `Brand` of `@uncutsql/typescript` takes the `Brand` of the generated module instead, or the symbol. The application contract (version 4) carries the choice as `brand`; generator authors render it with `brandStatements`.

### Patch Changes

- 7cf7fc3: Accept the TypeScript application contract version 4. The generated module does not change.
- Updated dependencies [48e9d46]
- Updated dependencies [7cf7fc3]
- Updated dependencies [7cf7fc3]
  - @uncutsql/typescript@0.9.0
  - @uncutsql/core@0.16.0

## 0.6.3

### Patch Changes

- Updated dependencies [ae6483c]
  - @uncutsql/core@0.15.0
  - @uncutsql/typescript@0.8.3

## 0.6.2

### Patch Changes

- Updated dependencies [d2315ca]
- Updated dependencies [2eba7e4]
  - @uncutsql/core@0.14.0
  - @uncutsql/typescript@0.8.2

## 0.6.1

### Patch Changes

- Updated dependencies [1a94b2a]
  - @uncutsql/core@0.13.0
  - @uncutsql/typescript@0.8.1

## 0.6.0

### Minor Changes

- ed0de47: **Breaking:** The package exports only `generator`, like the other generators: `renderDatabaseModule`, `renderColumnTypes` and `RenderedColumnTypes` are internal.
- f62cf7a: **Breaking:** Insert and update schemas now refuse values the database would refuse or silently change: text longer than a declared `VARCHAR(n)` length or a `varchar(n)` length, integers outside their range, decimals with too many digits (as numbers or strings), and non-finite numbers the column does not keep, such as `NaN` on SQLite. Select schemas read every value the column keeps. The mapper's `limits` option (default `true`) turns the write checks off. The contract is version 3 and replaces versions 1 and 2, with no path for older inputs. Effect generates `Schema.Finite` for a plain number, so `NaN` and `Infinity` are refused on reads too. Kysely output is unchanged.

### Patch Changes

- Updated dependencies [ed0de47]
- Updated dependencies [f62cf7a]
  - @uncutsql/core@0.12.0
  - @uncutsql/typescript@0.8.0

## 0.5.0

### Minor Changes

- 738509c: **Breaking:** Rendering returns a `Result<…, CodegenError>` instead of throwing a `CodegenError`: `renderValueTypes`, `walkMappedModule` with its `renderValue` and `renderTable` callbacks, the `render` option of `makeTypeScriptFileGenerator`, and Kysely's `renderDatabaseModule` and `renderColumnTypes`. Diagnostic codes and messages are unchanged.

### Patch Changes

- Updated dependencies [738509c]
- Updated dependencies [738509c]
  - @uncutsql/core@0.11.0
  - @uncutsql/typescript@0.7.0

## 0.4.2

### Patch Changes

- Updated dependencies [65575dc]
  - @uncutsql/typescript@0.6.0

## 0.4.1

### Patch Changes

- Updated dependencies [127884b]
- Updated dependencies [9d01889]
- Updated dependencies [57a876c]
- Updated dependencies [3580fee]
- Updated dependencies [bdf04a0]
- Updated dependencies [7d67169]
- Updated dependencies [7e609d0]
- Updated dependencies [e055891]
  - @uncutsql/core@0.10.0
  - @uncutsql/typescript@0.5.0

## 0.4.0

### Minor Changes

- d98b448: **Breaking:** **Breaking.** `renderValueTypes` is no longer exported. Import it from `@uncutsql/typescript`, which is where the renderer lives.

### Patch Changes

- Updated dependencies [d98b448]
- Updated dependencies [d98b448]
- Updated dependencies [b1de51e]
  - @uncutsql/core@0.9.0
  - @uncutsql/typescript@0.4.0

## 0.3.2

### Patch Changes

- Updated dependencies [e6cb9c6]
  - @uncutsql/core@0.8.0
  - @uncutsql/typescript@0.3.2

## 0.3.1

### Patch Changes

- Updated dependencies [589548c]
  - @uncutsql/core@0.7.0
  - @uncutsql/typescript@0.3.1

## 0.3.0

### Minor Changes

- a2a0d82: Run on Node.js 22.19 or later instead of 24.11. The SQLite, Cloudflare D1 and libSQL drivers still need Node.js 24.11 or later: the SQLite and D1 drivers check migration scripts with `node:sqlite` features that Node.js 22 does not have, and the libSQL driver builds on the SQLite one.

### Patch Changes

- Updated dependencies [a2a0d82]
  - @uncutsql/core@0.6.0
  - @uncutsql/typescript@0.3.0

## 0.2.1

### Patch Changes

- Updated dependencies [d933ebf]
- Updated dependencies [6d49b58]
- Updated dependencies [c6ee8c6]
- Updated dependencies [24f2a7e]
- Updated dependencies [74a41cc]
  - @uncutsql/core@0.5.0
  - @uncutsql/typescript@0.2.1

## 0.2.0

### Minor Changes

- 59160d5: Table and column comments of the schema are generated as documentation comments in the Kysely and Effect SQL outputs. Set the TypeScript mapper's `comments` option to `false` to leave them out. `@uncutsql/typescript` exports `addJsDocComment` for generator authors and now depends on `typescript` at runtime.

### Patch Changes

- Updated dependencies [5a4c78e]
- Updated dependencies [59160d5]
- Updated dependencies [59160d5]
- Updated dependencies [e7dd32d]
- Updated dependencies [2b1a582]
- Updated dependencies [9191bd6]
- Updated dependencies [520eed0]
- Updated dependencies [2b1a582]
- Updated dependencies [a6c0b55]
  - @uncutsql/core@0.4.0
  - @uncutsql/typescript@0.2.0

## 0.1.2

### Patch Changes

- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
- Updated dependencies [1feeaaf]
  - @uncutsql/core@0.3.0
  - @uncutsql/typescript@0.1.2

## 0.1.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/typescript@0.1.1
  - @uncutsql/core@0.2.1

## 0.1.0

### Minor Changes

- 6b7b447: First release of TypeScript code generation for `uncutsql codegen`: `@uncutsql/typescript` maps a resolved schema to TypeScript types, with configurable runtime profiles and branded primary and foreign keys; `@uncutsql/generator-kysely` generates Kysely `DB` interfaces and `@uncutsql/generator-effect` generates Effect SQL model classes.

### Patch Changes

- Updated dependencies [6b7b447]
- Updated dependencies [6b7b447]
  - @uncutsql/typescript@0.1.0
  - @uncutsql/core@0.2.0
