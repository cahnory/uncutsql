---
"@uncutsql/sqlite": minor
---

A migration that answers `migrate` to a removed table or column, or to a retyped column, is laid out as expand, fill and contract. When the new schema reuses the old name, the old object is renamed to `__uncutsql_old_<name>` first, and the fill reads it. A down mirrors the answers and re-creates what up removed, empty. A migrated type change of a column in a non-`STRICT` table is mirrored back by its down too.
