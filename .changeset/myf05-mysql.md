---
"@uncutsql/mysql": minor
---

MySQL reads single-table `UPDATE … [WHERE …]`, `DELETE FROM … [WHERE …]`, `INSERT INTO … VALUES …` and `TRUNCATE [TABLE]`, reports what each reads and writes, and gives the data flows of every statement, with `UPDATE` assignments read from left to right. An `INSERT` into a table with a `CHECK` is not modeled yet.
