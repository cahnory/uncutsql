---
"@uncutsql/sqlite": major
---

`fromDatabaseSchema` and lowering refuse the core lists that SQLite does not model, operators, operator families, casts, conversions, languages, transforms, access methods, text search objects, foreign data, publications, subscriptions and security labels, with `UnsupportedOperator`, `UnsupportedOperatorFamily`, `UnsupportedCast`, `UnsupportedConversion`, `UnsupportedLanguage`, `UnsupportedTransform`, `UnsupportedAccessMethod`, `UnsupportedTextSearch`, `UnsupportedForeignData`, `UnsupportedPublication`, `UnsupportedSubscription` and `UnsupportedSecurityLabel`.

Breaking: `MigrationDiagnostic.code` gains those codes. Breaking for exhaustive consumers.
