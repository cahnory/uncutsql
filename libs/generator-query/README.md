# @uncutsql/generator-query

The generator of `uncutsql codegen` that writes the graph schema module of
[`@uncutsql/query`](../query/README.md): the tables, columns, keys and relations your SQL declares,
as the TypeScript module `database(schema)` types its definitions from.

## Setup

```sh
npm install --save-dev @uncutsql/cli @uncutsql/sqlite @uncutsql/generator-query
npm install @uncutsql/query effect
```

```json
{
  "dialect": "@uncutsql/sqlite",
  "schema": "./schema",
  "mappers": {
    "app": { "plugin": "@uncutsql/typescript" }
  },
  "generators": {
    "query": {
      "plugin": "@uncutsql/generator-query",
      "mapper": "app",
      "output": "./src/generated"
    }
  }
}
```

`uncutsql codegen query` writes `src/generated/graph-schema.ts`. The graph schema reads the
representations the project's mapper decides (its profile: `bigint` integers, `Date` timestamps,
branded keys), and the module declares the TypeScript type of each column as the mapper gives it,
so the definitions of `@uncutsql/query` and the project's other generators agree on every column
(see [the schema](../query/docs/schema.md)).

The module also exports the fragment types of `@uncutsql/query` bound to its schema (`SelectOf<"users">`,
`RowOfTable<"users">`, `TableName`...), so the application writes fragments without repeating
`typeof db`. It leaves `database(schema, options)` to the application, which chooses its targets.

The generator does not depend on `@uncutsql/query`, and `@uncutsql/query` does not depend on it:
the module it writes imports the types of `@uncutsql/query` (`import type * as Query`) and checks
the schema with `satisfies Query.GraphSchema`, where the application compiles it. The module declares `Brand` itself;
with the mapper's `branding.property: "symbol"`, it imports it from `@uncutsql/typescript`, which
the application then installs.

## Without the CLI

`graphSchemaFromSql` replays a schema (or migrations in order) with a dialect, maps it with the
mapper you give it, as the CLI is given the project's, and derives the same schema, which
`renderGraphSchemaModule` writes as the module:

```ts
import { writeFileSync } from "node:fs";

import { Effect, Result } from "effect";

import { graphSchemaFromSql, renderGraphSchemaModule } from "@uncutsql/generator-query";
import { dialect } from "@uncutsql/sqlite";
import { mapper } from "@uncutsql/typescript";

const derived = await Effect.runPromise(
  graphSchemaFromSql(dialect, sql, { mapper, typescript: { runtime: "bigint" } }),
);
writeFileSync("graph-schema.ts", Result.getOrThrow(renderGraphSchemaModule(derived)));
```

Without `typescript` options, values come as JSON gives them, without brands, and the module
declares no column types.

| Function                                        | Gives                                                                                                                                                                                                                        |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `graphSchemaFromSql(dialect, sql, options)`     | An Effect of `{ schema, types, diagnostics }`: the graph schema of a SQL script, replayed by a dialect, and its columns' types. `options.mapper`: the `mapper` of `@uncutsql/typescript`; `options.typescript`: its profile. |
| `graphSchemaOf(contract, { reads })`            | The same from a TypeScript application contract, or a `GraphSchemaError`. `reads`: apply the mapper's representations and keep the columns' types. The generator uses it.                                                    |
| `renderGraphSchemaModule(derived, importFrom?)` | A `Result` of the module that exports `schema` (`importFrom`: where `GraphSchema` is imported from, `@uncutsql/query` by default).                                                                                           |

## Virtual tables

SQLite virtual tables of the modules UncutSQL knows are tables of the graph. A query reads their
hidden columns (`rowid`, `rank`) by name; no write takes them, and `RowOfTable` leaves them out.

Writing them through the graph is limited by SQLite: it refuses the updates and deletes, and a
created row reads back `rowid` as `-1` (the `id` of an R*Tree as `null`).

## Diagnostics

Beside the mapper's, the generator reports what the graph leaves out: a view, a relation whose
name is taken by a column or another relation, a representation the graph cannot decode. A
`GraphSchemaError` is a dialect the graph does not compile for, or one that gives no semantic
facts.
