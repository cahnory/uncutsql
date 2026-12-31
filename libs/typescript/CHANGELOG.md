# @uncutsql/typescript

## 0.10.0

### Minor Changes

- 6bc2cde: **Breaking:** Application contract version 5 types virtual tables.

  Breaking: version 5 replaces version 4. A relation's `kind` may be `virtualTable`, and a mapped table may carry `hiddenColumns` (`TypeScriptHiddenColumn`), which are in no row, insert or update type. Read-only modules are reported by the new `isReadOnlyRelation`.

### Patch Changes

- Updated dependencies [6bc2cde]
  - @uncutsql/core@0.22.0

## 0.9.5

### Patch Changes

- Updated dependencies [2dc007d]
  - @uncutsql/core@0.21.0

## 0.9.4

### Patch Changes

- Updated dependencies [cee34b4]
  - @uncutsql/core@0.20.0

## 0.9.3

### Patch Changes

- Updated dependencies [5311ad9]
  - @uncutsql/core@0.19.0

## 0.9.2

### Patch Changes

- Updated dependencies [44e90a9]
  - @uncutsql/core@0.18.0

## 0.9.1

### Patch Changes

- Updated dependencies [0ca29e5]
  - @uncutsql/core@0.17.0

## 0.9.0

### Minor Changes

- 48e9d46: Generated modules declare and export their own `Brand`: a phantom string key, `"~uncutsql/brand"`, that every generator of a project declares alike, so their branded keys still agree and the application no longer needs `@uncutsql/typescript` for them. The mapper's `branding.propertyName` names the key otherwise, and `branding.property: "symbol"` keeps the `unique symbol` of `@uncutsql/typescript`, imported and re-exported by each module. A type written with `Brand` of `@uncutsql/typescript` takes the `Brand` of the generated module instead, or the symbol. The application contract (version 4) carries the choice as `brand`; generator authors render it with `brandStatements`.
- 7cf7fc3: **Breaking:** Application contract version 4 carries facts of the database beside the representations the mapper decides (ADR 0059).

  - Breaking: version 4 replaces version 3. `TypeScriptApplicationSchema` gains `dialect`; a mapped table gains `keys` (primary first) and `foreignKeys` (resolved ones, with their constraint names), columns by `propertyName`; a column gains `database.declared`, its declared domain. The mapper passes them through unchanged: the type of a column stays its `select`, `insert` and `update`.
  - `makeTypeScriptFileGenerator` and `decodeTypeScriptApplicationSchema` accept version 4.

### Patch Changes

- Updated dependencies [7cf7fc3]
  - @uncutsql/core@0.16.0

## 0.8.3

### Patch Changes

- Updated dependencies [ae6483c]
  - @uncutsql/core@0.15.0

## 0.8.2

### Patch Changes

- Updated dependencies [d2315ca]
- Updated dependencies [2eba7e4]
  - @uncutsql/core@0.14.0

## 0.8.1

### Patch Changes

- Updated dependencies [1a94b2a]
  - @uncutsql/core@0.13.0

## 0.8.0

### Minor Changes

- f62cf7a: **Breaking:** Insert and update schemas now refuse values the database would refuse or silently change: text longer than a declared `VARCHAR(n)` length or a `varchar(n)` length, integers outside their range, decimals with too many digits (as numbers or strings), and non-finite numbers the column does not keep, such as `NaN` on SQLite. Select schemas read every value the column keeps. The mapper's `limits` option (default `true`) turns the write checks off. The contract is version 3 and replaces versions 1 and 2, with no path for older inputs. Effect generates `Schema.Finite` for a plain number, so `NaN` and `Infinity` are refused on reads too. Kysely output is unchanged.

### Patch Changes

- Updated dependencies [ed0de47]
- Updated dependencies [f62cf7a]
  - @uncutsql/core@0.12.0

## 0.7.0

### Minor Changes

- 738509c: **Breaking:** Rendering returns a `Result<…, CodegenError>` instead of throwing a `CodegenError`: `renderValueTypes`, `walkMappedModule` with its `renderValue` and `renderTable` callbacks, the `render` option of `makeTypeScriptFileGenerator`, and Kysely's `renderDatabaseModule` and `renderColumnTypes`. Diagnostic codes and messages are unchanged.

### Patch Changes

- Updated dependencies [738509c]
  - @uncutsql/core@0.11.0

## 0.6.0

### Minor Changes

- 65575dc: New exports for generator authors: `printModule` and `printNode` print generated TypeScript, `diagnosticError` builds a generator error, `walkMappedModule` walks a mapped schema's named types and tables, and `literalExpression`, `computedEntry`, `objectLiteral`, `constStatement` and `namedImport` build expressions.

