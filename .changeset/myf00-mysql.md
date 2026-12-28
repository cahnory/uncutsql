---
"@uncutsql/mysql": minor
"@uncutsql/mysql-driver": minor
---

MySQL projects can manage databases with `managedSchemas`. A managed database that no schema file creates is reported, and a reference to a database the project does not manage is checked against the declared external tables.

`DECLARE EXTERNAL TABLE` declares a table the project uses but does not create. The dialect reports the external tables each migration relies on. Before a migration runs, `apply` and `rollback` check every external table the run relies on against the live server and stop before a statement that relies on a table that differs from its declaration.

Schema files load in dependency order, as the dialect declares its dependencies.

MySQL migrations take part in `rebase`: the dialect edits and carries their statements.

The language service analyzes and completes MySQL schema files, including a `.down.sql` in a project with external tables.

`CHAR` and `VARCHAR` columns carry their maximum length in code points.

`generate` refuses a foreign key whose columns differ in size, sign, character set or collation from the referenced column (`IncompatibleForeignKey`).
