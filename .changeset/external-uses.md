---
"@uncutsql/core": minor
"@uncutsql/postgresql": minor
---

`Dialect.toDatabaseSchema` accepts `options.onExternalUse`, which reports what references resolved against externals when `Dialect.supportsExternals` is true (PostgreSQL). `MigrationSource` and its down SQL accept `externals`, what that SQL relies on.
