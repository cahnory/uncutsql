---
"@uncutsql/postgresql": major
---

PostgreSQL enum types are supported. `CREATE TYPE … AS ENUM` and user type names work on columns, arrays, defaults and casts; `ALTER TYPE … ADD VALUE` adds labels to the enum declared earlier; `DECLARE EXTERNAL TYPE … AS ENUM` declares an enum that UncutSQL does not manage. A label that is not in the enum is an `UnknownEnumValue` diagnostic, and `enum_ops` is accepted on enum columns. Enum migrations create, drop and rename enums, rename labels, add labels with a position, and retype columns to, from and between enums with `USING`. Removing or reordering labels is refused (`UnsupportedEnumValueRemoval`, `UnsupportedEnumValueOrder`). A label added in a migration can only be used in a later one (`NewEnumValueUsed`).

Enum columns now resolve to their labels, so code generation emits a literal union for them. The migration script format now includes `CREATE TYPE`, `ALTER TYPE` and `DROP TYPE`: a driver older than this release refuses such a script, so upgrade `@uncutsql/postgresql-driver` together with this package.
