---
"@uncutsql/core": minor
---

`diffStructures` compares two schema models after a dialect's optional `Dialect.normalizeSchema`. `DiffDiagnostic` has optional `statement` and `document` indexes to locate a failing statement; no dialect sets them yet.
