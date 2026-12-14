---
"@uncutsql/sqlite": patch
---

`CREATE TABLE … AS SELECT` names a repeated column that ends or starts with a colon as SQLite does: `a:` and `:5` lose that suffix before the `:N` one is added.
