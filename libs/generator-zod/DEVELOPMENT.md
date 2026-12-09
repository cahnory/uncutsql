# @uncutsql/generator-zod — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Generate Zod 4 schemas from the `TypeScriptApplicationSchema` contract ([ADR 0051](../../docs/adr/0051-zod-generator.md)). The default artifact is `schemas.ts`; `options.fileName` is the only option. The package is private until its roadmap closes.

The named-type walk, table and column ordering and duplicate checks come from `walkMappedModule` in `@uncutsql/typescript`, with the diagnostic prefix `zod`. The generator decides no data policy: it emits no coercion, transform, codec or default value. External types are refused (`zod-opaque-type`) and a non-finite literal is `zod-invalid-literal`.

Each table constant is `{ select, insert, update } as const`; the row type is `z.output<typeof Alias.select>` and no insert or update types are exported. `select` is `z.object` (unknown keys stripped); `insert` and `update` are `z.strictObject` with the same columns. A column that allows omission is `z.exactOptional(X)` (never `.optional()`, so an explicit `undefined` is refused); a prohibited write is `z.exactOptional(z.never())`; a required nullable insert stays required with a value that admits `null`. Table and column comments become JSDoc on the constant, its `tables` entry and each column property.

`zod-unrepresentable-key` is checked before the walk (tables and columns by code point, then named types by id). It refuses a mapped column named `__proto__` and an object property named `__proto__` in a column's select, insert or update value (through arrays, unions and objects, not named references) or in a named type definition, because Zod drops that key from parsed output. The message gives the property path (`"tags"[]."__proto__"`). A `__proto__` table property is accepted: `tables` uses a computed key. Views and unresolved relations give `zod-omitted-relation` warnings.

The module is built from `typescript` factory nodes and printed by the compiler printer.

## Testing

Tests pin `zod` 4.6.7. They write the generated module to a temporary `.mts` file, import it at runtime, and compile a consumer file with `tsc` (strict, `exactOptionalPropertyTypes`) to compare `z.output` with the expected TypeScript types.

## Roadmap

See the [Zod generator roadmap](../../docs/roadmaps/zod-generator.md).
