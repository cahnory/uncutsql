---
"@uncutsql/sqlite": minor
---

`CREATE TABLE … AS SELECT` replays instead of being refused with `NotModelledYet`: the new table gets the typed columns of its query, and `INSERT`, `UPDATE` and `DELETE` on it get data flows. A query whose columns are not known yet is still refused, naming the construct.
