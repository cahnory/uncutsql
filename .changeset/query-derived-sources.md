---
"@uncutsql/query": minor
---

A node's `from` takes a node: derived sources. An aggregate of aggregates, a correlated source (`..` reads the row around it) and a source of a source are read in one statement on SQLite and PostgreSQL. A derived row keeps the keys and relations of its table that it copies unchanged (a plain path to a column, renamed or not): a `where` that fixes a copied key gives one row or `null`, `offset` and `after` work, and the `one` and `many` relations stay reachable; any other is unknown on the row. A source's fields are values: a field that gives a set is refused, and so are `lock` and `onMissing` on a source.

A create takes `from`: one row for each row of a source, in one `INSERT ... SELECT`, at the root and under a `many` relation of one parent row (a link table from a list of tags). `onConflict` takes `set: "nothing"` and needs a source with a key, so the row written does not depend on the database. The params in the `orderBy` of a node are now part of `ParamsOf`.
