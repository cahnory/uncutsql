---
"@uncutsql/core": major
---

Breaking: `DataStatementUse` gains `parts`, the writes of a statement's data-modifying `WITH` parts (kind, target, overwrites). Finalize asks once for each destructive part, naming its table, and the CLI counts a statement with such a part as a data statement.

Breaking: the flow contract of a statement (ADR 0054 Decision 2). A statement gives one or more consecutive flows; every column they read is the state before the statement, and two writing flows of one statement with the same target (an absent target counts as every table) get `Opaque` rows and values, unless they have the same `disjointGroup`, a new optional field of `DataFlow` that the dialect sets for the actions of one `MERGE`. `statementGroups` applies this rule and is what composition, classification, the checks and the cost preview read.
