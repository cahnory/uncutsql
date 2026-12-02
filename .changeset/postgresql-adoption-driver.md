---
"@uncutsql/postgresql-driver": major
---

Support sequences, functions and external objects, and limit drift detection to the schemas UncutSQL manages.

- Introspection and drift detection read only the managed schemas (`managedSchemas`, by default `public` and the schemas your files create) and ignore objects owned by extensions. Objects in other schemas are no longer reported as drift.
- Every `apply` checks that the external tables and functions your schema declares exist with compatible columns and signatures, even with nothing pending.
- Sequences, `serial` owners, `nextval` defaults and functions are introspected and compared for drift.

Breaking:

- `apply` fails when a declared external object is missing or incompatible.
- Catalog objects UncutSQL does not model yet are now refused by name instead of being ignored.
- `inspectDatabase` and `catalogFingerprint` take the managed schema names.
- The catalog fingerprint gains `sequences` and `functions` entries. Migrations applied with an earlier version lack them, so the first migration after upgrading reports `Database catalog differs from the last applied migration`.
