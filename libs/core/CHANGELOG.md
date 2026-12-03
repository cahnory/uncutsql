# @uncutsql/core

## 0.4.0

### Minor Changes

- 5a4c78e: **Breaking:** The semantic `text` domain can list its allowed `values`. MySQL `enum` and DuckDB `ENUM` columns now generate string literal unions instead of `string`; set the TypeScript mapper's `types.allowedValues` to `"kind"` to keep the previous types. MySQL and MariaDB `enum` and `set` members lose their trailing spaces, as on the server.
- 59160d5: **Breaking:** Comments are part of the schema model. Tables, columns, views, indexes, constraints, sequences, functions, enums, namespaces, triggers and extensions have an optional `comment`, and views have `columnComments`. `diffComments`, the `CommentChanged` diff and the `SetComment` migration procedure cover comment changes, and validation reports `ExternalComment` for a comment on an external object. Relations and columns of the semantic schema carry `comment`.

  The language service reports a new `comment` name context. Code that switches exhaustively over `DatabaseDiff` changes, `MigrationProcedure` or `SchemaNameContext` must handle the new variants. A lock file that holds comments is rejected by a CLI older than this release, so upgrade the CLI with this package.

- e7dd32d: **Breaking:** Enums are part of the schema model. `DatabaseSchema.enums` and `DatabaseExternals.enums` hold `DatabaseEnum` values, with labels in sort order. Validation reports `DuplicateEnum`, `DuplicateExternal`, `DuplicateEnumValue`, `UndeclaredNamespace` and `ExternalInManagedNamespace` for them. `diffEnums` and the migration procedures `CreateEnum`, `DropEnum`, `RenameEnum` and `AlterEnum` cover enum changes.

  The language service reports a new `type` symbol kind. Code that switches exhaustively over `DatabaseDiff` changes, `MigrationProcedure`, `SchemaSymbolKind` or `SchemaNameContext` must handle the new variants. A lock file that holds enums is rejected by a CLI older than this release, so upgrade the CLI with this package.

- 2b1a582: **Breaking:** Extensions are part of the schema model. `DatabaseSchema.extensions` and `DatabaseExternals.extensions` hold `DatabaseExtension` values, each listed once by name. Validation reports `DuplicateExtension` for a repeated name. `diffDatabases` reports `ExtensionAdded`, `ExtensionRemoved`, `ExtensionVersionChanged` and `ExtensionSchemaChanged`, which the migration procedures `CreateExtension`, `DropExtension`, `UpdateExtension` and `MoveExtension` carry out. The language service reports a new `extension` symbol kind.

  Code that switches exhaustively over `DatabaseDiff` changes, `MigrationProcedure`, `SchemaSymbolKind` or `SchemaNameContext` must handle the new variants. A lock file that holds extensions is rejected by a CLI older than this release, so upgrade the CLI with this package.

- 9191bd6: **Breaking:** `MigrationExecutor.extract` takes optional `ExtractOptions` (`managedSchemas`) and returns an `ExtractResult` (`parts`, `omitted`, optional `notes`) instead of an array of parts. Code that implements or calls `extract` must be updated. `formatExtractOmissions` renders omissions as diagnostic lines.
- 520eed0: `MigrationExecutor.adopt` and `compact` take an optional `ReplayOptions` (`externals`, `replayDatabase`). Existing drivers need no change.
- 2b1a582: **Breaking:** Triggers can be scoped to their target. `DatabaseTrigger.scope` (`"target"`) makes a trigger's identity its target table or view and its name, read through `triggerKey`. Validation reports `UnknownTriggerTarget` when a trigger names no table or view of the model, and `ExternalTriggerTarget` when it names an external one. `diffDatabases` pairs triggers by `triggerKey`, so a trigger that follows a renamed table is not dropped and created.

  A CLI older than this release rejects a lock whose triggers carry `scope`, so upgrade the CLI with this package.

- a6c0b55: **Breaking:** Migration decisions ask about renamed enum types and values. `MigrationDecision` is now a union of table and enum decisions, and older CLIs refuse a decision file that holds an enum decision.

## 0.3.0

### Minor Changes

- 6328dbe: Language services can offer completion. The new optional `complete(source, offset)` method reports the names expected at the cursor, typed with `SchemaCompletion` and `SchemaCandidate`. Declarations gain `kind`, `text` and `qualifiedText`, and the `completionCandidates` helper builds the candidates from them. Services that do not implement `complete` behave as before.
- 1feeaaf: The database model can describe sequences, functions, external objects and index options, and checks a schema against its managed scope. Dialects that do not support one of them refuse it by name.

## 0.2.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.

## 0.2.0

### Minor Changes

- 6b7b447: **Breaking:** `SemanticValueDomain` has three new kinds for nested values: `list` (with an `element` and an optional fixed `length`), `struct` (with ordered `fields`) and `map` (with a `key` and a `value`). The new `SemanticElement` and `SemanticStructField` types describe their elements. A `switch` on `domain.kind` that must cover every kind needs cases for them; dialects without nested types never produce them.
