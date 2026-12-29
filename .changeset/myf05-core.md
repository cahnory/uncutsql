---
"@uncutsql/core": minor
---

Data flows can state that a read takes the value an earlier assignment of the same statement wrote (`ValueExpression.Column.version`), and composition, the overwrite check and the domain lookup read it that way. `composeFlows`, with its `NetFlow` and `NetTable` types, is exported again.
