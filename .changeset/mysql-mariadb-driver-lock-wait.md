---
"@uncutsql/mysql-driver": minor
"@uncutsql/mariadb-driver": minor
---

The migration lock is taken with `GET_LOCK` without a timeout, so a run waits until the lock is released instead of failing after 5 s, and concurrent applies both succeed. A waiting run is reported once through the CLI and applies nothing until it gets the lock. Table-lock waits keep `lock_wait_timeout`.
