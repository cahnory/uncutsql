---
"@uncutsql/postgresql-driver": minor
---

**Breaking message change:** when the PostgreSQL catalog differs from the last applied migration, `apply` and `down` now list each missing, unexpected or changed object, with the changed attributes, instead of the names of the differing catalog entries.
