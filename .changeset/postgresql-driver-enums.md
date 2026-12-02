---
"@uncutsql/postgresql-driver": major
---

Enums are introspected: columns, function arguments and function results that use an enum are read instead of refused. The catalog fingerprint has a new `enums` entry (the labels of each managed enum), so a label added by hand shows as drift. History rows written before this release report no enum drift. A first migration on a `public` schema that holds only an enum is refused as a nonempty database. External enums are checked at apply: the schema, name and exact labels must match the declaration.

Upgrade `@uncutsql/postgresql-driver` before the `@uncutsql/postgresql` migrations that create or change enums, since older drivers refuse them.
