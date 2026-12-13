---
"@uncutsql/postgresql-driver": minor
---

Reading a live database no longer refuses `NOT VALID` and `NOT ENFORCED` check and foreign key constraints: they are read as `notValid` and `notEnforced`, so `drift` and `extract` accept them.
