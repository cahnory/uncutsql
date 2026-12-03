---
"@uncutsql/postgresql-driver": minor
---

Add `adopt` for PostgreSQL: it replays migrations 1 to N in a temporary database (needs `CREATEDB`) or in `--replay-database`, compares the target with the result and writes its history.

**Breaking message changes:** `apply`'s refusal of a nonempty database without migration history now points to `adopt`, and `uncutsql extract` prints its adopt instructions for PostgreSQL.
