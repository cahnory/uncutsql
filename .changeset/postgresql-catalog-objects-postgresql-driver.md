---
"@uncutsql/postgresql-driver": major
---

The driver reads and applies the catalog objects of `@uncutsql/postgresql`: operators, operator families and classes, casts, conversions, languages, transforms, access methods, text search objects, foreign data wrappers, servers, user mappings, foreign tables, publications, subscriptions and security labels, with their comments. `inspect` and `extract` read the new kinds, a table's non-heap access method and foreign tables. The migration allowlist accepts every form the dialect parses, including `SECURITY LABEL ON PROCEDURAL LANGUAGE` and the `COMMENT ON` kinds `generate` writes, in the migration transaction. It refuses the subscription forms PostgreSQL does not run in a transaction block, before running them: `CREATE SUBSCRIPTION` that creates a slot, `ALTER SUBSCRIPTION … REFRESH PUBLICATION`, `SET`, `ADD` and `DROP PUBLICATION` without `refresh = false`, `SET (failover)` and `SET (two_phase = false)`, and every `DROP SUBSCRIPTION`. `IMPORT FOREIGN SCHEMA` is refused by replay, and so are comments and security labels on shared objects (databases, roles, tablespaces, large objects).

Breaking: older drivers refuse the scripts that use the new allowlist entries.

Breaking: `CREATE SUBSCRIPTION` that creates a slot, `ALTER SUBSCRIPTION … REFRESH PUBLICATION`, `SET | ADD | DROP PUBLICATION` without `refresh = false`, `SET (failover)`, `SET (two_phase = false)` and every `DROP SUBSCRIPTION` are refused in a migration, naming the statement.

Breaking: the catalog fingerprint has new keys for these kinds (including `accessMethods` and `method` on `relations`). History rows written before them differ from the new fingerprint where the keys apply.

Breaking: publications, subscriptions, foreign data wrappers, servers, user mappings, languages, access methods, casts and transforms are database-wide. Every one in the database that no extension owns and that is not built in is now compared and reported as drift, including one another tool created, so `apply` fails on a database that holds one. Reading a database with a subscription needs a superuser role, because `subconninfo` is unreadable otherwise. Remedy, for a database without UncutSQL history: declare the object in the schema files and adopt the database. For a database with history, which `adopt` refuses: drop the object, or drop it and declare it so that the next migration creates it again.
