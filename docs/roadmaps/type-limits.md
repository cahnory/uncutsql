# Type limits roadmap

## Goal and scope

The Zod and Effect generators write runtime schemas that check the shape of a row or a write: required keys, exact omission, nullability, brands ([ADR 0051](../adr/0051-zod-generator.md)). They do not check size. A `varchar(320)` column accepts a 400-character string, an `integer` column accepts `2 ** 40`, and a `numeric(12, 2)` value with three fractional digits passes and is then silently rounded by PostgreSQL. The two generators also disagree on numbers: Zod cannot read a PostgreSQL `NaN`, and Effect lets `NaN` reach SQLite, which stores it as NULL.

This roadmap carries type limits from the dialects through the TypeScript mapper and its contract to the insert and update schemas of both runtime generators, and makes both generators accept exactly the non-finite numbers each column keeps, as designed in [ADR 0052](../adr/0052-type-limits.md). Select schemas gain only the non-finite numbers a column can hold. Kysely types and the editor's mapper types do not change.

Targets are PostgreSQL and SQLite. The experimental dialects get limits only as far as their domains already carry them.

## Architectural invariants

1. **Never refuse a value the database stores unchanged.** A limit is emitted only when it is exact for the representation (ADR 0052 Decision 3). When in doubt, no limit.
2. **Limits on writes only.** `select` schemas carry no limits; they accept every non-finite number the column can hold.
3. **Generators follow the declared type.** What the engine enforces does not decide whether a declared limit is checked on writes.
4. **The mapper decides, generators render.** Which limits apply is decided once, in `@uncutsql/typescript`. Generators print what they receive and add no policy and no error code.
5. **One brand.** Limits wrap a brand; they never change the named brand type shared by operations and foreign keys.
6. **Zod and Effect agree.** For the same mapped schema, both generators accept and refuse the same values; a shared table of values tests it.
7. **Unchanged type outputs.** Kysely output and the editor's mapper types stay byte-identical; the demo's `codegen --check` shows it.
8. **Deterministic bytes.** Checks are printed in a fixed order from the same input.
9. **One helper copy.** The decimal pattern and `fitsDecimal` builders live once, in `@uncutsql/typescript`.
10. **No backward compatibility.** Contract version 3 replaces versions 1 and 2; no consumer keeps a path for them.

## Milestones

| ID     | Owner                   | Depends on | Deliverable                                   | Relative effort | Status  |
| ------ | ----------------------- | ---------- | --------------------------------------------- | --------------- | ------- |
| LIM-01 | Docs                    | —          | ADR 0052 accepted                             | Low             | ✅ Done |
| LIM-02 | Core / dialects         | LIM-01     | Non-finite domains and SQLite declared length | Medium          | ✅ Done |
| LIM-03 | TypeScript / generators | LIM-02     | Contract version 3 and its consumers          | Medium          | ✅ Done |
| LIM-04 | TypeScript              | LIM-03     | Limits and non-finite numbers in the mapper   | Medium          | ✅ Done |
| LIM-05 | generator-zod / -effect | LIM-04     | Checks in the Zod and Effect schemas          | Medium          | ✅ Done |
| LIM-06 | All                     | LIM-05     | Demo, documentation and release               | Low–medium      | ✅ Done |

```mermaid
flowchart TD
    L1[LIM-01 ADR 0052] --> L2[LIM-02 Domains]
    L2 --> L3[LIM-03 Contract v3]
    L3 --> L4[LIM-04 Mapper]
    L4 --> L5[LIM-05 Zod and Effect checks]
    L5 --> L6[LIM-06 Demo, docs, release]
    classDef done fill:#d3f9d8,stroke:#2b8a3e,color:#1b4332
    classDef active fill:#fff3bf,stroke:#e67700,color:#5c3c00
    class L1,L2,L3,L4,L5,L6 done
```

Green nodes are done, yellow nodes are in progress. The task that starts a milestone marks it in progress, and the task that ticks its last checklist item marks it done.

### LIM-01 — ADR 0052 accepted

