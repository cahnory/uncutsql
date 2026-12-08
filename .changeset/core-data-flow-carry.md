---
"@uncutsql/core": minor
---

Data flows and carried statements:

- `Dialect.toDataFlow` gives one `StatementFlow` per statement of a script. `classifyFlows`, `overlappingWrites` and `readsAfterWrite` compare them, and `structuralKey` and `sameStructuralKey`, with the type `StructuralKey`, match a column conversion or a table rebuild copy across two scripts. `tableStatements` lists the statements of a script that act on a table.
- `Dialect.carryStatements` inserts data statements into a generated script, optionally replacing generated statements (`InPlaceCarry`); `CarriedSource` and `statementCarrier` come with it. `DatabaseMigration.carry` makes a dialect lay the script out with a place for them.
- `retypedColumns`, with the type `StatementAt`, lists the columns a statement uses whose type changed, and the type `HarmlessWrites` lists the columns a data statement writes without destroying anything.
