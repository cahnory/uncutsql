---
"@uncutsql/cli": patch
---

Schema files that change a role, a database, a tablespace or a server setting are refused with `UnmanagedClusterObject`, also without `managedSchemas`. External roles, databases and tablespaces are passed to `apply`, and the `generate` confirmation names them, for example `new role app_owner`.
