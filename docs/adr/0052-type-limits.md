# ADR 0052 — Type limits in runtime schemas

**Accepted (2026-12-09).** This ADR decides how the limits of a column's type reach the runtime schemas that the Zod and Effect generators write. The limits are the integer range, the text length, decimal digits and scale, and which non-finite numbers (`NaN`, `Infinity`, `-Infinity`) a type keeps. The ADR covers what the dialects and the mapper record, where in the TypeScript application contract, for which operations and representations, and how each generator renders them. The [type limits roadmap](../roadmaps/type-limits.md) owns implementation status. Paths are relative to the repository root.

## Context

- **The dialects already state most limits.** `SemanticValueDomain` (`libs/core/src/semantic.ts`) carries inclusive `minimum` and `maximum` (exact decimal strings) and `precision` (`digits`, `radix`, `scale`) on numeric domains, and `maxLength` (code points) on text domains. The data-flow work (ADR 0048 Decision 7) added `maxLength`, which the Zod roadmap lacked when it was planned. No domain says whether non-finite numbers are kept.
- **What each target dialect records today** (`libs/postgresql/src/semantic/column-type.ts`, `libs/sqlite/src/semantic-column-type.ts`):

  | Declared type                               | Domain                                                  |
  | ------------------------------------------- | ------------------------------------------------------- |
  | PostgreSQL `smallint`, `integer`, `bigint`  | integer with its 16, 32 or 64-bit range                 |
  | PostgreSQL `numeric(p, s)`                  | decimal, precision `{ digits: p, radix: 10, scale: s }` |
  | PostgreSQL `numeric`                        | decimal, no precision                                   |
  | PostgreSQL `varchar(n)`, `character(n)`     | text, `maxLength: n`                                    |
  | PostgreSQL `uuid`                           | text, class `postgresql:uuid`, `maxLength: 36`          |
  | SQLite `INTEGER` (declared, any table mode) | integer with the 64-bit range                           |
  | SQLite `VARCHAR(n)`, `NUMERIC(p, s)`        | text with no length, real: the modifiers are dropped    |

  PostgreSQL allows a `numeric` scale above its precision (`numeric(2, 5)`); the model accepts scales 0 to 1000 (`libs/postgresql/src/model/data-type.ts`).

- **A SQLite column type has two facts.** `declared` is the type's expectation; `possibleValues` is what the column can hold after affinity. The data-flow fit checks read `possibleValues` (`acceptedValues` in `libs/sqlite/src/data-flow.ts`). `declared` is read by the mapper in conventional mode, by type-change and column resolution for its `kind` only, and by `typeDomain` in `libs/sqlite/src/data-flow.ts` as the domain of a `CAST` result.
- **The mapper drops the limits.** Its input decoder (`libs/typescript/src/mapper.ts`) keeps no `maxLength` or `class` of a text domain, and `mapDomain` (`libs/typescript/src/value-mapping.ts`) turns a domain into the atoms its kind policy names: `number`, `bigint`, `string`, a literal union for allowed values, or an override. The TypeScript contract (`libs/typescript/src/schema.ts`, version 2) has no place for a limit. Kysely, Effect and Zod therefore check the shape of a value, never its size.
- **`number` means different things in the two runtime generators.** Zod's `z.number()` refuses `NaN` and `±Infinity`; Effect's `Schema.Number` accepts them (P2). Neither matches the databases:

  | Type                                  | `NaN`                        | `Infinity`, `-Infinity` |
  | ------------------------------------- | ---------------------------- | ----------------------- |
  | PostgreSQL `real`, `double precision` | stored                       | stored                  |
  | PostgreSQL `numeric`                  | stored                       | stored (PostgreSQL 14+) |
  | PostgreSQL `numeric(p, s)`            | stored                       | refused                 |
  | PostgreSQL integers                   | refused                      | refused                 |
  | SQLite, any column (P3)               | **stored as NULL, silently** | stored as REAL          |

  Zod cannot read a PostgreSQL `double precision` row holding `NaN`. Effect lets `NaN` reach SQLite, which turns it into NULL.

