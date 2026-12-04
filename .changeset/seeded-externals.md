---
"@uncutsql/core": minor
"@uncutsql/postgresql": minor
---

`Dialect.toDatabaseSchema` accepts `options.externals`, which seeds the structure with externals declared elsewhere when `Dialect.supportsExternals` is true (PostgreSQL). `changedExternals` lists the externals that are new or changed between two sets.
