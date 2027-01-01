# Generate Kysely types, Effect SQL models and Zod schemas

The CLI reads your desired SQL schema. The Kysely generator writes a type-only module exporting `DB`. The Effect SQL generator writes runtime model classes. The Zod generator writes runtime schemas that parse rows and writes. Generation runs offline and needs no database connection, SQLite driver, migration directory or lock.

## Kysely quick start

From this repository, run the schema-only example with the workspace packages.

```sh
pnpm install
pnpm demo:cli --config examples/codegen/uncutsql.config.json codegen db
pnpm demo:cli --config examples/codegen/uncutsql.config.json codegen db --check
```

The generated file is `apps/demo/examples/codegen/generated/database.ts`. To use the same setup in another project, install matching builds of `@uncutsql/cli`, `@uncutsql/sqlite` and `@uncutsql/generator-kysely` as development dependencies. Install `@uncutsql/typescript` for the mapper and its public brand declaration, and `kysely` for the query types. This implementation is tested with Kysely 0.29.5.

Create `schema/accounts.uncut.sql`.

```sql
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;
```

Save this as `uncutsql.config.json`.

```json
{
  "dialect": "@uncutsql/sqlite",
  "schema": "./schema",
  "mappers": {
    "app": { "plugin": "@uncutsql/typescript" }
  },
  "generators": {
    "db": {
      "plugin": "@uncutsql/generator-kysely",
      "mapper": "app",
      "output": "./generated"
    }
  }
}
```

Run `uncutsql codegen` in the project. Import the result into code that uses your configured Kysely instance.

```ts
import type { Kysely } from "kysely";

import type { DB } from "./generated/database.js";

export function addAccount(db: Kysely<DB>, email: string) {
  return db.insertInto("accounts").values({ email }).returning("id").executeTakeFirstOrThrow();
}
```

Here SQLite supplies the ID and timestamp on insert. The selected ID has the account brand. A single-column foreign key referencing it accepts that same brand. A different key brand or an ordinary number produces a TypeScript error. Use returned IDs directly. For external input, validate the underlying representation and establish its identity at the application boundary. Checking that a row exists requires a database lookup.

## Effect SQL quick start

Use the same dialect, schema and mapper. Add the following entry under `generators` in the configuration above.

```json
"effect": {
  "plugin": "@uncutsql/generator-effect",
  "mapper": "app",
  "output": "./generated"
}
```

Install `@uncutsql/generator-effect` as a development dependency. The generated module uses `effect` at runtime and the mapper package for branded types. Run `uncutsql codegen effect` to write `generated/models.ts`. Each exported table class carries its read, insert and update schemas. Pass the class to `SqlModel.makeRepository` with the SQL table name and ID column.

```ts
import { Effect } from "effect";
import { SqlModel } from "effect/sql";

import { Accounts } from "./generated/models.js";

export const addAccount = (email: string) =>
  Effect.gen(function* () {
    const accounts = yield* SqlModel.makeRepository(Accounts, {
      idColumn: "id",
      spanPrefix: "accounts",
      tableName: "accounts",
    });
    return yield* accounts.insert({ email });
  });
```

Provide your SQL client layer when running the Effect. The [SQLite example](../apps/demo/examples/codegen/effect-sql.ts) exercises all four repository operations.

## Zod quick start

Use the same dialect, schema and mapper. Add the following entry under `generators` in the configuration above.

```json
"zod": {
  "plugin": "@uncutsql/generator-zod",
  "mapper": "app",
  "output": "./generated"
}
```

Install `@uncutsql/generator-zod` as a development dependency, and `zod` and `@uncutsql/typescript` in the application. The generated module imports `zod` at runtime and `Brand` from `@uncutsql/typescript` as a type only. This implementation is tested with Zod 4.6.7. Run `uncutsql codegen zod` to write `generated/schemas.ts`. Each mapped table exports one constant with `select`, `insert` and `update` schemas, and a row type of the same name.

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
    ["id"]: z.exactOptional(AccountsId),
  }),
  update: z.strictObject({
    ["created_at"]: z.exactOptional(z.string()),
    ["email"]: z.exactOptional(z.string()),
    ["id"]: z.exactOptional(AccountsId),
  }),
} as const;
export type Accounts = z.output<typeof Accounts.select>;

export const tables = { ["accounts"]: Accounts } as const;
```

Parse untrusted input with the insert schema, then pass the result to Kysely. Parsing refuses unknown keys and explicit `undefined`, so the value is exactly what the database receives.

```ts
import type { Kysely } from "kysely";

import type { DB } from "./generated/database.js";
import { Accounts } from "./generated/schemas.js";

