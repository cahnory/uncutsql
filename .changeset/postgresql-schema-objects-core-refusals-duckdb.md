---
"@uncutsql/duckdb": major
---

`fromDatabaseSchema` and lowering refuse the core lists that DuckDB does not model, rules, policies, event triggers and statistics, with `UnsupportedRule`, `UnsupportedPolicy`, `UnsupportedEventTrigger` and `UnsupportedStatistics`.

Breaking: `MigrationDiagnosticCode` gains those four codes. Breaking for exhaustive consumers.
