---
"@uncutsql/core": major
---

Enums are part of the schema model. `DatabaseSchema.enums` and `DatabaseExternals.enums` hold `DatabaseEnum` values, with labels in sort order. Validation reports `DuplicateEnum`, `DuplicateExternal`, `DuplicateEnumValue`, `UndeclaredNamespace` and `ExternalInManagedNamespace` for them. `diffEnums` and the migration procedures `CreateEnum`, `DropEnum`, `RenameEnum` and `AlterEnum` cover enum changes.

The language service reports a new `type` symbol kind. Code that switches exhaustively over `DatabaseDiff` changes, `MigrationProcedure`, `SchemaSymbolKind` or `SchemaNameContext` must handle the new variants. A lock file that holds enums is rejected by a CLI older than this release, so upgrade the CLI with this package.
