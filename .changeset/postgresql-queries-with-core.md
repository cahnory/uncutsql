---
"@uncutsql/core": major
---

Breaking: `DataStatementUse` gains `parts`, the writes of a statement's data-modifying `WITH` parts (kind, target, overwrites). Finalize asks once for each destructive part, naming its table, and the CLI counts a statement with such a part as a data statement.
