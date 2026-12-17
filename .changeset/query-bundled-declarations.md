---
"@uncutsql/query": patch
---

The published type declarations compile again: three types read a renamed type of the bundle instead of their own (`ColumnTs`, the params of a nested create, and paths through a relation, which were typed against any relation instead of the one walked).
