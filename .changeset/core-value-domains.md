---
"@uncutsql/core": minor
---

Data flows can state value domains:

- `domainOf` and `fitsInto`, with the types `ValueDomain`, `ColumnDomain` and `FitOutcome`, are exported.
- `Literal` and `Convert` values gain `domain`, `DataFlow` gains `domains`, and the `text` variant of `SemanticValueDomain` gains `maxLength`.
- The scalar and `text` variants of `SemanticValueDomain` gain a `class` label, the scalar ones also `fractionalDigits`, and `ColumnDomain.values` is a list of domains or `"anything"`.
- `checkDataFlows` refuses (`NeverFits`) a write of a value that can never fit its column, and (`AlteredLiteral`) a literal the dialect says the column would store altered.
- A write of only `NULL` into a `NOT NULL` column that may write no row is not refused: the cost preview says it succeeds only then.

An overwrite needs no answer whenever its condition can only be true for NULL or the column's default, including through `OR`, `NOT` and nested `AND`.
