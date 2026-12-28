---
"@uncutsql/core": major
---

**Breaking:** The model holds virtual tables, and `diff`, `generate` and the loss checks handle them (ADR 0077).

Breaking: `DatabaseSchema` gains `virtualTables` (`DatabaseVirtualTable`), and the decoder accepts the key.

Breaking: `SemanticRelation.kind` gains `"virtualTable"`, and a resolved relation may carry `hiddenColumns`: the columns `SELECT *` does not return. Breaking for exhaustive consumers.

Breaking: `DatabaseDiff["changes"]` gains `VirtualTableAdded`, `VirtualTableRemoved`, `VirtualTableChanged` and `VirtualTableRenamed`; `MigrationProcedure` gains `CreateVirtualTable`, `DropVirtualTable`, `ReplaceVirtualTable` and `RenameVirtualTable`; the data question of a virtual table lists its `answers`, which may be `copy` or `rebuild`. `TypeChangeSupport` gains the optional `virtualTables` member. Breaking for exhaustive consumers.
