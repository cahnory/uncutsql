---
"@uncutsql/core": major
---

Extensions are part of the schema model. `DatabaseSchema.extensions` and `DatabaseExternals.extensions` hold `DatabaseExtension` values, each listed once by name. Validation reports `DuplicateExtension` for a repeated name. `diffDatabases` reports `ExtensionAdded`, `ExtensionRemoved`, `ExtensionVersionChanged` and `ExtensionSchemaChanged`, which the migration procedures `CreateExtension`, `DropExtension`, `UpdateExtension` and `MoveExtension` carry out. The language service reports a new `extension` symbol kind.

Code that switches exhaustively over `DatabaseDiff` changes, `MigrationProcedure`, `SchemaSymbolKind` or `SchemaNameContext` must handle the new variants. A lock file that holds extensions is rejected by a CLI older than this release, so upgrade the CLI with this package.
