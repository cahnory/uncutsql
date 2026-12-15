# The schema

The graph schema is derived from the SQL, never written by hand. In an UncutSQL project,
`@uncutsql/generator-query` writes it with `uncutsql codegen`, from the mapper your other generators
use:

```json
{
  "dialect": "@uncutsql/postgresql",
  "schema": "./schema",
  "mappers": { "application": { "plugin": "@uncutsql/typescript" } },
  "generators": {
    "db": {
      "plugin": "@uncutsql/generator-kysely",
      "mapper": "application",
      "output": "./generated"
    },
    "query": {
      "plugin": "@uncutsql/generator-query",
      "mapper": "application",
      "output": "./generated"
    }
  }
}
```

It writes `generated/graph-schema.ts` (`"options": { "fileName": "..." }` names it otherwise). The
columns are read and written as the mapper decides, so the definitions of `@uncutsql/query` and the
types of the other generators agree on what each column is: integers as `bigint`, timestamps as
`Date`, branded keys, literal unions. The generator reads the database's facts the mapper passes
through ([ADR 0059](../../../docs/adr/0059-database-facts-in-the-application-contract.md)): keys,
foreign keys, each column's declared domain, the dialect (SQLite or PostgreSQL).

Without the CLI, `graphSchemaFromSql` derives it in a script (it loads the TypeScript mapper when
it runs, so an application that only runs definitions never loads the TypeScript compiler):

```ts
import { writeFileSync } from "node:fs";

import { Effect } from "effect";

import { graphSchemaFromSql, renderGraphSchemaModule } from "@uncutsql/query";
import { dialect } from "@uncutsql/sqlite";

const { schema } = await Effect.runPromise(graphSchemaFromSql(dialect, sql));
writeFileSync("graph-schema.ts", renderGraphSchemaModule(schema));
```

`graphSchemaFromSql(dialect, sql)` replays a schema (or migrations in order) with a dialect, maps
it with `@uncutsql/typescript` and returns the graph schema: columns, nullability, defaults,
generated columns, keys (the primary key, unique constraints, unique indexes without `WHERE`), one
relation per side of each foreign key, and the dialect it is replayed by. Both ways name the same
way:

- The side that holds the key is named by its constraint (`CONSTRAINT author FOREIGN KEY (user_id)
  ...` gives `author`), or by its column without `_id`; the other side by the table that holds the
  key.
- A table is named by its SQL name, or by its namespace and its name when several PostgreSQL
  namespaces hold that name (`public.users`, `audit.users`).

`renderGraphSchemaModule(schema)` writes it as the TypeScript module that `database(schema)` types
its definitions from.

`graphSchemaFromSql(dialect, sql, { typescript: profile })` takes the options of a
[@uncutsql/typescript](../../typescript/README.md) mapper, as codegen takes the project's; without
them, values come as JSON gives them, without brands. Results and params follow the profile.

## The model

The generated module exports `schema`, a `GraphSchema` literal. Applications read it rarely: the
types do, to check definitions. Tools that build on the graph read these fields.

### `GraphSchema`

| Field     | Type                             | Meaning                                                    |
| --------- | -------------------------------- | ---------------------------------------------------------- |
| `dialect` | `"sqlite" \| "postgresql"`       | The dialect whose SQL the schema is replayed from.         |
| `tables`  | `{ [name: string]: GraphTable }` | The tables, by their name in the graph (see `name` below). |

### `GraphTable`

| Field       | Type                                | Meaning                                                                                                                            |
| ----------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `columns`   | `{ [name: string]: GraphColumn }`   | The columns, by their SQL name.                                                                                                    |
| `keys`      | `readonly (readonly string[])[]`    | The primary key first, then the unique keys (a unique index without `WHERE` is one), as column names. Empty: the table has no key. |
| `relations` | `{ [name: string]: GraphRelation }` | The relations, one for each side of each foreign key (see the naming above).                                                       |
| `name`      | `string?`                           | The SQL name, when the graph names the table otherwise (`audit.users`).                                                            |
| `schema`    | `string?`                           | The namespace that holds the table, when the dialect has one.                                                                      |

