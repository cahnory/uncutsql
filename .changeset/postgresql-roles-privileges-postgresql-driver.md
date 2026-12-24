---
"@uncutsql/postgresql-driver": major
---

The driver reads and applies the roles, owners and privileges of `@uncutsql/postgresql`. The migration allowlist accepts role and membership statements, `GRANT`, `REVOKE`, `ALTER DEFAULT PRIVILEGES`, `ALTER DATABASE` except `SET TABLESPACE`, `ALTER TABLESPACE`, `REASSIGN OWNED`, `DROP OWNED`, and `COMMENT ON` and `SECURITY LABEL ON` roles, databases and tablespaces. `apply` checks that each declared external role, database and tablespace exists. `inspect` and `extract` read owners, privileges, default privileges and the tablespaces of tables and indexes; `extract` writes them, with `DECLARE EXTERNAL ROLE` and `DECLARE EXTERNAL TABLESPACE`, and `adopt` compares them. Replay, in `adopt` and `compact`, creates a stand-in for each external role that the replay server lacks.

Breaking: older drivers refuse the scripts that use the new allowlist entries.

Breaking: `CREATE DATABASE`, `DROP DATABASE`, `ALTER DATABASE … SET TABLESPACE`, `CREATE TABLESPACE` and `DROP TABLESPACE` are refused in a migration before anything runs, because PostgreSQL does not run them in a transaction block; so is `ALTER SYSTEM`, which also changes the server for every database. `SET ROLE`, `RESET ROLE`, `SET SESSION AUTHORIZATION` and `RESET SESSION AUTHORIZATION` are refused, because a migration runs as one role.

Breaking: owners, privileges, default privileges and tablespaces are compared and fingerprinted, so a database with such state that the schema files do not declare now shows drift. Declare it in the schema files, or run `extract` and then `adopt`. The catalog fingerprint has new keys (`owners`, `privileges`, `defaultPrivileges`, and `tablespace` on `relations` and `indexes`), and history rows written before differ where they apply. `HeldObjects` gains `builtins` and `defaultPrivileges`.

Breaking: `extract` writes `OWNER TO`, `GRANT`, `REVOKE`, `ALTER DEFAULT PRIVILEGES`, `TABLESPACE` and the external declarations, and omits privileges granted by a role other than the object's owner. `adopt` fails where owners or privileges differ from the replayed migrations.

Breaking: `compact` refuses a range of migrations that changes a role, a database, a tablespace or a server setting. `adopt` and `compact` refuse an external tablespace or database that the replay server lacks, and a supplied replay database that holds privileges, default privileges or an owner of `public`.
