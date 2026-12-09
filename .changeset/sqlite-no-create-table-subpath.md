---
"@uncutsql/sqlite": major
---

The `@uncutsql/sqlite/create-table` subpath is removed: import the same names from `@uncutsql/sqlite`.

`SqliteLexical`, `ColumnWithLabel` and `SubqueryRules`, which exported rules and member records use, are now exported, so a consumer's declaration emit can name them.
