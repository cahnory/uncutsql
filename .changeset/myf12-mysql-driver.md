---
"@uncutsql/mysql-driver": minor
---

Adds `adopt` and `compact`, which replay migrations in a temporary or supplied database. The driver profile has an optional `replay` member; a driver without it has neither operation. `apply` on a nonempty database without history now points to `adopt`.
