---
"@uncutsql/cli": major
"@uncutsql/core": major
"@uncutsql/sqlite-driver": major
"@uncutsql/postgresql-driver": major
"@uncutsql/mysql-driver": major
"@uncutsql/mariadb-driver": major
"@uncutsql/duckdb-driver": major
"@uncutsql/d1-driver": major
"@uncutsql/libsql-driver": major
---

Migrations are now two files: `NNNNNN.up.sql` holds the up SQL and `NNNNNN.down.sql` holds the down SQL, without the `-- | ` prefixes. A compacted baseline is a pair too: `baseline-NNNNNN.up.sql` and `baseline-NNNNNN.down.sql`. A migration with only one of its files, or a file with no migration, is an error. The down file of a migration that cannot be rolled back holds `-- uncutsql-down unavailable: <reason>`.

Each migration has one checksum over both of its files, so editing a down file is detected like editing an up file. The lock file is `formatVersion` 3, and the migration chain header and the database history store the pair checksum. Single-file migrations are no longer read.

`@uncutsql/core`: `MigrationSource.down` is required: `{ sql }` for executable down SQL, or `{ reason, text }`, where `text` is the complete unavailable down file. `migrationRun` no longer takes a digest function. It exports the pair checksum, `hashMigrationPair(up, down)`.

Drivers: `compact` returns the baseline up SQL only, and the CLI writes the baseline down file.

`@uncutsql/cli`: `check` skips standalone `.down.sql` files. `hashMigration` is removed; use `hashMigrationPair(up, down)`, re-exported from `@uncutsql/core`.
