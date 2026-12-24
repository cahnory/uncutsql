---
"@uncutsql/core": major
---

`DatabaseSchema` gains the lists `privileges` (the access list of each object whose list is not the default) and `defaultPrivileges`, absent when empty, and `environment`, the cluster state of replay, which `diffDatabases`, procedures and canonical models never read. `DatabaseExternals` gains `roles`, `databases` and `tablespaces`, reported by `changedExternals`. `diffDatabases` compares both lists, pairing privileges across renames, and the migration procedures are `SetPrivileges` and `SetDefaultPrivileges`. `checkManagedScope` reports `UnmanagedClusterObject` for each change of a role, database, tablespace or server setting that the schema files make, with or without a list of managed schemas. `privilegesKey`, `privilegeObjects`, `defaultPrivilegesKey` and `declaresDefaultPrivileges` are exported.

Breaking: `DatabaseDiff["changes"]`, `MigrationProcedure` and `ExternalChange` (kinds `role`, `database`, `tablespace`) gain the variants above, and the decoder accepts the keys `privileges`, `defaultPrivileges`, `environment`, `roles`, `databases` and `tablespaces`. Breaking for exhaustive consumers.