- **Brands are shared named types.** The brand policy (`libs/typescript/src/brand-mapping.ts`) runs after value mapping. A key's brand is one named type used by the `select`, `insert` and `update` of its column and of every foreign key that references it (`AccountsId` in `apps/demo/examples/codegen-postgresql/generated/models.ts`).
- **Who reads the contract.** Every consumer that switches over atoms: `libs/typescript/src/value-types.ts` (the type renderer behind Kysely and the editor's mapper types, ADR 0043), `libs/typescript/src/mapper.ts` (`readableBrands` and `renderDescriptionValues`, for editor hovers), `libs/typescript/src/brand-mapping.ts`, `libs/generator-kysely/src/column-types.ts`, `libs/generator-effect/src/effect-module.ts` and `libs/generator-zod/src/zod-module.ts`. `decodeTypeScriptApplicationSchema` (`libs/typescript/src/decode-schema.ts`) decodes it, and `makeTypeScriptFileGenerator` (`libs/typescript/src/file-generator.ts`) accepts contract versions 1 and 2.
- **Drivers send JavaScript numbers as their shortest decimal text.** node-postgres serializes a number parameter with `toString()` (`prepareValue` in `pg/lib/utils.js`), so PostgreSQL receives `"1.005"` for `1.005` and rounds it to `1.01` in a `numeric(12, 2)` column without an error (P4). `node:sqlite` binds a number as a REAL, not as text (P4).
- **Rules this builds on.** Never lose data silently, including to the engine's own coercion ([ADR 0049](0049-fit-guards-and-cost-preview.md)); generators decide no data policy ([ADR 0051 Decision 1](0051-zod-generator.md#decision-1--package-and-plugin)); new formats replace old ones outright.

### Probe P2 — Zod 4.6.7 and Effect 4.1.4 checks

Run on 2026-12-09 with Node 24.22.3, `zod@4.6.7`, `effect@4.1.4` and TypeScript 5.9.3 (`strict`, `exactOptionalPropertyTypes`).

| Probe                                                                                                  | Result                                                                                          |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Zod `z.number().check(z.int())` on `1.5`, `2`, `2 ** 60`                                               | Fails, succeeds, fails: `z.int()` is a safe-integer check.                                      |
| Effect `Schema.Number.check(Schema.isInt())` on `2 ** 60`                                              | Fails: also a safe-integer check.                                                               |
| Zod `z.number()` / Effect `Schema.Number` on `NaN` and `Infinity`                                      | Zod refuses both; Effect accepts both.                                                          |
| Effect `Schema.Finite` on `Infinity`, `1`                                                              | Fails, succeeds.                                                                                |
| Zod `z.union([z.number(), z.nan()])` on `NaN`, `1`, `Infinity`; `z.literal(Infinity)` on `Infinity`    | Succeeds, succeeds, fails; succeeds.                                                            |
| Effect `Schema.Number.check(Schema.makeFilter((v) => Number.isFinite(v) \|\| Number.isNaN(v)))`        | Accepts `NaN` and `1`, refuses `Infinity`.                                                      |
| Zod `z.number().check(z.refine((v) => v < 5))` on `6`                                                  | Fails: a custom predicate works as a check.                                                     |
| Zod `z.gte(-32768)`, `z.lte(32767)`; `z.gte(-(2n ** 63n))`, `z.lte(2n ** 63n - 1n)` on `bigint`        | Refuse `32768` and `2n ** 63n`.                                                                 |
| Effect `isGreaterThanOrEqualTo` / `isLessThanOrEqualTo`, `isBetweenBigInt`                             | Same results.                                                                                   |
| Zod `.check(z.maxLength(2))` on `"a😀"` (3 UTF-16 units, 2 code points), on `"abc"`                    | Succeeds, fails: Zod 4.6.7 counts code points.                                                  |
| Effect `Schema.isMaxLength(2)` / `Schema.isMaxCodePoints(2)` on `"a😀"`                                | Fails / succeeds: `isMaxLength` counts UTF-16 units, `isMaxCodePoints` counts code points.      |
| Zod `.check(z.regex(re))`, Effect `isPattern(re)` with one decimal pattern                             | Same accepted and refused strings.                                                              |
| Type level: `canonicalBrand(z.number(), id).check(z.int(), z.gte(-5), z.lte(5))`, Effect `.check(...)` | Compiles; the parsed value is still assignable to `Brand<number, id>`. Same for string, bigint. |
| `z.number().check(z.lte(5)).nullable()` on `null`                                                      | Succeeds: a check on the non-null member leaves NULL alone.                                     |

### Probe P3 — SQLite non-finite numbers

Run on 2026-12-09 with `node:sqlite` (Node 24.22.3, SQLite 3.54.1): binding `NaN`, `Infinity` and `-Infinity` into `REAL`, `INTEGER` and `NUMERIC` columns of an ordinary table, and `NaN` into a `REAL` column of a STRICT table. `NaN` is stored as NULL in every column, STRICT included, and fails a `NOT NULL` constraint. `±Infinity` is stored as a REAL in every column, `INTEGER` included.

### Probe P4 — PostgreSQL non-finite numbers and driver serialization

Run on 2026-12-09 with Node 24.22.3, the embedded PostgreSQL 18.7 server (`server_version_num` 180007, the one supported version, ADR 0007), `pg@8.23.1` and `node:sqlite` (SQLite 3.54.1). Each value was inserted both as text and as a JavaScript number parameter, with the same results.

| Column type        | `NaN`             | `Infinity`, `-Infinity` |
| ------------------ | ----------------- | ----------------------- |
| `real`             | stored            | stored                  |
| `double precision` | stored            | stored                  |
| `numeric`          | stored            | stored                  |
| `numeric(12, 2)`   | stored            | refused (`22003`)       |
| `smallint`         | refused (`22P02`) | refused (`22P02`)       |
| `integer`          | refused (`22P02`) | refused (`22P02`)       |
| `bigint`           | refused (`22P02`) | refused (`22P02`)       |

- `numeric(12, 2)` stores `1.005` as `1.01` without an error.
- `prepareValue` in `pg/lib/utils.js` returns `val.toString()` for a number: `1.005`, `0.1 + 0.2`, `1e21` and `1.5e-7` are sent as `String(v)` (`1.005`, `0.30000000000000004`, `1e+21`, `1.5e-7`).
- The demo's SQLite path (Kysely `SqliteDialect` compiles in `apps/demo/examples/codegen/exercise.ts` and `zod-input.ts`, `node:sqlite` executes) binds a number as a REAL, so `String(v)` does not apply. No SQLite column gets a decimal limit (Decision 5).

## Decision 1 — The contract carries limits and non-finite numbers

Contract version 3 adds one non-null atom and one field on the `number` primitive:

```ts
type TypeScriptNonFinite = "NaN" | "Infinity" | "-Infinity";

/** In TypeScriptNonNullValueAtom: */
| {
    readonly kind: "primitive";
    readonly name: "number";
    /** Non-finite numbers accepted besides finite ones, in this order, non-empty. Absent: none. */
    readonly nonFinite?: readonly TypeScriptNonFinite[];
  }

type TypeScriptLimits = {
  /** A safe integer (number base only). */
  readonly integer?: true;
  /** Inclusive bounds as exact integer strings (number and bigint bases). */
  readonly minimum?: string;
  readonly maximum?: string;
  /** The most code points (string base only), a positive integer. */
  readonly maxLength?: number;
  /** At most `digits − scale` integral and `scale` fractional digits (number and string bases). */
  readonly decimal?: { readonly digits: number; readonly scale: number };
};

type TypeScriptLimited = {
  readonly kind: "limited";
  readonly limits: TypeScriptLimits; // at least one field
  readonly value: TypeScriptNonNullValueAtom; // a primitive, a brand, or a named brand
};
```

- **`number` means a finite number.** `nonFinite` widens it. Every consumer reads it the same way, so Zod and Effect accept the same numbers. It is part of the representation, not a limit: it applies to every operation and the `limits` option leaves it alone (Decision 6).
- **Limits are a wrapper, not a field on the primitive.** They sit outside the brand, so `AccountsId` stays one named type across operations and foreign keys, and only the write that needs a check carries one. A `limited` atom is a union member like any other; it never nests another `limited` atom.
- **The base decides the allowed fields.** The base is the primitive itself, the primitive a brand wraps, or the primitive of the brand a named reference points to. `integer` goes with `number`; `minimum` and `maximum` with `number` (safe integers only) and `bigint`; `maxLength` with `string`; `decimal` with `number` and `string`. `decodeTypeScriptApplicationSchema` refuses other combinations, empty limits, non-integer bounds, and an empty or unordered `nonFinite`. The bases reached through a named reference are checked where the named types are resolved.
- **Version 3 replaces versions 1 and 2.** The mapper writes version 3, and `makeTypeScriptFileGenerator` accepts only version 3. No consumer keeps a path for older inputs.
- **Type-only consumers are unchanged.** The type renderer in `libs/typescript/src/value-types.ts`, hence Kysely and the editor's mapper types, render a `limited` atom as its `value` and any `number` as `number`.

## Decision 2 — Limits apply to inserts and updates only

- **`select` gets no limits.** A limit the database enforces already holds for every row read. A limit it only advises, such as the declared integer of a non-STRICT SQLite column or a SQLite `VARCHAR(10)` (Decision 5), would make reading existing rows fail. A read schema checks the representation, `nonFinite` included.
- **`insert` and `update` get the limits of the domains their value was mapped from.** That is the declared domain in conventional mode and the possible domains in conservative mode, the same choice `mappingDomains` makes for the representation. A write check stops a value the database would refuse, or would silently round, before it reaches the driver. It also gives the application a field-level error.
- **Top-level values only.** Elements of arrays, objects and maps get no limits. PostgreSQL arrays map to opaque domains, and the experimental nested domains are not targeted.

## Decision 3 — Which limits each representation gets

A limit is emitted only when it is exact for the representation: it must never refuse a value that the database stores unchanged.

| Domain                                        | Representation | Limits                                                          |
| --------------------------------------------- | -------------- | --------------------------------------------------------------- |
| integer                                       | `number`       | `integer`; each bound that is a safe integer                    |
| integer                                       | `bigint`       | `minimum`, `maximum`                                            |
| integer with both bounds                      | `string`       | `decimal` with `digits` = digits of the wider bound, `scale: 0` |
| decimal with radix-10 `precision` and `scale` | `number`       | `decimal` with the precision's `digits` and `scale`             |
| decimal with radix-10 `precision` and `scale` | `string`       | `decimal` with the precision's `digits` and `scale`             |
| unlabelled text with `maxLength`              | `string`       | `maxLength`                                                     |
| anything else                                 | any            | none                                                            |

- **A safe integer is the whole check for 64-bit integers as `number`.** Both libraries' integer checks refuse integers beyond 2⁵³ − 1 (P2). Such a number may already have lost digits, so refusing it protects the value, and the safe range lies inside the 64-bit range, so no bound is needed.
- **Decimals as `number` are checked on their shortest decimal text.** That text, `String(v)`, is what the driver sends (Context). The check passes non-finite numbers through (Decision 4 decides them) and requires `Math.abs(v) < 10 ** (digits − scale)` and at most `scale` fractional digits in `String(v)`, counting an exponent (`1.5e-7` has 8). It refuses `1.005` and `0.1 + 0.2` (`0.30000000000000004`) in `numeric(12, 2)`, which PostgreSQL would round silently. The assumption that the driver sends this text is part of the decision and is stated in the generators' READMEs.
- **Decimal strings are plain notation.** The check accepts an optional sign, digits with an optional fractional part, at most `max(digits − scale, 0)` integral digits after leading zeros, at most `scale` fractional digits, and, when `scale > digits`, `scale − digits` leading fractional zeros. Exponent notation, `NaN` and surrounding spaces are refused although PostgreSQL parses them: the representation is the text the driver returns, and ADR 0051 rules out coercion. More fractional digits than the scale are refused because PostgreSQL would round them silently.
- **Labelled text gets no length.** A class marks a dialect-specific subset whose input forms differ from its stored form: PostgreSQL parses `uuid` input in braces (38 characters) that its `maxLength: 36` would refuse.
- **Allowed values stay literals.** A text domain with `values` maps to a literal union, which is already exact; under `allowedValues: "kind"` it gets no limits.
- **Overrides get no limits and no `nonFinite`.** A column override names its own representation, and the mapper cannot know what the user's type accepts. Kind policies (`types.byKind`, `types.integer`, the runtime profile) do get them, since the table above decides by the resulting atom.
- **Merging members.** In conservative mode several domains can map to one atom (SQLite's `INTEGER` and `REAL` domains both to `number`). The merged `number` keeps the union of their `nonFinite`, since it holds what any of them holds. It keeps limits only when every domain gives the same limits: merging different limits would either refuse valid values or need a union of checks. Composite members that differ only in nested `nonFinite` merge the same way, position by position.

## Decision 4 — Non-finite numbers come from the domain

- **Numeric domains gain `nonFinite`.** `SemanticValueDomain` of kind `integer`, `decimal` or `real` gets `nonFinite?: readonly ("NaN" | "Infinity" | "-Infinity")[]`: the non-finite values the type stores unchanged, in that order. Absent means none.
- **PostgreSQL:** `real` and `double precision` keep all three; bare `numeric` keeps all three (PostgreSQL 14 and later); `numeric(p, s)` keeps `NaN`; integers keep none.
- **SQLite:** `REAL` and `NUMERIC` affinity domains keep `Infinity` and `-Infinity`. No SQLite domain keeps `NaN` (P3). The `INTEGER` domain keeps none: an `Infinity` written to an `INTEGER` column is stored as a REAL, which is not the declared type.
- **Core compares it.** In `libs/core/src/value-domain.ts`, a numeric value domain is contained in a column's only if its `nonFinite` is a subset of the column's, so a data migration copying `double precision` into `numeric(12, 2)` reports that `Infinity` may not fit. `unbounded` in `libs/sqlite/src/data-flow.ts`, which strips a numeric domain's bounds and precision, keeps `nonFinite`.
- **The mapper copies it** onto the `number` atom of every operation. A `bigint` or `string` representation ignores it.
- **Brands ignore it for compatibility.** Columns sharing a brand may differ in `nonFinite`: an `INTEGER PRIMARY KEY` referenced by a `REAL` column, or a `numeric(10, 0)` key referenced by bare `numeric`. The named brand keeps the base of the column that defines it. A use whose `nonFinite` differs gets an inline brand with the same identity and its own exact `nonFinite`, so every Zod and Effect schema stays exact. One shared union would let a write pass `±Infinity` to an `INTEGER` column, which SQLite stores as a REAL.
- **Type output folds those back.** TypeScript types cannot express `nonFinite`, so the type renderer (`value-types.ts`), editor hovers and Kysely render an inline brand that differs from the named brand of its identity only by `nonFinite` as that named type.
- **Rendering:**

  | `nonFinite` | Zod                                                                                     | Effect                                                                     |
  | ----------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
  | absent      | `z.number()`                                                                            | `Schema.Finite`                                                            |
  | all three   | `z.union([z.number(), z.nan(), z.literal(Infinity), z.literal(-Infinity)])`             | `Schema.Number`                                                            |
  | a subset    | `z.union([z.number(), …])` with `z.nan()` and the listed `z.literal(±Infinity)` members | `Schema.Number.check(Schema.makeFilter((v) => Number.isFinite(v) \|\| …))` |

  The Effect generator therefore changes every plain number from `Schema.Number` to `Schema.Finite`. The `±Infinity` literals are rendered by the generators, not taken from contract literals, so `zod-invalid-literal` and its Effect counterpart still refuse a non-finite literal atom.

## Decision 5 — SQLite records the declared text length

- **The generators follow the declared type, whatever the engine enforces.** For a text-affinity declaration with a length, such as `VARCHAR(10)`, `CHARACTER(20)` or `NVARCHAR(255)`, the SQLite dialect sets `maxLength` on the `declared` domain to the first modifier when it is a positive integer. `possibleValues` keeps no length, because SQLite stores longer text.
- **Writes only, so existing rows still read.** A row stored with 12 characters in a `VARCHAR(10)` column still parses with the select schema (Decision 2).
- **A `CAST` ignores it.** `typeDomain` in `libs/sqlite/src/data-flow.ts` drops `maxLength` from the declared domain, because `CAST(x AS VARCHAR(10))` does not shorten text.
- **Numeric modifiers stay ignored.** `NUMERIC(10, 2)` keeps its declared `real` domain. A `decimal` declared domain would have no default representation and would turn a working mapping into `typescript-unsupported-domain`.

## Decision 6 — The `limits` mapper option

`@uncutsql/typescript` takes `limits: boolean` (default `true`) beside `branding` and `comments`. `false` maps no `limited` atom, so a profile can keep shape-only write schemas. `nonFinite` is a representation fact and is mapped either way. `docs/codegen.md` and `libs/typescript/README.md` document the option, next to `branding` and `comments`. The configuration JSON schema (`libs/cli/schemas/config.schema.json`) does not list it: it leaves mapper `options` opaque ("decoded by the mapper plugin") and lists no mapper option, `branding` and `comments` included. Typing the mapper options in the CLI schema would be new design and is not part of this ADR. (Corrected on acceptance, 2026-12-09: the earlier text assumed the schema listed mapper options.)

## Decision 7 — Rendering limits

Both runtime generators render a `limited` atom as its value followed by one `.check(...)` call, with one check per field in the order `integer`, `minimum`, `maximum`, `maxLength`, `decimal`:

| Limit               | Zod                           | Effect                                                                                     |
| ------------------- | ----------------------------- | ------------------------------------------------------------------------------------------ |
| `integer`           | `z.int()`                     | `Schema.isInt()`                                                                           |
| `minimum`           | `z.gte(n)` (`n` or `nn`)      | `Schema.isGreaterThanOrEqualTo(n)`, or `Schema.isGreaterThanOrEqualToBigInt(nn)` on bigint |
| `maximum`           | `z.lte(n)`                    | `Schema.isLessThanOrEqualTo(n)`, or `Schema.isLessThanOrEqualToBigInt(nn)` on bigint       |
| `maxLength`         | `z.maxLength(n)`              | `Schema.isMaxCodePoints(n)` (not `isMaxLength`, which counts UTF-16 units, P2)             |
| `decimal` on string | `z.regex(/…/)`                | `Schema.isPattern(/…/)`                                                                    |
| `decimal` on number | `z.refine(fitsDecimal(p, s))` | `Schema.makeFilter(fitsDecimal(p, s))`                                                     |

```ts
// Zod, PostgreSQL demo
["email"]: z.string().check(z.maxLength(320)),
["total"]: z.string().check(z.regex(/^(?=[+-]?\.?\d)[+-]?0*\d{0,10}(?:\.\d{0,2})?$/)),
["customer_id"]: AccountsId.check(z.int(), z.gte(-2147483648), z.lte(2147483647)),
```

- **`.check` on every base.** A brand is a generic schema without `.max` or `.int`; `.check` works on all bases in both libraries and keeps the brand type (P2).
- **`fitsDecimal` is a module-local helper,** declared once in a generated module that uses it, like `canonicalBrand`. It takes `digits` and `scale` and returns the predicate of Decision 3.
- **One copy of each builder.** The decimal regular expression and the `fitsDecimal` declaration are built by helpers in `@uncutsql/typescript`, and both generators print them. Zod and Effect accept the same values: a shared table of values is run against both generators' output.
- **Bounds are printed with `literalExpression`,** so negative numbers and bigints keep the prefix minus of ADR 0051 Decision 7.
- **No new refusal.** The decoder guarantees valid limits (Decision 1), so the generators add no error code.

## Consequences

- Insert and update schemas refuse what the database would refuse or silently change: text beyond the declared length (on SQLite too), integers out of range, decimals with too many digits whether they are numbers or strings, and non-finite numbers the column doesn't keep (`NaN` on SQLite).
- Select schemas read every non-finite number the column can hold. Zod can read a PostgreSQL `double precision` `NaN`, and Effect no longer accepts `NaN` or `Infinity` in an integer column.
- Kysely output and the editor's mapper types are unchanged. Effect and Zod outputs change: every plain Effect number becomes `Schema.Finite`, and write schemas gain checks wherever a column has a limit.
- The SQLite dialect and core's value domains change (`nonFinite`, declared `maxLength`); data-migration fit checks now see non-finite values.
- Every contract consumer handles the `limited` atom and `nonFinite`, and older contract versions stop being accepted.
- Representations that need a conversion (exponent strings, decimals from a driver that does not send `String(v)`) are checked against the text form above. The application converts first, as ADR 0051 already says.

## Not decided here

- CHECK constraints and domain types' constraints: not modelled in the semantic schema.
- `real` precision: `real` (24-bit) values written from a JavaScript number lose digits silently.
- Non-finite values inside literals and data-flow expressions (`'NaN'::float8`): literals keep no `nonFinite`.
- Limits on nested values, and on the experimental dialects beyond what their domains already carry.
- Kysely or editor display of limits, for example in JSDoc.
