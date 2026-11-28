# @uncutsql/generator-kysely

The value-type renderer consumes named definitions and value nodes from the
public `@uncutsql/typescript` application contract. Pass the values that share an
output module to `renderValueTypes`. It returns type-only import statements,
exported named type declarations, and type expressions in input order. Reserved
names let the caller set aside bindings for other declarations in that module.

Named references resolve by definition ID. Display names and import bindings
share one namespace, with deterministic suffixes for collisions. External
module specifiers resolve relative to the generated module in the consumer's
project. Install `@uncutsql/typescript` in projects consuming branded output so
all generated modules resolve the canonical `Brand` declaration.

`renderColumnTypes` takes the mapped columns and named definitions for one
output module. It returns the column type expressions in input order alongside
their type-only imports and named declarations. The caller supplies reserved
binding names for other declarations in the module. The renderer uses plain
types, `Generated`, `GeneratedAlways` and `ColumnType` to preserve the supplied
select and write types. The operation encoding is tested against Kysely 0.29.5.

Kysely treats an insert type that admits `null` as omittable. The renderer
raises a qualified error for required nullable inserts and for required inserts
whose opaque type prevents proving requiredness, including through named
references. In object-form updates, Kysely skips properties set to `undefined`.

```sh
pnpm --filter @uncutsql/generator-kysely check
pnpm --filter @uncutsql/generator-kysely build
```
