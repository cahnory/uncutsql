---
"@uncutsql/cli": minor
---

`generate`, `rebase` and the other migration commands handle SQLite virtual tables: the data question of a dropped or recreated one may be answered `copy` or `rebuild` where the module allows it. `decisions.schema.json` accepts these files.
