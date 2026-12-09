---
"@uncutsql/core": major
---

Failures come back through Effect instead of being thrown:

- `MapperPlugin.describe` and `DynamicMapperPlugin.describe` return a `Result` of the subject description (or `undefined`). Mapper plugins return `Result.fail(…)` instead of throwing; a failure or a value that is not a `Result` is reported as `description-failed` or `invalid-description`.
- `prepareStatementDecisions` returns an `Effect` that fails with `StatementDecisionError` instead of throwing it.
