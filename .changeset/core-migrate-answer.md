---
"@uncutsql/core": minor
---

Migrations can answer `migrate`, which means the author carries the data:

- `DatabaseDiff.migrations` and `DatabaseMigration.migrations` list the removed tables, columns and enum labels answered `migrate`. A `TypeChangeAnswer` with `migrate: true` answers both questions of a retyped column, with no conversion guard. Dialects lay these out as expand, fill and contract.
- `planDownMigration` mirrors those answers: `DatabaseMigration.down.recreated` lists what the down re-creates, and the down's questions are the inverse of up's.
- Data flows are checked on the net flow of a file's flows: `composeFlows`, `checkDataFlows`, `invertRenameDecisions`, and the types `NetFlow`, `DataChecks`, `DataChecksInput`, `EnumAnswer`, `LossAnswer` and `StatementRisk` are exported.