## 0.5.0

### Minor Changes

- 7d67169: `@uncutsql/core` exports helpers that dialects and drivers used to copy. Its main entry adds `describeChange` (one diff change as `Tag {identity}`), `statementEditor` (the `Dialect.editStatements` algorithm over a dialect's parser, name codec, retargeting and encoder) and `sortExtractOmissions` (the order `formatExtractOmissions` prints, now with the kind as a last tiebreak).

  A new `@uncutsql/core/utils` entry holds helpers that are not about schemas: `isRecord`, `stringList`, `stableJson`, `escapeRegExp`, `lowercaseAscii`, `uppercaseAscii`, `compareCodePoints` and `redactUrlTarget` / `redactUrlMessage` (password redaction for URL targets).

  Every sorted output of the dialects, drivers, CLI and generators now uses one order, Unicode code points (`compareCodePoints`), where some used UTF-16 code units: they differ only when a character past U+FFFF meets one in U+E000–U+FFFF.

  `@uncutsql/mysql-driver` now uses core's redaction, so error messages also mask the form-decoded spelling of a `?password=` value, where `+` reads as a space.

  `@uncutsql/typescript` no longer exports `compare`: use `compareCodePoints` from `@uncutsql/core/utils`.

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

## 0.4.0

### Minor Changes

- d98b448: **Breaking:** Mappers describe their output for the editor: `describe` renders the select, insert and update types of a column, or the row type of a table, so a hover shows the type the mapper gives. `TypeScriptColumn.notes` lists the sources of a column's non-null representation, and `renderValueTypes` is exported so that generators and `describe` print the same types.

  **Breaking.** `ResolvedTypeScriptProfile` gains the required `resolveValueType`, which returns a representation with its source.

### Patch Changes

- Updated dependencies [d98b448]
- Updated dependencies [b1de51e]
  - @uncutsql/core@0.9.0

## 0.3.2

### Patch Changes

- Updated dependencies [e6cb9c6]
  - @uncutsql/core@0.8.0

## 0.3.1

### Patch Changes

- Updated dependencies [589548c]
  - @uncutsql/core@0.7.0

## 0.3.0

### Minor Changes

- a2a0d82: Run on Node.js 22.19 or later instead of 24.11. The SQLite, Cloudflare D1 and libSQL drivers still need Node.js 24.11 or later: the SQLite and D1 drivers check migration scripts with `node:sqlite` features that Node.js 22 does not have, and the libSQL driver builds on the SQLite one.

### Patch Changes

- Updated dependencies [a2a0d82]
  - @uncutsql/core@0.6.0

## 0.2.1

### Patch Changes

- Updated dependencies [d933ebf]
- Updated dependencies [6d49b58]
- Updated dependencies [c6ee8c6]
- Updated dependencies [24f2a7e]
- Updated dependencies [74a41cc]
  - @uncutsql/core@0.5.0

## 0.2.0

### Minor Changes

- 5a4c78e: **Breaking:** The semantic `text` domain can list its allowed `values`. MySQL `enum` and DuckDB `ENUM` columns now generate string literal unions instead of `string`; set the TypeScript mapper's `types.allowedValues` to `"kind"` to keep the previous types. MySQL and MariaDB `enum` and `set` members lose their trailing spaces, as on the server.
- 59160d5: Table and column comments of the schema are generated as documentation comments in the Kysely and Effect SQL outputs. Set the TypeScript mapper's `comments` option to `false` to leave them out. `@uncutsql/typescript` exports `addJsDocComment` for generator authors and now depends on `typescript` at runtime.

### Patch Changes

- Updated dependencies [5a4c78e]
- Updated dependencies [59160d5]
- Updated dependencies [e7dd32d]
- Updated dependencies [2b1a582]
- Updated dependencies [9191bd6]
- Updated dependencies [520eed0]
- Updated dependencies [2b1a582]
- Updated dependencies [a6c0b55]
  - @uncutsql/core@0.4.0

## 0.1.2

### Patch Changes

- 1feeaaf: A foreign key to an external table (PostgreSQL `DECLARE EXTERNAL TABLE`) no longer takes a brand from it.
- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
  - @uncutsql/core@0.3.0

## 0.1.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/core@0.2.1

## 0.1.0

### Minor Changes

- 6b7b447: First release of TypeScript code generation for `uncutsql codegen`: `@uncutsql/typescript` maps a resolved schema to TypeScript types, with configurable runtime profiles and branded primary and foreign keys; `@uncutsql/generator-kysely` generates Kysely `DB` interfaces and `@uncutsql/generator-effect` generates Effect SQL model classes.

### Patch Changes

- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
