---
"@uncutsql/sqlite": major
---

`fromDatabaseSchema` and lowering refuse the core lists that SQLite does not model, rules, policies, event triggers and statistics, with `UnsupportedRule`, `UnsupportedPolicy`, `UnsupportedEventTrigger` and `UnsupportedStatistics`.

Breaking: `MigrationDiagnostic.code` gains those four codes. Breaking for exhaustive consumers.
