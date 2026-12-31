# @uncutsql/generator-query

## 0.3.0

### Minor Changes

- 6bc2cde: SQLite virtual tables of known modules are typed as tables, read-only modules as read-only ones; the generators take application contract version 5. A query may name a hidden column such as `rowid` or `rank`, which is in no whole row (`GraphColumn.hidden`). Output for schemas without virtual tables is unchanged.

### Patch Changes

- Updated dependencies [6bc2cde]
- Updated dependencies [6bc2cde]
  - @uncutsql/core@0.22.0
  - @uncutsql/typescript@0.10.0

## 0.2.3

### Patch Changes

- Updated dependencies [2dc007d]
  - @uncutsql/core@0.21.0
  - @uncutsql/typescript@0.9.5

## 0.2.2

### Patch Changes

- Updated dependencies [cee34b4]
  - @uncutsql/core@0.20.0
  - @uncutsql/typescript@0.9.4

## 0.2.1

### Patch Changes

- Updated dependencies [5311ad9]
  - @uncutsql/core@0.19.0
  - @uncutsql/typescript@0.9.3

## 0.2.0

### Minor Changes

- 917618b: The generated schema module exports the fragment types of `@uncutsql/query` bound to its schema: `SelectOf<"users">`, `WhereOf`, `ValuesOf`, `SourceValuesOf`, `SetOf`, `RowOfSelect`, `RowOfTable`, `ParamsOfSelect`, `ParamsOfWhere`, `ParamsOfValues`, `ParamsOfSet` and `TableName`, without `typeof db`. It imports `@uncutsql/query`'s types as `Query`.

## 0.1.2

### Patch Changes

- Updated dependencies [44e90a9]
  - @uncutsql/core@0.18.0
  - @uncutsql/typescript@0.9.2

## 0.1.1

### Patch Changes

- Updated dependencies [0ca29e5]
  - @uncutsql/core@0.17.0
  - @uncutsql/typescript@0.9.1

## 0.1.0

### Minor Changes

- b62d539: First release. The generator of `uncutsql codegen` that writes the graph schema module `@uncutsql/query` types its definitions from: the schema, and the TypeScript type the project's mapper gives each column (`Brand`, its named types, `Columns`), so the results and params of `@uncutsql/query` take the types of the project's other generators. `graphSchemaFromSql` and `renderGraphSchemaModule` derive the same module without the CLI. Neither this package nor `@uncutsql/query` depends on the other.

### Patch Changes

- Updated dependencies [48e9d46]
- Updated dependencies [7cf7fc3]
- Updated dependencies [7cf7fc3]
  - @uncutsql/typescript@0.9.0
  - @uncutsql/core@0.16.0
