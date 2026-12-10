# @uncutsql/generator-kysely — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

The named `generator` export accepts version 3 of the `@uncutsql/typescript`
application contract. It returns one type-only artifact, `database.ts` by
default. Set `options.fileName` to a relative path such as `types/db.ts` to
choose its destination under the configured output directory. The generator
forwards schema diagnostics, reports omitted relations and fails on errors.

The value-type renderer is `renderValueTypes` from `@uncutsql/typescript`
(see its [development notes](../typescript/DEVELOPMENT.md#type-rendering)); this
generator no longer exports it. Pass the values that share an output module to
it. It returns TypeScript compiler API nodes: type-only import declarations,
exported named type aliases, and type nodes in input order. Reserved names let
the caller set aside bindings for other declarations in that module.

Named references resolve by definition ID. Display names and import bindings
share one namespace, with deterministic suffixes for collisions. External
module specifiers resolve relative to the generated module in the consumer's
project. Install `@uncutsql/typescript` in projects consuming branded output so
all generated modules resolve the canonical `Brand` declaration.

`renderColumnTypes` takes the mapped columns and named definitions for one
output module. It returns a `Result` of the column type nodes in input order alongside their
type-only import declarations and named type aliases. The caller supplies reserved
binding names for other declarations in the module. The renderer uses plain
types, `Generated`, `GeneratedAlways` and `ColumnType` to preserve the supplied
select and write types. The operation encoding is tested against Kysely 0.29.5.
It applies `withoutLimits` first, so limits never separate select, insert and update types.

The renderers build source with the `typescript` factory API and print it with
the compiler printer, which owns quoting, escaping and layout.

`renderDatabaseModule(schema)` returns a `Result` of a complete TypeScript module with a
generated-file header, exported table interfaces and an exported `DB` interface.
It sorts mapped tables and columns by application property key, and skips
unmapped relations. Diagnostics for skipped relations are available on the
input schema. A table comment is the JSDoc of its interface and `DB` property,
and a column comment that of its property. Duplicate keys produce qualified errors. A literal table name
containing `.` or `as` also produces an error because Kysely parses those
sequences as qualification or aliasing.

Kysely treats an insert type that admits `null` as omittable. The renderer
raises a qualified error for required nullable inserts and for required inserts
whose opaque type prevents proving requiredness, including through named
references. In object-form updates, Kysely skips properties set to `undefined`.

```sh
pnpm --filter @uncutsql/generator-kysely check
pnpm --filter @uncutsql/generator-kysely build
```

## Roadmap

- [x] Kysely plugin, deterministic DB interfaces and strict consumer verification. See the [code generation milestones](../../docs/roadmaps/codegen.md).
