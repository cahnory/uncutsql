---
"@uncutsql/typescript": major
---

Mappers describe their output for the editor: `describe` renders the select, insert and update types of a column, or the row type of a table, so a hover shows the type the mapper gives. `TypeScriptColumn.notes` lists the sources of a column's non-null representation, and `renderValueTypes` is exported so that generators and `describe` print the same types.

**Breaking.** `ResolvedTypeScriptProfile` gains the required `resolveValueType`, which returns a representation with its source.
