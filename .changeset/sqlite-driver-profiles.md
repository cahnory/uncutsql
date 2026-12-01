---
"@uncutsql/sqlite-driver": minor
---

`sqliteExecutor(profile)` runs the SQLite migration protocol (apply, rollback, checkpoint, adopt, extract and compact) over another SQLite-compatible library or engine; `executor` is `sqliteExecutor(nodeSqliteProfile)`. `extract` now waits up to 5 seconds for a locked database, like the other commands, instead of failing at once.
