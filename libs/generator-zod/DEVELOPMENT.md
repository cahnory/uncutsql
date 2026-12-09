# @uncutsql/generator-zod — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Generate Zod 4 schemas from the `TypeScriptApplicationSchema` contract ([ADR 0051](../../docs/adr/0051-zod-generator.md)). The default artifact is `schemas.ts`; `options.fileName` is the only option. The package is private until its roadmap closes.

The named-type walk, table and column ordering and duplicate checks come from `walkMappedModule` in `@uncutsql/typescript`, with the diagnostic prefix `zod`. The generator decides no data policy: it emits no coercion, transform, codec or default value. External types are refused (`zod-opaque-type`) and a non-finite literal is `zod-invalid-literal`.

The module is built from `typescript` factory nodes and printed by the compiler printer.

## Testing

Tests pin `zod` 4.6.7. They write the generated module to a temporary `.mts` file, import it at runtime, and compile a consumer file with `tsc` (strict, `exactOptionalPropertyTypes`) to compare `z.output` with the expected TypeScript types.

## Roadmap

See the [Zod generator roadmap](../../docs/roadmaps/zod-generator.md).
