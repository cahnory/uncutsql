---
"@uncutsql/postgresql-driver": minor
---

Add `extract` for PostgreSQL: `uncutsql extract` writes the managed schemas of an existing database as schema files, with the external objects they use, and lists the objects it cannot write, and the `NOT NULL` constraint names it does not keep. Fix `apply` refusing a correctly declared external column or function type that an extension provides outside `public`.