export function addAccountFromInput(db: Kysely<DB>, input: unknown) {
  const values = Accounts.insert.parse(input);
  return db.insertInto("accounts").values(values).returning("id").executeTakeFirstOrThrow();
}
```

The [Zod example](../apps/demo/examples/codegen/zod-input.ts) runs this flow against SQLite and checks the refusals. The [package guide](../libs/generator-zod/README.md) lists every operation, refusal and limitation.

## `@uncutsql/query` quick start

Use the same dialect, schema and mapper. Add the following entry under `generators`.

```json
"query": {
  "plugin": "@uncutsql/generator-query",
  "mapper": "app",
  "output": "./generated"
}
```

Install `@uncutsql/generator-query` as a development dependency, and `@uncutsql/query`, `@uncutsql/typescript` and `effect` in the application. Run `uncutsql codegen query` to write `generated/graph-schema.ts`, the graph schema `database(schema)` types its definitions from: tables, columns with the representations of the mapper's profile, keys and relations. SQLite and PostgreSQL only. The [package guide](../libs/query/README.md) and [its documentation](../libs/query/docs/README.md) describe the queries and mutations.

## Profiles and schema inputs

The CLI discovers `package.json` configuration before standalone config files. Use `--config` to select a file explicitly. Plugin paths, configured schema paths and output roots resolve relative to the config. Command-line paths resolve from the working directory. Use `--schema -` for stdin. A schema directory collects regular `*.uncut.sql` files recursively in sorted order.

Each selected mapper profile runs once, even when several generators use it. Mapper defaults use conventional SQLite storage expectations, JavaScript numbers for integers and reals, strings for text and `Uint8Array` for blobs. Dynamic SQLite tables can store values outside their declared affinities. Choose `"mode": "conservative"` to map possible storage types. Choose `"runtime": "bigint"` when your driver reads integers as bigint. JavaScript numbers lose integer precision outside their safe range.

Mapper settings take precedence in this order, from lowest to highest: built-in defaults, runtime profile, profile-wide options, qualified column overrides. For example, set the mapper's `options` to `{ "branding": false }` for plain keys. A scoped brand override can supply a stable key across schema renames. Explicit type overrides can select different representations for reads, inserts and updates. The mapper preserves DB nullability, required inputs, computed-column write restrictions and permissions. A nullable FK admits null separately from its non-null brand. Kysely treats a nullable insert as omittable, so the generator reports an error if the mapped contract requires a nullable field on every insert. See the [mapper options and runtime assumptions](../libs/typescript/README.md) and [Kysely operation encodings](../libs/generator-kysely/README.md).

## PostgreSQL

Set `"dialect": "@uncutsql/postgresql"` to generate from a PostgreSQL schema. The mapper and generators are the same. Match the mapper profile to your driver's representations. For node-postgres defaults, add these `types.byKind` entries to the mapper's `options`:

```json
{
  "types": {
    "byKind": {
      "boolean": { "value": "boolean" },
      "date": { "value": "Date" },
      "decimal": { "value": "string" },
      "timestamp": { "value": "Date" }
    }
  }
}
```

node-postgres returns `bigint` (`int8`) as a string, so use `integer` keys with the default `number` profile, or add a column override. `json`, arrays and `interval` also need column overrides. Generated table keys are unqualified, so they are correct only when each table resolves through the connection's `search_path`. Tables outside `public` produce a `postgresql.relation.search-path` warning. The [PostgreSQL example](../apps/demo/examples/codegen-postgresql/uncutsql.config.json) generates Kysely types and Effect SQL models from two tables and a view.

## MySQL

> [!CAUTION]
> MySQL is an [experimental dialect](../README.md#experimental-dialects): a proof of concept, not
> actively developed.

Set `"dialect": "@uncutsql/mysql"` and accept it with `"experimentalDialect": "mysql"` to generate from a MySQL 8.4 schema. The mapper and generators are the same. For `mysql2` defaults, which read `TINYINT(1)` as a number and `DECIMAL` as a string, add these `types.byKind` entries to the mapper's `options`:

```json
{
  "types": {
    "byKind": {
      "boolean": { "value": "number" },
      "date": { "value": "Date" },
      "decimal": { "value": "string" },
      "timestamp": { "value": "Date" }
    }
  }
}
```

Use `"boolean"` instead if your driver casts `TINYINT(1)` to booleans. The facts assume the server defaults that the migration driver asserts: `sql_mode` `ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION` and `explicit_defaults_for_timestamp = ON`. Connect your application with the same settings, otherwise it can store zero dates or clipped numbers. `mysql2` returns `bigint` and `bigint unsigned` as imprecise numbers unless `supportBigNumbers` is set. Set it and match its representation with `"runtime": "bigint"` or a column override. `time` and `json` also need column overrides. A `TIMESTAMP` column ends in 2038, so its `CURRENT_TIMESTAMP` default stops working then. Generated table keys are unqualified, so a relation qualified with a database produces a `mysql.relation.default-database` warning: connect with that database as the default, or keep relations used by generated code unqualified. The [MySQL example](../apps/demo/examples/codegen-mysql/uncutsql.config.json) generates TypeScript types, Kysely types, Effect SQL models and Zod schemas from two tables and a view.

## DuckDB

> [!CAUTION]
> DuckDB is an [experimental dialect](../README.md#experimental-dialects): a proof of concept, not
> actively developed.

Set `"dialect": "@uncutsql/duckdb"` and accept it with `"experimentalDialect": "duckdb"` to generate from a DuckDB 2.0.1 schema. The mapper and generators are the same. For the `getRowObjectsJS()` representations of `@duckdb/node-api`, add these `types.byKind` entries to the mapper's `options`:

```json
{
  "types": {
    "byKind": {
      "date": { "value": "Date" },
      "decimal": { "value": "number" },
      "timestamp": { "value": "Date" }
    }
  }
}
```

The client returns `BIGINT`, `UBIGINT`, `HUGEINT` and `UHUGEINT` as `bigint` and the smaller integers as numbers, so the default `number` profile matches `INTEGER` keys. Use `"runtime": "bigint"` or column overrides for the 64- and 128-bit types. `TIME` arrives as a `bigint` of microseconds, so add `"time": { "value": "bigint" }` if you use it. Decimals arrive as doubles and lose digits beyond a double's precision. Lists, fixed-length arrays and structs map to readonly arrays and objects, and a `MAP` maps to an array of `{ key, value }` entries, as the client returns it. `INTERVAL` and `UNION` columns produce a `duckdb.type.opaque` warning and need column overrides. Generated table keys are unqualified, and DuckDB resolves an unqualified name only in `main`, so tables in other schemas produce a `duckdb.relation.search-path` warning. The [DuckDB example](../apps/demo/examples/codegen-duckdb/uncutsql.config.json) generates Kysely types and Effect SQL models from two tables with lists, a struct and a map, and a view.

## Enum columns

PostgreSQL enum (managed or external), MySQL `enum` and DuckDB `ENUM` columns, the latter also inside DuckDB lists, structs and maps, generate a union of string literals in declaration order, such as `"free" | "pro"`. MySQL `set` stays `string`. A column override takes precedence over the union, and the union over `types.byKind.text`. PostgreSQL enum arrays are not typed yet: they are opaque and need a column override.

To map them with the `text` representation instead (`string` by default), set this in the mapper's `options`:

```json
{ "types": { "allowedValues": "kind" } }
```

## Write limits

`insert` and `update` schemas check the values that a column type cannot store unchanged. The Zod and Effect generators print these checks. A check is printed only where it is exact for the representation, so it never refuses a value the database keeps as it is. Generated TypeScript types and Kysely output are unaffected.

| Column type                         | Representation       | Checked on writes                                                      |
| ----------------------------------- | -------------------- | ---------------------------------------------------------------------- |
| integer                             | `number`             | a safe integer, and each bound that is one                             |
| integer                             | `bigint`             | its bounds                                                             |
| integer with both bounds            | `string`             | the digits of the wider bound, no fraction                             |
| decimal with a precision and scale  | `number` or `string` | at most `precision − scale` integer digits and `scale` fraction digits |
| text with a length, such as varchar | `string`             | the length in code points                                              |

- **Select is unchanged apart from non-finite numbers.** `select` schemas carry no limits, so existing rows always read. A `number` column accepts `NaN`, `Infinity` or `-Infinity` only where its database keeps that value: PostgreSQL `real`, `double precision` and bare `numeric` keep all three, `numeric(p, s)` keeps `NaN`, and integers keep none; SQLite `REAL` and `NUMERIC` columns keep `Infinity` and `-Infinity`, and no SQLite column keeps `NaN`. Effect renders a number that keeps none as `Schema.Finite`. Non-finite numbers are checked with `limits: false` too.
- **Decimal numbers are checked as text.** A JavaScript number is checked on `String(v)`, the text the `pg` driver sends, so `1.005` is refused in a `numeric(12, 2)` column, which would round it to `1.01`. This assumes the driver sends numbers that way, as node-postgres does. If your driver sends them differently, convert the value to a decimal string first.
- **Decimal strings use plain notation.** `"12.50"` passes. Exponent notation such as `"1.25e1"`, `"NaN"` and text with surrounding spaces are refused although PostgreSQL parses them. More fraction digits than the scale are refused too, since PostgreSQL would round them.
- **SQLite declared lengths.** A `VARCHAR(n)`, `CHARACTER(n)` or `NVARCHAR(n)` column with a positive length checks `n` code points on writes. SQLite stores longer text without an error, so rows already longer still read, and `CAST` is not checked. `NUMERIC(p, s)` modifiers are not checked.
- **Conservative mode.** When several domains of a column share a representation, the column is limited only if they all give the same limits.
- **Not checked:** labelled text such as `uuid`, column overrides, external types, nested values (array elements, object and map entries) and literal unions, whose values are already exact.

To map shapes only (non-finite numbers are kept), set this in the mapper's `options`:

```json
{ "limits": false }
```

## Documentation comments

When the semantic schema carries table and column comments, they become JSDoc comments, which editors show on hover:

| Generator  | Table comment                         | Column comment               |
| ---------- | ------------------------------------- | ---------------------------- |
| Kysely     | the table interface and `DB` property | the interface property       |
| Effect SQL | the model class and `tables` entry    | the field in the model class |

PostgreSQL fills them from `COMMENT ON TABLE` and `COMMENT ON COLUMN`. The other dialects do not fill them yet.

Comment text is copied as written, except that line endings become `\n`, trailing spaces and surrounding blank lines are removed, and `*/` is written `*\/`. Nothing else is escaped, so editors interpret JSDoc tags: a comment with a line starting with `@deprecated` marks the property deprecated.

To generate without comments, set this in the mapper's `options`:

```json
{ "comments": false }
```

## Diagnostics and CI

Views produce qualified warnings and are omitted from `DB`. Unknown write facts, conflicting brand identities, unsupported representations and unrepresentable table keys produce errors. Warnings appear on stderr in both generation and check mode.

```sh
uncutsql codegen db          # publish the named generator
uncutsql codegen --check     # check every configured output
```

Use the second command after checking generated files into your application repository. Missing or different bytes exit 1 and report paths. A current file keeps its timestamp. The CLI preflights all selected outputs and protects schema inputs, config, migration locations and unowned files. A later I/O error lists written and pending files. Correct the error and rerun generation. Remove obsolete generated files manually after review. Invalid CLI usage exits 2.

## Extend the pipeline

A dialect supplies `resolveSemanticSchema` for a structural database schema. It owns facts such as nullability and key relationships. A mapper consumes those facts and supplies a versioned application contract. A generator consumes that contract and returns relative artifacts. The CLI owns configuration, plugin loading and publication. The [core plugin contracts](../libs/core/DEVELOPMENT.md#code-generation-extension-contracts) describe the named exports, option decoders and Effect error channels.

For example, compose the public plugins with a synthetic empty semantic schema. This runs the same mapper and generator in memory.

```ts
import { Effect } from "effect";

