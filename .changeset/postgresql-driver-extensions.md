---
"@uncutsql/postgresql-driver": major
---

Extensions are introspected: extensions, and the types, methods and operator classes they provide, are read from a live database. The catalog fingerprint has a new `extensions` entry, so a changed extension shows as drift. History rows written before this release decode as no extensions. Before a migration runs, `apply` checks that each managed extension is available on the server and that each external extension matches its declaration; a mismatch is now refused, which is breaking. The script keywords `CREATE EXTENSION`, `ALTER EXTENSION` and `DROP EXTENSION` are supported.

Upgrade `@uncutsql/postgresql-driver` before migrations that use extensions, since older drivers refuse them.
