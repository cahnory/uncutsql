---
"@uncutsql/postgresql-driver": minor
---

`apply` and `down` now wait for the migration lock until the run holding it releases it, instead of failing after 5 s with "retry when it has finished". The first time they wait, they say on stderr which database they are waiting for, or call `ExecutionOptions.onLockWait` when it is given. The target's `lock_timeout` no longer bounds this wait, but still bounds table-lock waits. `adopt` is unchanged.