A table without a key is read and written, but a write's `select` reads only the written row's
columns (`RETURNING`), and `offset`, `after` and a mutation's `limit` need a key.

### `GraphColumn`

| Field      | Type                                      | Meaning                                                                                            |
| ---------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `type`     | `GraphColumnType`                         | What the column holds, from its declared domain.                                                   |
| `nullable` | `boolean`                                 | Whether a read may give `null`.                                                                    |
| `insert`   | `"required" \| "optional" \| "forbidden"` | A create must write it (`NOT NULL` without default), may (a default), or cannot (generated).       |
| `update`   | `boolean`                                 | Whether an update can write it (`false` for a generated column).                                   |
| `read`     | `GraphRead?`                              | The JavaScript value a profile reads and writes it as. Absent: the value as JSON gives it.         |
| `wide`     | `true?`                                   | An integer that may go beyond 2^53: it travels as text and is checked when decoded, never rounded. |

`GraphColumnType` is one of:

| Type        | Values                                                        |
| ----------- | ------------------------------------------------------------- |
| `integer`   | whole numbers (`number`, or `bigint` with a profile)          |
| `real`      | floating-point numbers                                        |
| `decimal`   | exact decimals, carried as text                               |
| `text`      | strings                                                       |
| `boolean`   | booleans                                                      |
| `date`      | dates (`string`, or `Date` with a profile)                    |
| `time`      | times of day, as text                                         |
| `timestamp` | instants (`string`, or `Date` with a profile)                 |
| `binary`    | bytes (`Uint8Array`)                                          |
| `json`      | the parsed JSON value                                         |
| `opaque`    | a domain the graph does not know: read as the driver gives it |

### `GraphRead`

| Field      | Type                                                                  | Meaning                                                             |
| ---------- | --------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `as`       | `"bigint" \| "number" \| "string" \| "boolean" \| "date" \| "binary"` | The JavaScript value (`date` is `Date`, `binary` `Uint8Array`).     |
| `brand`    | `string?`                                                             | A brand identity: the value is `Brand<T, identity>` in the types.   |
| `literals` | `readonly (number \| string)[]?`                                      | The only values the column holds: a union of literals in the types. |

### `GraphRelation`

| Field         | Type                          | Meaning                                                                                                       |
| ------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `cardinality` | `"one" \| "many"`             | A `one` relation leads to a row or none, a `many` relation to rows.                                           |
| `foreignKey`  | `"local" \| "target"`         | Which side holds the foreign key: the row (`local`, the side named after the constraint) or the related rows. |
| `nullable`    | `boolean`                     | A `one` relation may have no row (a nullable foreign key, or the reverse side of a 1–1).                      |
| `on`          | `readonly [string, string][]` | Column pairs `[local, target]`: the related rows are those whose target columns equal the row's local ones.   |
| `table`       | `string`                      | The related table, by its name in the graph.                                                                  |

## Functions

| Function                                       | Gives                                                                                                                                               |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `graphSchemaOf(contract, { reads })`           | The graph schema of a TypeScript application contract, or a `GraphSchemaError`. `reads`: apply the mapper's representations. The generator uses it. |
| `graphSchemaFromSql(dialect, sql, options?)`   | An Effect of `{ schema, diagnostics }`: the graph schema of a SQL script, replayed by a dialect. `options.typescript`: a mapper profile.            |
| `renderGraphSchemaModule(schema, importFrom?)` | The TypeScript module that exports `schema` (`importFrom`: where `GraphSchema` is imported from, `@uncutsql/query` by default).                     |

A `GraphSchemaDiagnostic` (`{ message, severity }`) reports what the graph leaves out: a view, a
relation whose name is taken, a representation it cannot decode. A `GraphSchemaError` is a dialect
the graph does not compile for, or one that gives no semantic facts.
