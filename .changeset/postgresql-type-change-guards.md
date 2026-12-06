---
"@uncutsql/postgresql": major
---

Replace type conversion warnings with reviewed loss and failure decisions. Generated migrations can guard against rounding and other conversion losses, and use validated fallback literals for failed conversions where PostgreSQL allows them.

The `TypeConversion` warning is no longer emitted for non-enum casts. Lowering reports `UnresolvedTypeChange` for a type change without its loss or failure answers: pass `dialect.typeChange` to `resolveMigrationDecisions`.
