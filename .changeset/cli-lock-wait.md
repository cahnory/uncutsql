---
"@uncutsql/cli": minor
---

`apply`, `up` and `down` print on stderr, once, that the driver is waiting for the migration lock, when the driver reports it; `applyGenerated` takes `options.onLockWait`. They no longer hold the migration directory lock while reading the database checkpoint, so `generate` is not blocked meanwhile.