- [x] Check ADR 0052 against the code (the semantic domains of PostgreSQL and SQLite, `typeDomain` and `acceptedValues` in the SQLite data flow, `value-domain.ts`, `value-mapping.ts`, `brand-mapping.ts`, the contract and every consumer it lists) and refresh every path it cites.
- [x] Re-run probes P2 and P3 against the pinned Zod and Effect versions and the bundled SQLite. If either library moved to a new minor or major, record the new version and its results.
- [x] Check the PostgreSQL non-finite table against the oldest PostgreSQL version the dialect supports (bare `numeric` `Infinity` needs 14), and that the drivers the demo uses send a JavaScript number as `String(v)`. Record both as probe P4.
- [x] If a result changes a decision, return rescope.
- [x] Confirm ADR number 0052 is free on `origin/main` and every `roadmap/*` branch; renumber here if not.
- [x] Mark ADR 0052 **Accepted** with the date.

Decision 6 corrected: the option is documented in docs/codegen.md and the mapper README, not the CLI config schema (mapper options stay opaque).

**Acceptance:** ADR 0052 is Accepted, cites existing paths, records P2–P4, and links to this roadmap.

**Depends on:** —

**Design:** this roadmap's Goal and scope and invariants.

### LIM-02 — Non-finite domains and SQLite declared length

