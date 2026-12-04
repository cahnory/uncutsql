---
"@uncutsql/mysql": major
"@uncutsql/mariadb": major
---

Schema files accept `ALTER DATABASE`, `DROP DATABASE`, `DROP TABLE`, `DROP VIEW`, `RENAME TABLE` and the column, key and constraint actions of `ALTER TABLE`, applied in order; MariaDB also accepts `ALTER TABLE … DROP CONSTRAINT` for a table `CHECK`. This covers what `uncutsql generate` writes. Other statements are not supported yet.

Breaking: the `Statement`, grammar and member types gain members, `ModelProfile` has new required fields, and some error messages changed.
