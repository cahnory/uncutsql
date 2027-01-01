---
"@uncutsql/core": minor
---

`Dialect.supportsDataStatements` states that a dialect runs data migrations. Without it, data migrations are refused, whether or not the dialect has `toDataFlow`.
