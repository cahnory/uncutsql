# @uncutsql/postgresql-driver

## 0.2.0

### Minor Changes

- 1feeaaf: **Breaking:** Support sequences, functions and external objects, and limit drift detection to the schemas UncutSQL manages.

  - Introspection and drift detection read only the managed schemas (`managedSchemas`, by default `public` and the schemas your files create) and ignore objects owned by extensions. Objects in other schemas are no longer reported as drift.
  - Every `apply` checks that the external tables and functions your schema declares exist with compatible columns and signatures, even with nothing pending.
  - Sequences, `serial` owners, `nextval` defaults and functions are introspected and compared for drift.

  Breaking:

  - `apply` fails when a declared external object is missing or incompatible.
  - Catalog objects UncutSQL does not model yet are now refused by name instead of being ignored.
  - `inspectDatabase` and `catalogFingerprint` take the managed schema names.
  - The catalog fingerprint gains `sequences` and `functions` entries. Migrations applied with an earlier version lack them, so the first migration after upgrading reports `Database catalog differs from the last applied migration`.

### Patch Changes

- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
- Updated dependencies [1feeaaf]
- Updated dependencies [6328dbe]
  - @uncutsql/core@0.3.0
  - @uncutsql/postgresql@0.2.0

## 0.1.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/postgresql@0.1.1
  - @uncutsql/core@0.2.1

## 0.1.0

### Minor Changes

- 6b7b447: First release of PostgreSQL 18 support: `@uncutsql/postgresql` reads and formats PostgreSQL schemas, writes migrations, resolves schemas for code generation and provides editor support; `@uncutsql/postgresql-driver` applies and rolls back migrations on a PostgreSQL 18 server.

### Patch Changes

- Updated dependencies [6b7b447]
- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
  - @uncutsql/postgresql@0.1.0
