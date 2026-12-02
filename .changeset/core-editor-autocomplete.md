---
"@uncutsql/core": minor
---

Language services can offer completion. The new optional `complete(source, offset)` method reports the names expected at the cursor, typed with `SchemaCompletion` and `SchemaCandidate`. Declarations gain `kind`, `text` and `qualifiedText`, and the `completionCandidates` helper builds the candidates from them. Services that do not implement `complete` behave as before.
