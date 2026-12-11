---
"@uncutsql/postgresql-driver": minor
---

Migration scripts accept queries before `COMMIT`: `SELECT`, `VALUES`, `TABLE` and a `WITH` that only reads. `SELECT … INTO` and a data-modifying `WITH` are still refused.
