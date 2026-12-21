---
"@uncutsql/duckdb": major
---

`fromDatabaseSchema` and lowering refuse the core lists that DuckDB does not model, operators, operator families, casts, conversions, languages, transforms, access methods, text search objects, foreign data, publications, subscriptions and security labels, with `UnsupportedOperator`, `UnsupportedOperatorFamily`, `UnsupportedCast`, `UnsupportedConversion`, `UnsupportedLanguage`, `UnsupportedTransform`, `UnsupportedAccessMethod`, `UnsupportedTextSearch`, `UnsupportedForeignData`, `UnsupportedPublication`, `UnsupportedSubscription` and `UnsupportedSecurityLabel`.

Breaking: `MigrationDiagnosticCode` gains those codes. Breaking for exhaustive consumers.
