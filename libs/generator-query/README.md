# @uncutsql/generator-query

The generator of `uncutsql codegen` that writes the graph schema module of
[`@uncutsql/query`](../query/README.md): the tables, columns, keys and relations your SQL declares,
as the TypeScript module `database(schema)` types its definitions from.

## Setup

```sh
npm install --save-dev @uncutsql/cli @uncutsql/sqlite @uncutsql/generator-query
npm install @uncutsql/query @uncutsql/typescript effect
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
branded keys), so it agrees with the project's other generators.

Without the CLI, `graphSchemaFromSql` and `renderGraphSchemaModule` of `@uncutsql/query` derive
the same module in a script (see [its reference](../query/REFERENCE.md#the-schema)).

## Diagnostics

Beside the mapper's, the generator reports what the graph leaves out: a relation whose name is
taken by a column or another relation, a representation the graph cannot decode.
