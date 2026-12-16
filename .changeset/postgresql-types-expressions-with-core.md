---
"@uncutsql/core": major
---

`DatabaseSchema` gains the lists `types`, `domains` and `collations` (`DatabaseType`, `DatabaseDomain`, `DatabaseCollation`), with the matching changes and procedures (`Create`, `Drop`, `Alter` and `Rename` of `Type`, `Domain` and `Collation`), decisions for removed types and attributes, and `ColumnDomain.checks` for domain constraints in fit checks.

Breaking: `MigrationDecision` gains `TypeMigrationDecision` (`type`, optional `attribute`); code that tells decisions apart by `enum` or `table` must handle `type`.

Breaking: `MigrationProcedure` gains `CreateType`, `DropType`, `AlterType`, `RenameType`, `CreateDomain`, `DropDomain`, `AlterDomain`, `RenameDomain`, `CreateCollation`, `DropCollation`, `AlterCollation` and `RenameCollation`; a dialect's `lowerMigration` must lower or refuse each by name.

Breaking: `DatabaseDiff.changes` gains `TypeObjectChange`, `DomainChange` and `CollationChange`.

Breaking: `DatabaseEnum` gains `options` (namespaced vendor properties such as `postgresql:owner`), and an owner change is an `EnumChanged`.
