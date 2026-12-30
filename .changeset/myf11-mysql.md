---
"@uncutsql/mysql": minor
"@uncutsql/mysql-driver": minor
---

Adds `extract` to the driver, which writes the schema of an existing database, declares the external tables it reads and lists what it cannot write. The dialect exports `restoreDefinitions`, `schemaParts` and `foreignKeyNeedsIndex`. The driver profile has an optional `extract` member; a driver without it has no `extract`.
