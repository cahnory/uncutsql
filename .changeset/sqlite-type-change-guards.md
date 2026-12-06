---
"@uncutsql/sqlite": major
"@uncutsql/d1": major
"@uncutsql/libsql": major
---

Apply reviewed type-change guards and fallback literals when rebuilding tables. Retyping a column that can hold BLOB values to TEXT affinity is refused.
