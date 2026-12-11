---
"@uncutsql/sqlite-driver": minor
---

Migrations may use `SAVEPOINT`, `RELEASE` and `ROLLBACK TO` inside their transaction. A migration that contains `VACUUM` is refused before anything runs, since SQLite cannot run it inside a transaction. The script splitter is exported as `splitScript`.
