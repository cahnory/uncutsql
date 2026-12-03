---
"@uncutsql/postgresql-driver": minor
---

Add `compact` for PostgreSQL: it replays migrations 1 to N in `--replay-database`, writes one baseline migration of the result and returns it only if replaying the baseline gives the same schema and data.

**Breaking change:** `uncutsql compact` with PostgreSQL no longer fails with "Driver does not support compaction"; it requires `--replay-database` and writes a baseline.
