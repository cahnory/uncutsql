---
"@uncutsql/sqlite": major
"@uncutsql/d1": major
"@uncutsql/libsql": major
---

Apply reviewed type-change guards and fallback literals when rebuilding tables. Retyping a column that can hold BLOB values to TEXT affinity is refused.

Lowering reports `UnresolvedTypeChange` when a retype is missing a required answer. It reports `UnsupportedTypeChange` for a retype to TEXT affinity from a column that can hold BLOB values, including columns of non-STRICT tables.
