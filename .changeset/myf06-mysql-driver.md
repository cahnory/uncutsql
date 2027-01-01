---
"@uncutsql/mysql-driver": minor
---

Migrations may hold `INSERT`, `UPDATE`, `DELETE` and `TRUNCATE`. Consecutive `INSERT`, `UPDATE` and `DELETE` statements run in one transaction with the recorded progress, so a failed group is rolled back and resumed as a whole.
