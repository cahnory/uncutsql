---
"@uncutsql/postgresql-driver": minor
---

`apply` and rollback check external objects before running anything, and report which migrations need each incompatible part. A rollback now fails when an external of its `down.externals` is incompatible.
