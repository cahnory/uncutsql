# ADR 0051 — Zod schema generator

**Accepted (2026-12-09).** This ADR decides how UncutSQL generates [Zod](https://zod.dev) schemas from a mapped schema: the package, the module it writes, how each mapped value and operation becomes a Zod schema, how branded keys stay compatible with the Kysely and Effect outputs, and what it refuses. The [Zod generator roadmap](../roadmaps/zod-generator.md) owns implementation status. Paths are relative to the repository root.

## Context

- **The pipeline already has the extension point.** [ADR 0001](0001-schema-code-generation.md) splits code generation into dialect resolution, a mapper that produces a versioned application contract, and generators that render it. The codegen roadmap delivered Kysely (types only) and Effect SQL (runtime schemas) and listed other generators as out of its scope ([codegen roadmap](../roadmaps/codegen.md)). This ADR adds a third generator on the same contract; it changes neither the mapper nor the contract.
- **The input is `TypeScriptApplicationSchema`** (`libs/typescript/src/schema.ts`): mapped tables with per-column `select`, `insert` and `update` facts, unsupported relations, named types, and diagnostics. Write facts already separate write prohibition (`allowed: false`), omission (`omission: "allowed"`) and NULL acceptance (a `null` member in the value).
- **`makeTypeScriptFileGenerator`** (`libs/typescript/src/file-generator.ts`) builds a single-file generator: contract negotiation (versions 1 and 2), the `fileName` option, error diagnostics turned into a `CodegenError`, and `<name>-omitted-relation` warnings for views and unresolved relations. The Effect and Kysely generators use it.
- **The Effect generator is the closest precedent** (`libs/generator-effect/src/effect-module.ts`): it renders runtime schemas with the TypeScript factory API, orders tables, columns and named types by code point, allocates collision-safe aliases, reports missing or cyclic named types, non-finite literals and duplicate keys, refuses external types (`effect-opaque-type`), and brands keys with a type-level refinement to the canonical `Brand` from `@uncutsql/typescript`. It keeps private copies of `allocateAlias` (a closure named `allocate` in `renderEffectModule`) and `quote`, which `@uncutsql/typescript` already exports from `libs/typescript/src/value-types.ts` and its index. `addJsDocComment` lives in `libs/typescript/src/jsdoc.ts` and `generatedFileHeader` in `libs/core/src/codegen.ts`; both are exported from their package index.
- **The brand is one declaration.** `Brand<Base, Identity>` (`libs/typescript/src/brand.ts`) intersects the base with a property keyed by one `unique symbol`. Zod's own `.brand()` uses Zod's `$brand` symbol instead, so a value branded by Zod is not assignable to a Kysely or Effect ID.
- **Zod today.** The npm `latest` tag is 4.6.7 (checked 2026-12-09). The `zod` root entry exports Zod 4 (`import { z } from "zod"`); `zod/mini` is a separate functional API.

### Probe P1 — Zod 4.6.7 behavior

Run on 2026-12-07 and re-run unchanged on 2026-12-09 with Node 24.22.3, `zod@4.6.7` and TypeScript 5.9.3 (`strict`, `exactOptionalPropertyTypes`).

| Probe                                                                                          | Result                                                                 |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `z.strictObject({ id: z.exactOptional(z.number()), … })` parsing `{ … }` without `id`          | Success, `id` absent from the output.                                  |
| Same schema parsing `{ id: undefined, … }`                                                     | Fails (`invalid_type`): explicit `undefined` is not omission.          |
| `gen: z.exactOptional(z.never())` with `gen: 1`                                                | Fails (`invalid_type` at `gen`).                                       |
| `z.strictObject` with an unknown key                                                           | Fails (`unrecognized_keys`).                                           |
| `z.object` with an unknown key                                                                 | Success, the key is stripped from the output.                          |
| Required `z.union([z.string(), z.null()])` with the key absent                                 | Fails: a required nullable key stays required.                         |
| `z.literal(5n)`, `z.instanceof(Uint8Array)` (a `Buffer` passes), `z.date()` on `new Date("x")` | Success, success, failure (invalid dates are rejected).                |
| `z.strictObject({ ["__proto__"]: z.string() })` parsing `JSON.parse('{"__proto__":"x"}')`      | **Success with output `{}`: the value is silently dropped.**           |
| Type level: a `base as unknown as z.ZodType<Brand<z.output<S>, Id>, z.input<S>>` helper        | The parsed value is assignable to the Kysely `Brand<number, Id>` type. |
| Type level: `z.input` of an `exactOptional` key given `undefined`                              | Rejected under `exactOptionalPropertyTypes`.                           |

## Decision 1 — Package and plugin

- **Package `@uncutsql/generator-zod`** in `libs/generator-zod`, generator `name: "zod"`, built with `makeTypeScriptFileGenerator` (`displayName: "Zod"`, default file `schemas.ts`). Its only option is `fileName`.
- **Dependencies:** `@uncutsql/core`, `@uncutsql/typescript`, `effect` and `typescript` as the Effect generator has them. `zod` is a development dependency, pinned to the tested version, used only by tests. `scripts/check-codegen-boundaries.ts` gets `"generator-zod": ["core", "typescript"]`.
- **Target:** Zod 4, `import { z } from "zod"`, tested with 4.6.7. The README states the tested version and that the generated module needs `zod` and `@uncutsql/typescript` (type-only) in the application. Zod 3 and `zod/mini` are not targeted.
- **The generator decides no data policy.** Representations come from the mapper profile. It emits no coercion (`z.coerce`), no transform or codec, and no default values: a schema checks that a value already has the mapped representation. An application parsing form or JSON input converts first, or configures a profile whose representation matches that input.
- The package is `"private": true` until its milestone closes ([releasing](../releasing.md#unreleased-packages-stay-private)).

## Decision 2 — Module shape

```ts
import { z } from "zod";

import type { Brand } from "@uncutsql/typescript";

const canonicalBrand = <S extends z.ZodType, const Id extends string>(base: S, _id: Id) =>
  base as unknown as z.ZodType<Brand<z.output<S>, Id>, z.input<S>>;

export const AccountsId = canonicalBrand(z.number(), '["column",null,"main",null,"accounts","id"]');
export type AccountsId = z.output<typeof AccountsId>;

/** A customer account. */
export const Accounts = {
  select: z.object({
    ["created_at"]: z.string(),
    /** Login address. */
    ["email"]: z.string(),
    ["id"]: AccountsId,
    ["nickname"]: z.string().nullable(),
  }),
  insert: z.strictObject({
    ["created_at"]: z.exactOptional(z.string()),
    ["email"]: z.string(),
    ["id"]: z.exactOptional(AccountsId),
    ["nickname"]: z.exactOptional(z.string().nullable()),
  }),
  update: z.strictObject({
    ["created_at"]: z.exactOptional(z.string()),
    ["email"]: z.exactOptional(z.string()),
    ["id"]: z.exactOptional(AccountsId),
    ["nickname"]: z.exactOptional(z.string().nullable()),
  }),
} as const;
export type Accounts = z.output<typeof Accounts.select>;

export const tables = { ["accounts"]: Accounts } as const;
```

- **One exported constant per mapped table** holding its `select`, `insert` and `update` object schemas, and a type of the same name for the selected row. Insert and update types are `z.input<typeof Accounts.insert>` and the like; no further aliases are exported.
- **Named types** become `export const X = …;` plus `export type X = z.output<typeof X>;`, declared before first use. A brand is a named declaration only when the mapper gives it a named type; otherwise it renders inline.
- **`tables`** maps each mapped table's property name to its constant, as the Effect generator's `tables` does.
- **Determinism.** Tables, columns and named types are sorted by code point, aliases come from `allocateAlias` with `z`, `Brand`, `canonicalBrand` and `tables` reserved, property keys are computed string literals, and the TypeScript printer owns quoting and layout. Identical input and options yield identical bytes. The file starts with `generatedFileHeader` from `@uncutsql/core`, as the other generators' files do.
- **Comments** of tables and columns become JSDoc through `addJsDocComment`, on the table constant, its `tables` entry and each `select`, `insert` and `update` property. No runtime metadata (`.describe`, `.meta`) is emitted.

## Decision 3 — Values

| Mapped value                             | Zod                                                                                                 |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `primitive` string/number/boolean/bigint | `z.string()`, `z.number()`, `z.boolean()`, `z.bigint()`                                             |
| `binary` (`Uint8Array`)                  | `z.instanceof(Uint8Array)`                                                                          |
| `date` (`Date`)                          | `z.date()` (rejects invalid dates, P1)                                                              |
| `null`                                   | `z.null()`                                                                                          |
| `literal`                                | `z.literal(v)`; a non-finite number is a `zod-invalid-literal` error                                |
| `union`                                  | `X.nullable()` when it is one non-null member plus `null`, otherwise `z.union([…])` in member order |
| `array`                                  | `z.array(X)`                                                                                        |
| `object`                                 | `z.strictObject({…})` in property order                                                             |
| `named`                                  | the named declaration; unknown is `zod-missing-type`, a cycle is `zod-cyclic-type`                  |
| `brand`                                  | `canonicalBrand(base, identity)` (Decision 5)                                                       |
| `external`                               | `zod-opaque-type` error                                                                             |

- **External types are refused.** An external type has no runtime schema. `z.custom<T>()` would accept any value while claiming type `T`, so it is not a substitute. The error names the export and module and says to configure a runtime-representable type, like `effect-opaque-type`.
- **Nested objects are strict.** A mapped object type lists exactly its properties. Stripping unknown keys would drop data silently when a parsed value is written back.

## Decision 4 — Operations

- **`select` is `z.object`** (unknown keys stripped). A query may return more columns than the table, for example a join. Stripping on read loses nothing that a write relies on.
- **`insert` and `update` are `z.strictObject`.** A misspelled or unknown column is an error instead of being dropped. Dropping it would make the database apply a default or keep the old value silently.
- **Omission is `z.exactOptional(X)`**, never `.optional()`. Explicit `undefined` is not omission (P1). Drivers and query builders differ on `undefined`: some bind it as NULL, which would replace a default with NULL. Under `exactOptionalPropertyTypes` the input type agrees. Without that compiler flag TypeScript accepts `undefined` and parsing rejects it. The README says so.
- **A prohibited write is `z.exactOptional(z.never())`.** The key stays visible in the type as `never`, and a supplied value fails at its path (P1).
- **A required nullable insert is representable.** The key is required and its value admits `null`. Unlike Kysely ([ADR 0001](0001-schema-code-generation.md#application-contract-and-rendering)), Zod needs no diagnostic for it.

## Decision 5 — Branded keys

- **`canonicalBrand` is a type assertion over the base schema.** The runtime schema is the base unchanged. The output type is `Brand<Output, Identity>` from `@uncutsql/typescript`, imported with `import type`, and the input type is the unbranded base input. Parsing an external value therefore yields a branded key. This is the trust boundary of [ADR 0001](0001-schema-code-generation.md#application-contract-and-rendering): the brand proves the representation, not that the row exists. The README says so.
- **Zod's `.brand()` is not used.** Its symbol differs, so its output would not be assignable to Kysely or Effect IDs.
- **Cross-generator compatibility is tested:** a Zod-parsed key from one mapper profile is assignable to the Kysely and Effect IDs of the same profile, and a key of another identity is rejected.

## Decision 6 — Refusals and warnings

Errors fail generation with qualified subjects, using the `zod-` prefix: `zod-opaque-type`, `zod-missing-type`, `zod-cyclic-type`, `zod-invalid-literal`, `zod-duplicate-type`, `zod-duplicate-table`, `zod-duplicate-column`, and:

- **`zod-unrepresentable-key`:** a column property name or object property name equal to `__proto__`. Zod's parse output drops that key silently (P1), so a parsed row would lose the value. The message names the column or the property path and says to rename it or map it to a different property. A table property name `__proto__` is allowed, because `tables` is a computed-key literal and is never parsed.

Views and unresolved relations are omitted with a `zod-omitted-relation` warning (from `makeTypeScriptFileGenerator`).

## Decision 7 — Shared rendering with the Effect generator

The Zod generator imports `allocateAlias` and `quote` from `@uncutsql/typescript`. The walk the Effect generator implements privately moves into `@uncutsql/typescript` as an exported helper, which both generators use: named types ordered, emitted before first use, missing and cyclic references and duplicates reported; mapped tables and columns ordered and duplicate property names reported. The helper takes the generator's diagnostic prefix and its value renderer. The Effect generator's private `allocate` and `quote` copies go too. `printModule` (header plus statement groups), copied today in `libs/generator-effect/src/print.ts` and `libs/generator-kysely/src/print.ts` (the Kysely copy also exports `printNode`), moves into `@uncutsql/typescript` as well, and the three generators use it. The Effect and Kysely outputs stay byte-identical: their existing tests and the demo's `codegen --check` show it.

The expression builders that the Effect and Zod renderers both need live in `@uncutsql/typescript` too: `literalExpression` (negative numbers, `-0` and negative bigints as a prefix minus), `computedEntry` (a computed string-literal key, which defines an own property even for `__proto__`), `objectLiteral`, `constStatement` and `namedImport`. So do `printNode` and `diagnosticError`, the `CodegenError` with one error diagnostic that the generators throw. The TypeScript type renderer reuses `literalExpression`. Reason: one helper copy (roadmap invariant 6). The Zod renderer needs each of them, and the Effect and Kysely generators held private copies.

## Consequences

- A third generator consumes the TypeScript contract with no mapper or contract change. A Zod schema, a Kysely type and an Effect model generated from one profile agree on keys and brands.
- Applications get runtime validation of rows and write inputs without Effect, with write rules that are stricter than Kysely's type-only rules (exact omission, unknown keys refused, required nullable inserts).
- Representations that need conversion (ISO strings to `Date`, JSON text to objects) stay the application's job. A later decision may add codecs, generated from the profile's per-operation representations.

## Not decided here

- Zod 3, `zod/mini`, and runtime metadata (`.describe`, `.meta`, JSON Schema export).
- Coercing or transforming schemas, and schema options per generator (strict select, plain `.optional()`).
- Whether the Effect generator loses a `__proto__` key the same way. Its behavior is unchanged here.
