---
"@uncutsql/generator-effect": minor
"@uncutsql/generator-kysely": minor
"@uncutsql/generator-query": minor
"@uncutsql/generator-zod": minor
"@uncutsql/query": minor
---

SQLite virtual tables of known modules are typed as tables, read-only modules as read-only ones; the generators take application contract version 5. A query may name a hidden column such as `rowid` or `rank`, which is in no whole row (`GraphColumn.hidden`). Output for schemas without virtual tables is unchanged.
