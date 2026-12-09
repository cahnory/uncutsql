---
"@uncutsql/postgresql-driver": minor
---

- `apply` and `down` run `INSERT`, `UPDATE`, `DELETE` and `TRUNCATE` inside the migration's transaction.
- `compact` writes the rows the migrations leave into the baseline, and restarts each sequence at its next value. It fails on an exhausted sequence, or a `CYCLE` sequence at its bound, instead of on any sequence advanced with `nextval`.
