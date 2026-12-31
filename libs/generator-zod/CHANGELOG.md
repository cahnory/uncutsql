# @uncutsql/generator-zod

## 0.4.0

### Minor Changes

- 6bc2cde: SQLite virtual tables of known modules are typed as tables, read-only modules as read-only ones; the generators take application contract version 5. A query may name a hidden column such as `rowid` or `rank`, which is in no whole row (`GraphColumn.hidden`). Output for schemas without virtual tables is unchanged.

### Patch Changes

- Updated dependencies [6bc2cde]
- Updated dependencies [6bc2cde]
  - @uncutsql/core@0.22.0
  - @uncutsql/typescript@0.10.0

## 0.3.5

### Patch Changes

- Updated dependencies [2dc007d]
  - @uncutsql/core@0.21.0
  - @uncutsql/typescript@0.9.5

## 0.3.4

### Patch Changes

- Updated dependencies [cee34b4]
  - @uncutsql/core@0.20.0
  - @uncutsql/typescript@0.9.4

## 0.3.3

### Patch Changes

- Updated dependencies [5311ad9]
  - @uncutsql/core@0.19.0
  - @uncutsql/typescript@0.9.3

## 0.3.2

### Patch Changes

- Updated dependencies [44e90a9]
  - @uncutsql/core@0.18.0
  - @uncutsql/typescript@0.9.2

## 0.3.1

### Patch Changes

- Updated dependencies [0ca29e5]
  - @uncutsql/core@0.17.0
  - @uncutsql/typescript@0.9.1

## 0.3.0

### Minor Changes

- 48e9d46: Generated modules declare and export their own `Brand`: a phantom string key, `"~uncutsql/brand"`, that every generator of a project declares alike, so their branded keys still agree and the application no longer needs `@uncutsql/typescript` for them. The mapper's `branding.propertyName` names the key otherwise, and `branding.property: "symbol"` keeps the `unique symbol` of `@uncutsql/typescript`, imported and re-exported by each module. A type written with `Brand` of `@uncutsql/typescript` takes the `Brand` of the generated module instead, or the symbol. The application contract (version 4) carries the choice as `brand`; generator authors render it with `brandStatements`.

### Patch Changes

- 7cf7fc3: Accept the TypeScript application contract version 4. The generated module does not change.
- Updated dependencies [48e9d46]
- Updated dependencies [7cf7fc3]
- Updated dependencies [7cf7fc3]
  - @uncutsql/typescript@0.9.0
  - @uncutsql/core@0.16.0

## 0.2.3

### Patch Changes

- Updated dependencies [ae6483c]
  - @uncutsql/core@0.15.0
  - @uncutsql/typescript@0.8.3

## 0.2.2

### Patch Changes

- Updated dependencies [d2315ca]
- Updated dependencies [2eba7e4]
  - @uncutsql/core@0.14.0
  - @uncutsql/typescript@0.8.2

## 0.2.1

### Patch Changes

- Updated dependencies [1a94b2a]
  - @uncutsql/core@0.13.0
  - @uncutsql/typescript@0.8.1

## 0.2.0

### Minor Changes

- f62cf7a: **Breaking:** Insert and update schemas now refuse values the database would refuse or silently change: text longer than a declared `VARCHAR(n)` length or a `varchar(n)` length, integers outside their range, decimals with too many digits (as numbers or strings), and non-finite numbers the column does not keep, such as `NaN` on SQLite. Select schemas read every value the column keeps. The mapper's `limits` option (default `true`) turns the write checks off. The contract is version 3 and replaces versions 1 and 2, with no path for older inputs. Effect generates `Schema.Finite` for a plain number, so `NaN` and `Infinity` are refused on reads too. Kysely output is unchanged.

### Patch Changes

- Updated dependencies [ed0de47]
- Updated dependencies [f62cf7a]
  - @uncutsql/core@0.12.0
  - @uncutsql/typescript@0.8.0

## 0.1.1

### Patch Changes

- Updated dependencies [738509c]
- Updated dependencies [738509c]
  - @uncutsql/core@0.11.0
  - @uncutsql/typescript@0.7.0

## 0.1.0

### Minor Changes

- 65575dc: New package: generate Zod 4 schemas from your UncutSQL schema. Each table exports `select`, `insert` and `update` object schemas, and key columns parse to the canonical brand, so a parsed key is accepted by the Kysely and Effect IDs of the same mapper profile.

  - `insert` and `update` refuse unknown keys. Explicit `undefined` is refused too: omit the key instead.
  - Columns the database fills in are optional on insert, and generated columns cannot be written.
  - The generator adds no coercion, transform or default. Convert input before you parse it.
  - Generation refuses external types and a column or object property named `__proto__`, which Zod would drop silently.

  Tested with Zod 4.6.7. Zod 3 and `zod/mini` are not supported.

### Patch Changes

- Updated dependencies [65575dc]
  - @uncutsql/typescript@0.6.0
