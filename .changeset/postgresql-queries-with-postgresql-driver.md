---
"@uncutsql/postgresql-driver": minor
---

Migration scripts accept, before `COMMIT`, every query and data statement form the PostgreSQL dialect parses: queries, `SELECT … INTO`, data-modifying `WITH`, `RETURNING`, `MERGE` and every `TRUNCATE` form.