- [x] `SemanticValueDomain`: `nonFinite` on `integer`, `decimal` and `real` domains ([ADR 0052 Decision 4](../adr/0052-type-limits.md#decision-4--non-finite-numbers-come-from-the-domain)), and the mapper's domain decoder (`libs/typescript/src/mapper.ts`). Core and decoder part done (LIM-02-1).
- [x] PostgreSQL: all three for `real`, `double precision` and bare `numeric`; `NaN` for `numeric(p, s)`. Done (LIM-02-2); literals carry none ([notes](../../libs/postgresql/DEVELOPMENT.md#data-flow-lowering-adr-0048)).
- [x] SQLite: `Infinity` and `-Infinity` for the `REAL` and `NUMERIC` affinity domains, none for `INTEGER`, never `NaN`. Done (LIM-02-3, [notes](../../libs/sqlite/DEVELOPMENT.md#values-and-domains)).
- [x] Core: containment in `libs/core/src/value-domain.ts` requires a subset of `nonFinite`, and `describe` names the non-finite values in fit reasons.
- [x] SQLite: `maxLength` on the `declared` text domain of a text-affinity declaration with a positive first modifier, never on `possibleValues`; `typeDomain` drops it ([Decision 5](../adr/0052-type-limits.md#decision-5--sqlite-records-the-declared-text-length)). Done (LIM-02-3).

**Acceptance:** `pnpm verify` passes. Dialect tests cover each type of the ADR's non-finite table and `VARCHAR(10)`, `CHARACTER(20)`, `NVARCHAR(255)`, `TEXT`, `VARCHAR` without a length and `NUMERIC(10, 2)` (unchanged). Core tests: `double precision` into `numeric(12, 2)` may not fit because of `Infinity`; `real` into `double precision` fits. A data-flow test shows `CAST(x AS VARCHAR(10))` has no length. Existing data-migration tests pass unchanged unless the ADR explains the new outcome.

**Depends on:** LIM-01

**Design:** [ADR 0052 Decisions 4 and 5](../adr/0052-type-limits.md#decision-4--non-finite-numbers-come-from-the-domain).

### LIM-03 — Contract version 3 and its consumers

- [x] `libs/typescript/src/schema.ts`: version 3, `nonFinite` on the `number` primitive, `TypeScriptLimits` and the `limited` atom ([Decision 1](../adr/0052-type-limits.md#decision-1--the-contract-carries-limits-and-non-finite-numbers)).
- [x] `decodeTypeScriptApplicationSchema`: decodes both, refuses empty limits, fields that don't match the base, non-integer or unsafe bounds on `number`, a non-positive `maxLength`, an invalid `decimal`, a `limited` inside a `limited`, and an empty or unordered `nonFinite`. Named-brand bases are checked where named types are resolved.
- [x] `makeTypeScriptFileGenerator` accepts version 3 only.
- [x] Every atom consumer handles them: the type renderer (`value-types.ts`) and Kysely render the inner value and `number`; the brand policy keeps limits outside the brand; the Effect and Zod renderers render the inner value and their current number for now (LIM-05 renders the rest). Done (LIM-03-1, LIM-03-2, [notes](../../libs/typescript/DEVELOPMENT.md)).

**Acceptance:** `pnpm verify` passes. Decoder tests cover each refusal. A synthetic schema with `limited` atoms and `nonFinite` renders the same Kysely types as without them. The demo's `codegen --check` reports every generated file current.

**Depends on:** LIM-02

**Design:** [ADR 0052 Decision 1](../adr/0052-type-limits.md#decision-1--the-contract-carries-limits-and-non-finite-numbers).

### LIM-04 — Limits and non-finite numbers in the mapper

- [x] `nonFinite` copied from the mapped domains onto `number` atoms of every operation; none for overrides; the union of `nonFinite` when several domains map to one `number`.
      Brands ignore `nonFinite`; differing columns get an inline brand ([Decision 4](../adr/0052-type-limits.md#decision-4--non-finite-numbers-come-from-the-domain)).
- [x] `insert` and `update` members wrapped in `limited` atoms from the domains each value was mapped from, never `select` ([Decision 2](../adr/0052-type-limits.md#decision-2--limits-apply-to-inserts-and-updates-only)).
- [x] The representation table of [Decision 3](../adr/0052-type-limits.md#decision-3--which-limits-each-representation-gets): safe-integer bounds only on `number`, bigint bounds, integer strings, decimals as `number` and as `string`, `maxLength` on unlabelled text only; none for overrides, literals, labelled text, nested values. Members keep limits only when every domain mapping to them gives the same limits.
- [x] Brands: the brand policy wraps the brand inside the `limited` atom, so named brands stay shared.
- [x] The `limits: boolean` option (default `true`) in the profile decoder, documented in `docs/codegen.md` and `libs/typescript/README.md` (the CLI configuration schema keeps mapper options opaque); `nonFinite` is mapped either way ([Decision 6](../adr/0052-type-limits.md#decision-6--the-limits-mapper-option)).
      Done (LIM-04-2, [notes](../../libs/typescript/DEVELOPMENT.md#mapped-schemas)).

**Acceptance:** `pnpm verify` passes. Mapper tests over PostgreSQL and SQLite semantic fixtures cover: `smallint`, `integer` and `bigint` as `number` and as `bigint`; `bigint` as `string`; `numeric(12, 2)` as `number` and as `string`; `numeric(2, 5)`; bare `numeric`; `real` and `double precision`; `varchar(n)`, `character(n)`, `text` and `uuid`; an enum; SQLite non-STRICT `INTEGER`, `REAL` and `VARCHAR(10)`; a column override; conservative mode merging `INTEGER` and `REAL`; a branded key and a foreign key to it; `limits: false`. Select values carry no `limited` atom in any case.

**Depends on:** LIM-03

**Design:** [ADR 0052 Decisions 2–4 and 6](../adr/0052-type-limits.md#decision-2--limits-apply-to-inserts-and-updates-only).

### LIM-05 — Checks in the Zod and Effect schemas

- [x] Builders in `@uncutsql/typescript` for the decimal regular expression and the `fitsDecimal` declaration, documented in `libs/typescript/DEVELOPMENT.md`.
      Done (LIM-05-1, [notes](../../libs/typescript/DEVELOPMENT.md#limit-checks)).
- [x] Numbers ([Decision 4](../adr/0052-type-limits.md#decision-4--non-finite-numbers-come-from-the-domain)): Zod `z.number()` or a union with `z.nan()` and `z.literal(±Infinity)`; Effect `Schema.Finite`, `Schema.Number`, or `Schema.Number` with a `makeFilter`.
      Done (LIM-05-2, LIM-05-3).
- [x] Zod: `limited` renders as `X.check(...)` with `z.int()`, `z.gte`, `z.lte`, `z.maxLength`, `z.regex`, `z.refine(fitsDecimal(…))` ([Decision 7](../adr/0052-type-limits.md#decision-7--rendering-limits)).
- [x] Effect: `limited` renders as `X.check(...)` with `Schema.isInt()`, the number or bigint bound checks, `Schema.isMaxCodePoints`, `Schema.isPattern`, `Schema.makeFilter(fitsDecimal(…))`.
- [x] `fitsDecimal` is declared once in a module that uses it, and not at all otherwise.
- [x] A shared table of values run against both generators' output with the same results: integer boundaries and one past them, `2 ** 53`, `NaN`, `±Infinity` for each `nonFinite` case, a 1-unit and a 2-unit code point at the length limit, decimal strings with too many integral or fractional digits, leading zeros, a sign, `.5`, `5.`, exponent notation, `NaN` as text, and decimal numbers `1.005`, `0.1 + 0.2`, `99999999.99`, `1e10`, `1.5e-7`.
      Done (LIM-05-3, [notes](../../libs/generator-effect/DEVELOPMENT.md)).

**Acceptance:** `pnpm verify` passes. Runtime tests parse the shared table with the generated Zod and Effect schemas. A typecheck test shows that a checked branded key is still assignable to the Kysely ID of the same profile. Select schemas differ from before only in their numbers.

**Depends on:** LIM-04

**Design:** [ADR 0052 Decisions 4 and 7](../adr/0052-type-limits.md#decision-7--rendering-limits).

### LIM-06 — Demo, documentation and release

- [x] Demo: regenerate the SQLite and PostgreSQL codegen examples and commit them. Extend the Zod and Effect examples with refused inserts: a too-long `email` and a `total` with three fractional digits on PostgreSQL, a too-long `VARCHAR` value and `NaN` on SQLite. `codegen --check` stays current.
      SQLite output stays gitignored; its `VARCHAR` example is `orders.note` (STRICT `accounts` cannot declare one).
- [x] Documentation: `docs/codegen.md` (the `limits` option, what is checked for which representation, select unchanged apart from non-finite numbers, SQLite declared lengths, the `String(v)` driver assumption), and the `README.md` of `@uncutsql/typescript`, `@uncutsql/generator-zod`, `@uncutsql/generator-effect` and `@uncutsql/sqlite`. Done (LIM-06-2).
- [x] Changesets for `@uncutsql/core`, `@uncutsql/postgresql`, `@uncutsql/sqlite`, `@uncutsql/typescript`, `@uncutsql/generator-zod`, `@uncutsql/generator-effect`, `@uncutsql/generator-kysely` (contract version 3). One entry in `.changeset/type-limits-contract-v3.md`. Done (LIM-06-2).
- [x] Codegen guide: the generator input descriptor in `docs/codegen.md` uses `typeScriptApplicationContract` (version 3), and the paragraph describes the `limited` atom and `nonFinite`. Done (LIM-06-4, review finding).

**Acceptance:** `pnpm verify` passes and the demo tests run every refused insert. The package READMEs state every limitation of ADR 0052 that users can hit (writes only, the `String(v)` assumption for decimals as numbers, plain decimal notation for decimal strings, labelled text and overrides unchecked, `Schema.Finite` in Effect).

**Depends on:** LIM-05

**Design:** [ADR 0052](../adr/0052-type-limits.md), [releasing](../releasing.md).

## Later, out of scope

- CHECK constraints and domain type constraints.
- `real` (24-bit) precision of values written from JavaScript numbers.
- Non-finite values in literals and data-flow expressions.
- Limits on nested values, and in Kysely types or JSDoc.

## References

- [ADR 0048 — data-flow model](../adr/0048-data-flow-model.md)
- [ADR 0049 — fit guards and cost preview](../adr/0049-fit-guards-and-cost-preview.md)
- [ADR 0051 — Zod schema generator](../adr/0051-zod-generator.md)
- [ADR 0052 — Type limits in runtime schemas](../adr/0052-type-limits.md)
- [Zod 4 API](https://zod.dev/api)
- [Effect Schema](https://effect.website/docs/schema/introduction/)
