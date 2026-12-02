---
"@uncutsql/postgresql": major
---

Schema files accept `CREATE [UNIQUE] INDEX CONCURRENTLY`, and migrations create and drop such indexes with `CONCURRENTLY` after their transaction.

The script format gains statements after `COMMIT`, which older drivers refuse: upgrade `@uncutsql/postgresql-driver` together, to a release that applies them.
