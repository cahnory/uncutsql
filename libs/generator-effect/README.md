# @uncutsql/generator-effect

Generate [Effect SQL](https://effect.website/docs/v4/api/effect/sql/SqlModel) model classes from
your UncutSQL schema. Each table becomes a `Model.Class` with separate schemas for reading,
inserting and updating rows, ready for `SqlModel.makeRepository`. The insert and update schemas
check the [limits](#limits-and-non-finite-numbers) of each column type: integer range, text
length, decimal precision and scale.

## Setup

```sh
npm install --save-dev @uncutsql/cli @uncutsql/sqlite @uncutsql/generator-effect
npm install @uncutsql/typescript effect
```

The generated module uses `effect` at runtime and declares the `Brand` type of the project's
mapper (imported from `@uncutsql/typescript` with `branding.property: "symbol"`). It targets
Effect 4.1.4.

```json
{
  "dialect": "@uncutsql/sqlite",
  "schema": "./schema",
  "mappers": {
    "app": { "plugin": "@uncutsql/typescript" }
  },
  "generators": {
    "models": {
      "plugin": "@uncutsql/generator-effect",
      "mapper": "app",
      "output": "./src/generated"
    }
  }
}
```

```sh
npx uncutsql codegen models
```

## Example

For an `accounts` table with an integer primary key, a required `email` and a `created_at`
column with a default, `src/generated/models.ts` contains (abridged):

```ts
export const AccountsId = canonicalBrand(
  Schema.Finite,
  '["column",null,"main",null,"accounts","id"]',
);
export type AccountsId = typeof AccountsId.Type;

export class Accounts extends Model.Class<Accounts>("accounts")({
  ["created_at"]: sqlField(
    Schema.String,
    Schema.optionalKey(Schema.String),
    Schema.optionalKey(Schema.String),
  ),
  ["email"]: sqlField(Schema.String, Schema.String, Schema.optionalKey(Schema.String)),
  ["id"]: sqlField(
    AccountsId,
    Schema.optionalKey(AccountsId.check(Schema.isInt())),
    Schema.optionalKey(AccountsId.check(Schema.isInt())),
  ),
}) {}

export const tables = { ["accounts"]: Accounts } as const;

export const repositories = {
  ["accounts"]: { ["idColumn"]: "id", ["tableName"]: "accounts" },
} as const;
```

Use a class with a repository:

```ts
import { Effect } from "effect";
import { SqlModel } from "effect/sql";

import { Accounts, repositories } from "./generated/models.js";

export const addAccount = (email: string) =>
  Effect.gen(function* () {
    const accounts = yield* SqlModel.makeRepository(Accounts, {
      ...repositories.accounts,
      spanPrefix: "accounts",
    });
    return yield* accounts.insert({ email });
  });
```

Provide your SQL client layer when you run the effect. Pass the ID when calling the
repository's `update`.

- Each class's `.insert` and `.update` schemas follow the database: required columns, columns
  with defaults, nullability, and generated columns that cannot be written.
- SQLite virtual tables of the modules UncutSQL knows are typed as tables, without their hidden
  columns (`rowid`, `rank`). A read-only one (`dbstat`, `fts5vocab`) is a `Schema.Class` of its
  rows, without `insert` or `update`.
- The exported `tables` object maps each table name to its class.
- The exported `repositories` object gives, for each table whose primary key is one column, the
  `idColumn` and `tableName` that `SqlModel.makeRepository` takes besides the class. A table
  without such a key (no primary key, or one of several columns) has no entry. Virtual tables
  have no entry either: `makeRepository` reads written rows back with `RETURNING`, which SQLite
  refuses on their updates and does not fill with the generated key on their inserts.
- Key types carry the same brand as the Kysely types generated from the same mapper profile,
  so both can be used in one application.

### Limits and non-finite numbers

`insert` and `update` also check the limits the mapper derives from the column type, such as an
integer range, a text length or a decimal precision. The class itself, which reads rows, checks
none. A number column accepts `NaN`, `Infinity` or `-Infinity` only if the database stores that
value unchanged.

- A plain number column is `Schema.Finite`, so it refuses `NaN` and `Infinity` when reading as well
  as writing. A column that keeps some non-finite numbers is `Schema.Number`, with a filter for the
  ones it refuses.
- Decimal numbers are checked on `String(v)`, the text the `pg` driver sends. If your driver
  sends numbers differently, convert the value to a decimal string in your code first.
- Decimal strings must use plain notation (`"12.50"`, not `"1.25e1"`) with no more fraction digits
  than the scale.
- Labelled text such as `uuid`, column overrides and nested values get no limits. `limits: false`
  in the mapper removes every write limit and keeps the non-finite numbers.
- Text lengths count code points, as PostgreSQL counts `varchar(n)` characters.

## Options

| Option     | Meaning                                           | Default     |
| ---------- | ------------------------------------------------- | ----------- |
| `fileName` | Path of the generated file, relative to `output`. | `models.ts` |

Type mappings are set in the mapper profile: see
[@uncutsql/typescript](../typescript/README.md). An external TypeScript type (for example
`Buffer` from `node:buffer`) cannot be used here, because Effect needs a runtime schema for
each field: generation reports it.

Views are skipped, with a warning. The [code generation guide](../../docs/codegen.md#effect-sql-quick-start)
has a complete example.
