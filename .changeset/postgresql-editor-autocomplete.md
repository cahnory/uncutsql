---
"@uncutsql/postgresql": minor
---

Completion of table and column names in the editor at `REFERENCES`, key lists, `CREATE INDEX` and `ALTER TABLE`. Tables outside `public`, external ones included, are inserted schema-qualified (`app.orders`), and typing a schema name (`app.`) suggests only that schema's tables.
