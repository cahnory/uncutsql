---
"@uncutsql/postgresql": major
---

PostgreSQL extensions are supported. `CREATE EXTENSION [IF NOT EXISTS] name [SCHEMA s] [VERSION v]` declares a managed extension, and `DECLARE EXTERNAL EXTENSION` declares one that another tool installs. A declared extension makes its types, functions, index access methods and operator classes usable. The catalog covers the initial extensions only, and another name is `UnknownExtension`. Migrations create, update and drop managed extensions and never touch external ones. Diagnostics: `UnknownExtension`, `UndeclaredType`, `UndeclaredIndexMethod` and `UndeclaredOperatorClass`.

Breaking: an index whose default operator class comes from an extension now needs that extension declared, otherwise it reports `UndeclaredOperatorClass`. The script format now includes `CREATE EXTENSION`, `ALTER EXTENSION` and `DROP EXTENSION`, so upgrade `@uncutsql/postgresql-driver` together.
