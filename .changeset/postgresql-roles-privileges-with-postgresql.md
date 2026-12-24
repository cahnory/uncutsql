---
"@uncutsql/postgresql": major
---

PostgreSQL roles, owners and privileges parse and are modelled: `GRANT` and `REVOKE` on every target and of role membership, `ALTER DEFAULT PRIVILEGES`, roles, databases, tablespaces, `ALTER SYSTEM`, `REASSIGN OWNED`, `DROP OWNED` and role switches (`SET ROLE`, `SET SESSION AUTHORIZATION`). `DECLARE EXTERNAL ROLE | DATABASE | TABLESPACE` declares what each environment provides. Each statement has its class and its effect in replay, and `DROP OWNED` in the data-flow model; large object statements are refused with `OpaqueStatement`. Forms PostgreSQL refuses are refused with its message. `diff` and `generate` write owners, `GRANT`, `REVOKE` and `ALTER DEFAULT PRIVILEGES`; they never create, alter or drop a role, a database or a tablespace. Generated migrations of schemas that use none of the new forms are unchanged.

Breaking: the AST gains `GrantRole`, `RevokeRole`, `GrantPrivileges`, `RevokePrivileges`, `AlterDefaultPrivileges`, `CreateRole`, `AlterRole`, `AlterRoleRename`, `AlterRoleSetting`, `AlterGroupMembers`, `DropRole`, `CreateDatabase`, `AlterDatabase`, `AlterDatabaseRename`, `AlterDatabaseOwner`, `AlterDatabaseTablespace`, `AlterDatabaseRefreshCollationVersion`, `AlterDatabaseSetting`, `DropDatabase`, `CreateTablespace`, `AlterTablespaceRename`, `AlterTablespaceOwner`, `AlterTablespaceOptions`, `DropTablespace`, `AlterSystem`, `ReassignOwned`, `DropOwned`, `SetRole`, `SetSessionAuthorization`, `ResetRole`, `ResetSessionAuthorization`, `AlterLargeObject`, `DeclareExternalRole`, `DeclareExternalDatabase` and `DeclareExternalTablespace`. The `Grant` element of `CREATE SCHEMA` is replaced by `GrantPrivileges`, and `privileges` and the privilege target have new shapes. `MigrationOperation` gains `GrantPrivileges`, `RevokePrivileges` and `AlterDefaultPrivileges`.

Breaking: `toDatabaseSchema` and `fromDatabaseSchema` use the core lists `privileges` and `defaultPrivileges`, the cluster state `environment` and the externals `roles`, `databases` and `tablespaces`, written `DECLARE EXTERNAL ROLE | DATABASE | TABLESPACE` (see `@uncutsql/core`).

Breaking: role and tablespace names are checked. A role that is not predefined, declared external or created by the files is `UndeclaredRole`, and a tablespace other than `pg_default` that is not declared external or created is `UndeclaredTablespace`, instead of being recorded as written: add `DECLARE EXTERNAL ROLE name` or `DECLARE EXTERNAL TABLESPACE name`. `pg_global` is refused for a relation.

Breaking: owners and privileges are part of `diff`, `generate` and the canonical model, and so of drift. `DROP ROLE` is refused while objects, privileges, default privileges, policies or user mappings depend on the role. The elements of `CREATE SCHEMA … AUTHORIZATION r` record `r` as their owner. A partition that writes no `TABLESPACE` takes its parent's.

Breaking: statements about roles, databases, tablespaces and server settings are modelled in replay, and a schema file that holds one is refused with `UnmanagedClusterObject`: write it in a migration. Statements on large objects, and `CREATE SCHEMA AUTHORIZATION CURRENT_USER` (or `CURRENT_ROLE`, `SESSION_USER`) without a name outside a role switch, are `OpaqueStatement`.

Breaking: the other new diagnostic codes are `DuplicateRole`, `UndeclaredDatabase`, `DuplicateDatabase`, `DuplicateTablespace`, `UndeclaredParameter` and `ExternalObjectPrivilege`.

Breaking: messages change. `FunctionRecreated` ends "its owner and privileges are written again as the schema files declare them", the `Expected …` lists name the new statements, the command tag of an object privilege statement is `GRANT` or `REVOKE` (was `GRANT PRIVILEGES`), and a real storage parameter of `nan` is refused.
