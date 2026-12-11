---
"@uncutsql/postgresql": minor
---

Queries and data statements parse and are modelled: `SELECT`, `VALUES`, `TABLE` and set operations; `INSERT`, `UPDATE`, `DELETE`, `MERGE` and `TRUNCATE` with `WITH` and `RETURNING`; writes to views that PostgreSQL treats as automatically updatable; `CREATE TABLE … AS` and `SELECT … INTO`, whose untyped columns ask for a cast. `UPDATE` and `DELETE … WHERE CURRENT OF` and `CREATE TABLE … AS EXECUTE` parse and are refused as not supported yet.

Data-modifying `WITH` (`INSERT`, `UPDATE`, `DELETE`, `MERGE` in a CTE) is modelled: each CTE gives its own data flows on the statement's snapshot, and its `RETURNING` carries the written values. PostgreSQL's placement refusals (views, nested `WITH`, a CTE read without `RETURNING`, recursion) are parse errors with its messages.
