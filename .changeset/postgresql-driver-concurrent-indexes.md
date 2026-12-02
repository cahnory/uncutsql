---
"@uncutsql/postgresql-driver": major
---

Invalid indexes in managed schemas, left by a failed or interrupted concurrent build or drop, are refused by name.

Runs are serialized by a session-level advisory lock held for the whole run: a second run fails after `lock_timeout` (five seconds without one).

Migrations with statements after `COMMIT` are validated and still refused.
