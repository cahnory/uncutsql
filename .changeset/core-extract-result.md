---
"@uncutsql/core": major
---

`MigrationExecutor.extract` takes optional `ExtractOptions` (`managedSchemas`) and returns an `ExtractResult` (`parts`, `omitted`, optional `notes`) instead of an array of parts. Code that implements or calls `extract` must be updated. `formatExtractOmissions` renders omissions as diagnostic lines.
