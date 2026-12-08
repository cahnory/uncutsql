---
"@uncutsql/core": minor
---

Data flows can state value domains:

- `domainOf` and `fitsInto`, with the types `ValueDomain`, `ColumnDomain` and `FitOutcome`, are exported.
- `Literal` and `Convert` values gain `domain`, `DataFlow` gains `domains`, and the `text` variant of `SemanticValueDomain` gains `maxLength`.
- `checkDataFlows` refuses (`NeverFits`) a write of a value that can never fit its column.

An overwrite needs no answer whenever its condition can only be true for NULL or the column's default, including through `OR`, `NOT` and nested `AND`.
