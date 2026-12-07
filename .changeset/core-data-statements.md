---
"@uncutsql/core": minor
---

Contracts for data statements in migrations: `Dialect.toDatabaseSchema` takes an `onDataStatement` option that reports each statement's `DataStatementUse` (read and write sets, overwritten columns, canonical print), and `dataStatementKeys`, `statementQuestions`, `prepareStatementDecisions`, `mergeStatementDecisions`, `resolveStatementDecisions` and `statementDecisionsRecord` turn them into finalize's questions and answers. `LanguageService.analyze` and `complete` take an optional `SchemaContext` of documents that run before the analyzed one.
