---
"@uncutsql/mysql": patch
---

`fromDatabaseSchema` and lowering refuse the core lists that MySQL does not model, privileges and default privileges, with `EncodeError`.
