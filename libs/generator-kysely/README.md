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

```sh
pnpm --filter @uncutsql/generator-kysely check
pnpm --filter @uncutsql/generator-kysely build
```
