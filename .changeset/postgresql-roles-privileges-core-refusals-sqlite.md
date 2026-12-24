---
"@uncutsql/sqlite": patch
---

`fromDatabaseSchema` refuses the core state that SQLite does not model, external roles, databases and tablespaces, cluster state, privileges and default privileges, with `EncodeError`. Lowering refuses privileges and default privileges the same way.