import { generator } from "@uncutsql/generator-kysely";
import { mapper } from "@uncutsql/typescript";

const output = await Effect.runPromise(
  Effect.gen(function* () {
    const mapped = yield* mapper.map({ relations: [] }, {});
    return yield* generator.generate(mapped.schema, { fileName: "types/db.ts" });
  }),
);
```

A compatible generator declares an input descriptor such as `{ id: typeScriptApplicationContract.id, versions: [typeScriptApplicationContract.version] }` (declare the exported `typeScriptApplicationContract` from `@uncutsql/typescript`, version 4), checks its input with `decodeTypeScriptApplicationSchema`, and decodes its own target options. Contract version 3 adds the `limited` atom, which wraps a `value` with `limits`: a generator renders `value`, and turns `limits` into checks when it validates at runtime. An optional `nonFinite` on a `number` primitive lists the extra values `NaN`, `Infinity` and `-Infinity` it accepts; a plain `number` is finite ([ADR 0052 Decision 1](adr/0052-type-limits.md#decision-1--the-contract-carries-limits-and-non-finite-numbers), [write limits](#write-limits)). Contract version 4 also carries facts of the database the mapper passes through unchanged: the
dialect, each table's keys and resolved foreign keys (with their constraint names), and each
column's declared domain (`database.declared`). A generator may read a fact for what it renders
that is not a representation, such as the ID column of a repository; the type of a column is
always the mapper's `select`, `insert` and `update`, never a reading of its domain
([ADR 0059](adr/0059-database-facts-in-the-application-contract.md)). Reuse mapped property names, operation types and named brand references. For CLI publication, start each artifact with the public `generatedFileHeader` from `@uncutsql/core` followed by a newline. The [multipart example](../apps/demo/examples/codegen/uncutsql.config.json) uses two profiles and both generator packages.
