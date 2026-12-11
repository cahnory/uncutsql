---
"@uncutsql/postgresql": minor
---

Data-modifying `WITH` (`INSERT`, `UPDATE`, `DELETE`, `MERGE` in a CTE) parses and is modelled: each CTE gives its own data flows on the statement's snapshot, and its `RETURNING` carries the written values. PostgreSQL's placement refusals (views, nested `WITH`, a CTE read without `RETURNING`, recursion) are parse errors with its messages.
