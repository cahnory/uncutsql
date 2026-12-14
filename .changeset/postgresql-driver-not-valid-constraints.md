---
"@uncutsql/postgresql-driver": minor
---

Reading a live database no longer refuses `NOT VALID` and `NOT ENFORCED` check and foreign key constraints: they are read as `notValid` and `notEnforced`, so `drift` and `extract` accept them.

A `NOT NULL` constraint that is `NOT VALID` or `NO INHERIT` is read as `notValid` and `noInherit` too, so `apply` and `adopt` verify after a migration that writes them, `drift` reports no false difference, and `extract` no longer writes a valid, inheritable `NOT NULL` for them.
