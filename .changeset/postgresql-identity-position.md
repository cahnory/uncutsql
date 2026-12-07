---
"@uncutsql/postgresql": minor
"@uncutsql/postgresql-driver": minor
---

- Migrations accept `ALTER SEQUENCE … RENAME TO` on an identity column's sequence, which the migration must drop (with the column or the identity) before it ends.
- Migrations accept `SELECT setval('sequence', last_value, is_called) FROM sequence`, which copies a sequence position. It is the only accepted top-level `SELECT`, and `apply` and `down` run it inside the transaction.
