---
"@uncutsql/mysql": minor
---

The language service reads new table and column names, so schema files support rename. Rename is refused when a view, `CHECK`, `DEFAULT`, generated column or functional index expression uses the name.
