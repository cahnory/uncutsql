---
"@uncutsql/postgresql-driver": major
---

Invalid indexes in managed schemas, left by a failed or interrupted concurrent build or drop, are refused by name.

Runs are serialized by a session-level advisory lock held for the whole run: a second run fails after `lock_timeout` (five seconds without one).

Migrations with statements after `COMMIT` (indexes declared `CONCURRENTLY`) are applied and rolled back: each statement after the transaction runs on its own, a failure leaves the migration partly applied with its progress in the new `public.__uncutsql_progress` table, and the next `apply` (or `down`) cleans up the invalid index and resumes. Older drivers refuse a database that has this table.
