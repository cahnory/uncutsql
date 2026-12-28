# @uncutsql/generator-zod

Generate [Zod](https://zod.dev) 4 schemas from your UncutSQL schema. Each table becomes three
object schemas: `select` for rows you read, and `insert` and `update` for writes. Parsing an
untrusted value with them checks its shape and write rules before it reaches your query,
including the [limits](#limits-and-non-finite-numbers) of each column type: integer range, text
length, decimal precision and scale.

## Setup

```sh
npm install --save-dev @uncutsql/cli @uncutsql/sqlite @uncutsql/generator-zod
npm install @uncutsql/typescript zod
```

The generated module imports `zod` at runtime and declares the `Brand` type of the project's
mapper (imported from `@uncutsql/typescript` with `branding.property: "symbol"`). It is tested
with Zod 4.6.7. Zod 3 and `zod/mini` are not supported.

```json
{
  "dialect": "@uncutsql/sqlite",
  "schema": "./schema",
  "mappers": {
    "app": { "plugin": "@uncutsql/typescript" }
  },
  "generators": {
    "schemas": {
      "plugin": "@uncutsql/generator-zod",
      "mapper": "app",
      "output": "./src/generated"
    }
  }
}
```

```sh
npx uncutsql codegen schemas
```

## Example

For an `accounts` table with an integer primary key, a required `email` and a `created_at`
column with a default, `src/generated/schemas.ts` contains (abridged):

```ts
export const AccountsId = canonicalBrand(z.number(), '["column",null,"main",null,"accounts","id"]');
export type AccountsId = z.output<typeof AccountsId>;

export const Accounts = {
  select: z.object({
    ["created_at"]: z.string(),
    ["email"]: z.string(),
    ["id"]: AccountsId,
  }),
  insert: z.strictObject({
    ["created_at"]: z.exactOptional(z.string()),
    ["email"]: z.string(),
    ["id"]: z.exactOptional(AccountsId.check(z.int())),
  }),
  update: z.strictObject({
    ["created_at"]: z.exactOptional(z.string()),
    ["email"]: z.exactOptional(z.string()),
    ["id"]: z.exactOptional(AccountsId.check(z.int())),
  }),
} as const;
export type Accounts = z.output<typeof Accounts.select>;

export const tables = { ["accounts"]: Accounts } as const;
```

Parse the input before you use it:

```ts
import type { Kysely } from "kysely";

import type { DB } from "./generated/database.js";
import { Accounts } from "./generated/schemas.js";

export function addAccount(db: Kysely<DB>, input: unknown) {
  const values = Accounts.insert.parse(input);
  return db.insertInto("accounts").values(values).returning("id").executeTakeFirstOrThrow();
}
```

The [code generation guide](../../docs/codegen.md#zod-quick-start) and the
[Zod example](../../apps/demo/examples/codegen/zod-input.ts) show the same flow end to end.

## Options

| Option     | Meaning                                           | Default      |
| ---------- | ------------------------------------------------- | ------------ |
| `fileName` | Path of the generated file, relative to `output`. | `schemas.ts` |

Type mappings are set in the mapper profile: see [@uncutsql/typescript](../typescript/README.md).

## Operations

- **`select`** strips keys it does not know. A query may return more columns than the table,
  for example from a join, and reading them loses nothing a write relies on.
- **`insert`** and **`update`** refuse keys they do not know. A misspelled column is an error,
  not a silently dropped value that the database would replace with a default.
- **Omission is exact.** A column the database fills in (a default, a generated key) is
  `z.exactOptional`: the key may be absent, but an explicit `undefined` is refused. Some drivers
  and query builders bind `undefined` as `NULL`, which would replace the default.
- **Prohibited writes are typed `never`.** A generated column is `z.exactOptional(z.never())`:
  the key is in the type, and any supplied value fails.
- **A required nullable column stays required on insert.** Its key must be present, and its
  value may be `null`.
- **`update` uses the same rules.** Its keys are exactly optional, so a partial update passes
  only the keys it changes, and a prohibited column stays typed `never`.

### Limits and non-finite numbers

`insert` and `update` also check the limits the mapper derives from the column type, such as an
integer range, a text length or a decimal precision. `select` checks none. A number column
accepts `NaN`, `Infinity` or `-Infinity` only if the database stores that value unchanged.

- Decimal numbers are checked on `String(v)`, the text the `pg` driver sends. If your driver
  sends numbers differently, convert the value to a decimal string in your code first.
- Decimal strings must use plain notation (`"12.50"`, not `"1.25e1"`) with no more fraction digits
  than the scale.
- Labelled text such as `uuid`, column overrides and nested values get no limits. `limits: false`
  in the mapper removes every write limit and keeps the non-finite numbers.
- Text lengths count code points, as PostgreSQL counts `varchar(n)` characters.

### `exactOptionalPropertyTypes`

Without `exactOptionalPropertyTypes` in your `tsconfig.json`, TypeScript accepts `undefined` for
an omittable key, but parsing rejects it. Enable the flag so that the input type agrees with the
parser, or pass an object without the key.

SQLite virtual tables of the modules UncutSQL knows are typed as tables, without their hidden
columns (`rowid`, `rank`). A read-only one (`dbstat`, `fts5vocab`) has a `select` schema only.

## Brands at trust boundaries

A key column's schema yields the `Brand` of the mapper, the one every generator of the project
declares alike, so a parsed key has the same type as a Kysely or Effect key of the same mapper
profile, and can be passed to them.
The brand is a compile-time claim about the representation only. Parsing does not check that the
row exists: query the database for that. The generated module does not use Zod's `.brand()`,
because its symbol would not be assignable to those IDs.

## Refusals

Generation fails with these error codes, each naming the table, column or type it concerns:

| Code                      | Cause                                                                                                                                                                                                    |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `zod-opaque-type`         | An external TypeScript type has no runtime schema. Configure a runtime-representable mapper type.                                                                                                        |
| `zod-unrepresentable-key` | A column or object property is named `__proto__`. Zod drops that key from parsed output, so the value would be lost. Rename it or map it to a different property. A table named `__proto__` is accepted. |
| `zod-invalid-literal`     | A literal is not finite.                                                                                                                                                                                 |
| `zod-missing-type`        | A named type is referenced but not declared.                                                                                                                                                             |
| `zod-cyclic-type`         | A named type refers to itself.                                                                                                                                                                           |
| `zod-duplicate-type`      | Two named types share a name.                                                                                                                                                                            |
| `zod-duplicate-table`     | Two tables share a property name.                                                                                                                                                                        |
| `zod-duplicate-column`    | A table has two columns with the same property name.                                                                                                                                                     |

Views and unresolved relations are skipped with a `zod-omitted-relation` warning, and get no
schema.

## No coercion, transforms or defaults

The generator emits no `z.coerce`, transform, codec or default value. A schema checks that a
value already has the representation the mapper profile declares. For example, a `Date` column
rejects an ISO string, and a JSON column needs the text parsed first. Convert the input before
you parse it, or choose a mapper profile whose representation matches your input.
