# @uncutsql/generator-zod — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Generate Zod 4 schemas from the `TypeScriptApplicationSchema` contract ([ADR 0051](../../docs/adr/0051-zod-generator.md)). The default artifact is `schemas.ts`; `options.fileName` is the only option.

The named-type walk, table and column ordering and duplicate checks come from `walkMappedModule` in `@uncutsql/typescript`, with the diagnostic prefix `zod`. The generator decides no data policy: it emits no coercion, transform, codec or default value. External types are refused (`zod-opaque-type`) and a non-finite literal is `zod-invalid-literal`.

Each table constant is `{ select, insert, update } as const`; the row type is `z.output<typeof Alias.select>` and no insert or update types are exported. `select` is `z.object` (unknown keys stripped); `insert` and `update` are `z.strictObject` with the same columns. A column that allows omission is `z.exactOptional(X)` (never `.optional()`, so an explicit `undefined` is refused); a prohibited write is `z.exactOptional(z.never())`; a required nullable insert stays required with a value that admits `null`. Table and column comments become JSDoc on the constant, its `tables` entry and each column property.

`zod-unrepresentable-key` is checked before the walk (tables and columns by code point, then named types by id). It refuses a mapped column named `__proto__` and an object property named `__proto__` in a column's select, insert or update value (through arrays, unions, brands and objects, not named references) or in a named type definition, because Zod drops that key from parsed output. The message gives the property path (`"tags"[]."__proto__"`). A `__proto__` table property is accepted: `tables` uses a computed key. Views and unresolved relations give `zod-omitted-relation` warnings.

A `brand` value renders `canonicalBrand(<base>, "<identity>")`, a non-exported helper that asserts the base schema's type as `z.ZodType<Brand<Output, Id>, Input>`: parsing returns the base value unchanged and the input type stays unbranded. `Brand` comes from `brandStatements` of `@uncutsql/typescript`, declared in place for the contract's string property or imported for its symbol, and exported either way; `.brand()` is never used (its symbol would not be assignable to Kysely or Effect IDs). The declaration and helper appear only when a brand is rendered. A mapper-named brand type is a `const` plus `type` declaration, otherwise the call is inline. The cross-generator assignability test is in `apps/demo/tests/codegen-zod.test.ts` because the boundary check forbids this package from depending on the other generators.

Numbers and limits follow [ADR 0052](../../docs/adr/0052-type-limits.md) Decisions 4 and 7. A `number` with `nonFinite` is a `z.union` of `z.number()` and one member per listed value; the generator prints `Infinity` itself, so a non-finite literal atom is still refused. A `limited` value is its value plus one `.check(...)`; the base primitive, found through brands and named brands, selects number or bigint bounds and `z.regex` or `z.refine(fitsDecimal(…))`. `fitsDecimal` is declared only when a number has a decimal limit. `Infinity`, `Math`, `Number` and `String` are always reserved from aliases, so adding a limit never renames an export.

The module is built from `typescript` factory nodes and printed by the compiler printer.

## Testing

Tests pin `zod` 4.6.7. They write the generated module to a temporary `.mts` file, import it at runtime, and compile a consumer file with `tsc` (strict, `exactOptionalPropertyTypes`) to compare `z.output` with the expected TypeScript types. The accepted and refused values come from `@uncutsql/typescript/limit-values`, shared with the Effect generator.

## Roadmap

See the [Zod generator roadmap](../../docs/roadmaps/zod-generator.md).
