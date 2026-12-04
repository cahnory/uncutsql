---
"@uncutsql/core": minor
---

`ExecutionOptions.onLockWait` lets a driver report that it is waiting for the migration lock. `MigrationExecutor.checkpoint`, `apply` and `rollback` take the options as a last optional parameter.
