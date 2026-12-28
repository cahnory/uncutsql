---
"@uncutsql/mariadb": patch
---

`DECLARE EXTERNAL TABLE` is refused by name, `DECLARE EXTERNAL TABLE is not supported yet by MariaDB`, instead of a generic parse error. MariaDB's behavior is otherwise unchanged.
