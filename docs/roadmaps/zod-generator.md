# Zod generator roadmap

## Goal and scope

UncutSQL generates Kysely types and Effect SQL models from one mapped schema ([codegen roadmap](codegen.md)). Applications that validate data with [Zod](https://zod.dev) and don't use Effect have no runtime schema for their rows and write inputs. They hand-write one, and it drifts from the database.

This roadmap adds `@uncutsql/generator-zod`, a third generator on the `@uncutsql/typescript` application contract, designed in [ADR 0051](../adr/0051-zod-generator.md). For each mapped table it writes a Zod 4 `select` schema and strict `insert` and `update` schemas that follow the database: required columns, exact omission, nullability, and generated columns that cannot be written. Branded keys stay assignable to the Kysely and Effect IDs of the same profile. Along the way it moves the rendering code the generators duplicate into `@uncutsql/typescript`.

The generator is dialect-neutral: it serves SQLite and PostgreSQL through the mapper, and the experimental dialects only as far as their mapper output already goes.

## Architectural invariants

1. **The contract is the input.** The generator consumes `TypeScriptApplicationSchema` and nothing else: no mapper, contract or dialect change. A fact the contract lacks is out of scope, not inferred.
2. **No data policy in the generator.** Representations come from the mapper profile. No coercion, transform, codec or default value is generated.
3. **Never lose data silently.** Writes refuse unknown keys, omission is exact (explicit `undefined` is not omission), and a key Zod cannot carry faithfully (`__proto__`) is a generation error.
4. **One brand.** Keys use the canonical `Brand` of `@uncutsql/typescript`, never Zod's `.brand()`. Cross-generator assignability is tested.
5. **Deterministic bytes.** The same mapped schema and options give the same file; tables, columns and named types are sorted by code point.
6. **One helper copy.** Rendering code shared with the Effect and Kysely generators lives once, in `@uncutsql/typescript`. Their outputs stay byte-identical.
7. **Unreleased stays private.** `@uncutsql/generator-zod` is `"private": true` until ZOD-05 ([releasing](../releasing.md#publishing-a-new-package)).
8. **No backward compatibility.** Internal APIs moved by this roadmap are replaced outright, with no re-exports kept for old paths.

## Milestones

| ID     | Owner                   | Depends on | Deliverable                        | Relative effort | Status  |
| ------ | ----------------------- | ---------- | ---------------------------------- | --------------- | ------- |
| ZOD-01 | Docs                    | —          | ADR 0051 accepted                  | Low             | ✅ Done |
| ZOD-02 | TypeScript / generators | ZOD-01     | Shared rendering helpers           | Medium          | ✅ Done |
| ZOD-03 | generator-zod           | ZOD-02     | Package and value schemas          | Medium          | ✅ Done |
| ZOD-04 | generator-zod           | ZOD-03     | Table schemas, brands and refusals | Medium          | ✅ Done |
| ZOD-05 | All                     | ZOD-04     | Demo, documentation and release    | Low–medium      | ✅ Done |

```mermaid
flowchart TD
    Z1[ZOD-01 ADR 0051] --> Z2[ZOD-02 Shared helpers]
    Z2 --> Z3[ZOD-03 Package and values]
    Z3 --> Z4[ZOD-04 Tables, brands, refusals]
    Z4 --> Z5[ZOD-05 Demo, docs, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class Z1,Z2,Z3,Z4,Z5 done
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### ZOD-01 — ADR 0051 accepted

- [x] Check ADR 0051 against the code (the TypeScript contract, `makeTypeScriptFileGenerator`, the Effect and Kysely generators, the boundaries script) and refresh every path it cites.
- [x] Re-run probe P1 against the Zod version in the ADR. If the npm `latest` tag moved to a new minor or major, record the new version and its results. If a result changes a decision, return rescope.
- [x] Confirm ADR number 0051 is free on `origin/main` and every `roadmap/*` branch (`roadmap/data-migrations` holds 0045–0050); renumber here if not.
- [x] Mark ADR 0051 **Accepted** with the date.

**Status:** ADR 0051 accepted on 2026-12-09. Zod is still 4.6.7 and every P1 row reproduced; no other branch uses 0051.

**Acceptance:** ADR 0051 is Accepted, cites existing paths, records P1 for the targeted Zod version, and links to this roadmap.

**Depends on:** —

**Design:** this roadmap's Goal and scope and invariants.

### ZOD-02 — Shared rendering helpers

- [x] Move `printModule` into `@uncutsql/typescript` and use it from `generator-effect` and `generator-kysely`; delete both `print.ts` copies (keep Kysely's `printNode` use working).
      **Status:** Item 1 done: `printModule`, `printNode` and `diagnosticError` live in `@uncutsql/typescript`; both `print.ts` copies are gone.
- [x] Extract the Effect generator's named-type walk (sorted, emitted before first use, missing, cyclic and duplicate reported) and its table and column ordering with duplicate-property checks into an exported `@uncutsql/typescript` helper parameterized by diagnostic prefix and value renderer ([ADR 0051 Decision 7](../adr/0051-zod-generator.md#decision-7--shared-rendering-with-the-effect-generator)).
- [x] The Effect generator uses that helper and `allocateAlias` / `quote` from `@uncutsql/typescript`; its private copies go.
- [x] Document the helpers in `libs/typescript/DEVELOPMENT.md`.

**Status:** Done on 2026-12-09: `walkMappedModule` and the expression builders live in `@uncutsql/typescript`; the extra builders (`literalExpression`, `computedEntry`, `objectLiteral`, `constStatement`, `namedImport`) are recorded in Decision 7.

**Acceptance:** `pnpm verify` passes. The Effect and Kysely generator tests pass unchanged, and the demo's `codegen --check` reports every generated file current (byte-identical output). `@uncutsql/typescript` tests cover the helper's ordering and each error code with a synthetic prefix.

**Depends on:** ZOD-01

**Design:** [ADR 0051 Decision 7](../adr/0051-zod-generator.md#decision-7--shared-rendering-with-the-effect-generator).

### ZOD-03 — Package and value schemas

- [x] Scaffold `libs/generator-zod` like `libs/generator-effect`: `package.json` (`"private": true`, MIT, `LICENSE` copy, tsdown build, `zod` pinned as a dev dependency), `tsconfig.json`, `README.md`, `DEVELOPMENT.md`, `CHANGELOG.md`. Add `"generator-zod": ["core", "typescript"]` to `scripts/check-codegen-boundaries.ts` and the package to the root `DEVELOPMENT.md` and `CONTRIBUTING.md` lists.
- [x] The `zod` generator through `makeTypeScriptFileGenerator` (`schemas.ts` default) and a module renderer using the ZOD-02 helpers.
- [x] Value rendering of [ADR 0051 Decision 3](../adr/0051-zod-generator.md#decision-3--values): primitives, binary, date, null, literals (bigint and negative numbers included), unions (`.nullable()` form and `z.union`), arrays, strict objects, named types and their declarations, `zod-opaque-type` and `zod-invalid-literal`.

**Status:** Done on 2026-12-09: the private package renders value schemas and named types; tables render `select` only until ZOD-04, and brands throw until ZOD-04.

**Acceptance:** `pnpm verify` passes. Tests import the generated module at runtime with the pinned Zod and check each value kind accepting and rejecting values, named declaration order, determinism (same bytes twice), and each error code with qualified subjects. A typecheck test checks `z.output` of each value kind against the expected TypeScript type.

**Depends on:** ZOD-02

**Design:** [ADR 0051 Decisions 1–3](../adr/0051-zod-generator.md#decision-1--package-and-plugin).

### ZOD-04 — Table schemas, brands and refusals

- [x] Per mapped table, the constant with `select` (`z.object`), `insert` and `update` (`z.strictObject`), its row type, and the `tables` lookup ([Decisions 2 and 4](../adr/0051-zod-generator.md#decision-2--module-shape)).
- [x] Omission as `z.exactOptional`, prohibited writes as `z.exactOptional(z.never())`, required nullable inserts kept required.
- [x] `canonicalBrand` and brand rendering ([Decision 5](../adr/0051-zod-generator.md#decision-5--branded-keys)).
- [x] `zod-unrepresentable-key` for a `__proto__` column or nested property, a `__proto__` table property accepted ([Decision 6](../adr/0051-zod-generator.md#decision-6--refusals-and-warnings)); `zod-omitted-relation` warnings for views.
- [x] JSDoc from table and column comments.

**Status:** ✅ Done: tables, omission, brands, `zod-unrepresentable-key` and JSDoc are rendered and tested.

**Status:** The cross-generator assignability test lives in `apps/demo/tests/codegen-zod.test.ts`, because `scripts/check-codegen-boundaries.ts` forbids `generator-zod` from depending on the other generators.

**Acceptance:** `pnpm verify` passes. Runtime tests over a schema covering a rowid key, a default, a nullable column without default, a generated column, a required nullable insert and a view: omitted keys accepted, explicit `undefined` refused, an unknown or misspelled key refused on insert and update and stripped on select, a generated column refused on writes, `__proto__` refused at generation (the P1 trap as a regression test). A typecheck test assigns a Zod-parsed key to the Kysely and Effect IDs generated from the same profile and rejects a key of another identity.

**Depends on:** ZOD-03

**Design:** [ADR 0051 Decisions 2, 4–6](../adr/0051-zod-generator.md#decision-2--module-shape).

### ZOD-05 — Demo, documentation and release

- [x] Demo: add a `zod` generator to `apps/demo/examples/codegen/uncutsql.config.json` and the PostgreSQL codegen example, commit the generated files, and add an example that parses untrusted input with `Accounts.insert` and passes the result to a Kysely insert. A demo test compiles and runs it, and `codegen --check` stays current.
      **Status:** Done on 2026-12-09: `examples/codegen/zod-input.ts` runs in `codegen.test.ts`; `codegen-postgresql/generated/schemas.ts` is checked in and compared by its test.
- [x] Documentation: a "Zod quick start" in `docs/codegen.md` (title updated), the package row in the root `README.md` table and in `libs/cli/README.md` where generators are listed, and the package `README.md` (setup, example, operations, the `exactOptionalPropertyTypes` note, brands at trust boundaries, refusals, the tested Zod version).
      **Status:** Done on 2026-12-09: the guides and the package README state every limitation and the tested Zod 4.6.7.
- [x] Release: remove `"private": true`, add the changeset for `@uncutsql/generator-zod` (and for `@uncutsql/typescript`, `@uncutsql/generator-effect`, `@uncutsql/generator-kysely` if ZOD-02 changed their public API), and list in the roadmap status the npm steps the maintainer does at release ([publishing a new package](../releasing.md#publishing-a-new-package)).
      **Status:** Done on 2026-12-09: changesets for `@uncutsql/generator-zod` and `@uncutsql/typescript` (no Effect or Kysely changeset). Maintainer npm steps: run Prepare release; under **Before merging**, at most 2 days before merging, run `pnpm release:placeholders` while logged in to npm, and set the trusted publisher for `@uncutsql/generator-zod` (GitHub Actions, owner `cahnory`, repository `uncutsql`, workflow `release.yml`, environment `release`, npm publish allowed); then merge.

**Acceptance:** `pnpm verify` passes, `pnpm check:lint` accepts the package as publishable, and the demo test runs the Zod example. Every limitation of ADR 0051 users can hit (no coercion, external types refused, exact omission, `__proto__`) is stated in the package README.

**Depends on:** ZOD-04

**Design:** [ADR 0051](../adr/0051-zod-generator.md), [releasing](../releasing.md).

## Later, out of scope

- Zod 3 and `zod/mini` output.
- Runtime metadata: `.describe`, `.meta`, JSON Schema export.
- Coercion or codecs between wire and application representations (for example ISO strings to `Date`), and per-generator schema options (strict select, plain `.optional()`).
- Checking whether the Effect generator loses a `__proto__` key the same way.
- Any change to the TypeScript mapper, its contract or the dialects.

## References

- [ADR 0001 — schema-driven code generation](../adr/0001-schema-code-generation.md)
- [ADR 0051 — Zod schema generator](../adr/0051-zod-generator.md)
- [Zod 4 API](https://zod.dev/api)
