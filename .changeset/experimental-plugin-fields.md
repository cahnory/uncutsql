---
"@uncutsql/core": minor
---

`Dialect` and `MigrationExecutor` accept an optional `experimental` flag, and `MigrationExecutor` an optional `name`, required when `experimental` is set. A plugin that sets the flag is loaded by the CLI only once the project accepts it by name (`experimentalDialect` or `experimentalDriver`). Existing plugins are unaffected.
