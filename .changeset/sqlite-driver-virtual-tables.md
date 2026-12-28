---
"@uncutsql/sqlite-driver": major
---

**Breaking:** The driver applies, adopts, extracts and compacts databases with virtual tables, and leaves their shadow tables out of the model.

Breaking: a migration with `ATTACH` or `DETACH`, or with a virtual table module the connection lacks, is refused before any of its statements runs, with new messages: `statement <n>: UncutSQL checks the migration but does not run attached databases` and ``statement <n>: UncutSQL checks the migration but this connection has no module `<name>` ``.
