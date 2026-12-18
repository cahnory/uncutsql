---
"@uncutsql/query": minor
---

What a fragment written apart gives and takes, without a definition that reads it: `RowOfSelect<typeof db, "users", typeof fields>` gives the row of a `select`, `RowOfTable<typeof db, "users">` a row with all the table's columns, and `ParamsOfSelect`, `ParamsOfWhere`, `ParamsOfValues` and `ParamsOfSet` the params of a fragment, the same as the definition that reads it would have. See "Fragments" in the grammar.
