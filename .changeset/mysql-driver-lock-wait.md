---
"@uncutsql/mysql-driver": major
"@uncutsql/mariadb-driver": minor
---

`apply` and `rollback` now wait for the migration lock until the run holding it releases it, instead of failing after 5 s with "retry when it has finished". The first time they wait, they say on stderr which database they are waiting for, or call `ExecutionOptions.onLockWait` when it is given. Table-lock waits (`lock_wait_timeout`) keep their bound.

Breaking: a hand-written `MysqlDriverProfile` must now provide `lock` (`MysqlLockRules`, exported from `@uncutsql/mysql-driver`).
