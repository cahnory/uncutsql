---
"@uncutsql/cli": minor
---

Data migrations are accepted for every dialect with `supportsDataStatements`, experimental or not: MySQL and libSQL now `finalize` drafts holding data statements. A third-party dialect must set `supportsDataStatements` to keep them.
