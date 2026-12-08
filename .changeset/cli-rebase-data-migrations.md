---
"@uncutsql/cli": minor
---

`rebase` handles migrations that change data:

- On SQLite and PostgreSQL, `regenerate` carries the data statements you wrote in the migrations it replaces, between the expand and contract parts of the new migration. Other dialects refuse `regenerate` over data statements: `skip` them first.
- `uncutsql.rebase.json` gets new decisions: `Concurrent` (the target's data statements wrote what yours writes or reads), `Overlap` (your statement and a generated one do the same step: `keep_carried` or `keep_regenerated`) and `Analysis` (your statement would be judged differently, or no longer applies).
- Migrations that rebase keeps are checked in place, with `Concurrent` and `Analysis` decisions.
- `finalize` regenerates a stale draft that holds data statements the same way, and keeps the draft when it cannot.
- On PostgreSQL, an edited conversion of a column whose type change the new migration answers `migrate` is refused: rewrite it as a fill.
