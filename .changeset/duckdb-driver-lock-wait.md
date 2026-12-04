---
"@uncutsql/duckdb-driver": minor
---

`checkpoint`, `apply` and `rollback` now wait for the database file lock with no deadline, instead of failing after 5 s with "retry when it has finished". They report the wait once, on stderr or through `ExecutionOptions.onLockWait` when it is given. Any other failure to open the file still fails at once.
