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
    "schemas": {
      "plugin": "@uncutsql/generator-zod",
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
`Date`, branded keys, literal unions. A key that the Zod schemas parse from a request is the key a
query's params take. The generator reads the database's facts the mapper passes
through ([ADR 0059](../../../docs/adr/0059-database-facts-in-the-application-contract.md)): keys,
foreign keys, each column's declared domain, the dialect (SQLite or PostgreSQL).

Beside `schema`, the module exports the [fragment types](grammar.md#fragments) bound to it:
`SelectOf<"users">` for `SelectOf<typeof db, "users">`, and so on for every fragment type and
`TableName`. It does not create the database: `database(schema, options)` stays in the application,
which chooses its targets.

`@uncutsql/query` never derives the schema: it receives the module the generator writes, and
depends neither on the generator nor on the mapper. Without the CLI, the generator's
`graphSchemaFromSql` derives the same module in a script (see
[@uncutsql/generator-query](../../generator-query/README.md)).

The schema holds the columns, nullability, defaults, generated columns, keys (the primary key,
unique constraints, unique indexes without `WHERE`), one relation per side of each foreign key, and
the dialect it is replayed by. It names them this way:

- The side that holds the key is named by its constraint (`CONSTRAINT author FOREIGN KEY (user_id)
  ...` gives `author`), or by its column without `_id`; the other side by the table that holds the
  key.
- A table is named by its SQL name, or by its namespace and its name when several PostgreSQL
  namespaces hold that name (`public.users`, `audit.users`).

## The types of the columns

The module declares, beside `schema`, the TypeScript type the mapper gives each column read with a
representation: `Brand`, the mapper's named types (`PostsId`), and `Columns`, the types by table and
column. Results and params take them as they are, so a key read by a query is the key the other
generators type:

```ts
// generated
export type Brand<Base, Identity extends string> = Base & { readonly "~uncutsql/brand": Identity };
export type PostsId = Brand<bigint, '["column",null,"main",null,"posts","id"]'>;
export type Columns = {
  readonly posts: { readonly id: PostsId; readonly likes: bigint /* ... */ };
};
const graph = {/* ... */} as const satisfies GraphSchema;
export const schema: typeof graph & { readonly "~columns"?: Columns } = graph;
```

`Brand` is declared in the module, so the application needs no other package for it; with the
mapper's `branding.property: "symbol"`, it is imported from `@uncutsql/typescript` instead (see its
[branding](../../typescript/README.md)). A module without a profile has no `Columns`: each column
is typed after its `type`, as JSON gives it.

## The model

The generated module exports `schema`, a `GraphSchema` literal. Applications read it rarely: the
types do, to check definitions. Tools that build on the graph read these fields.

### `GraphSchema`

| Field      | Type                                                  | Meaning                                                                                |
| ---------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `dialect`  | `"sqlite" \| "postgresql"`                            | The dialect whose SQL the schema is replayed from.                                     |
| `tables`   | `{ [name: string]: GraphTable }`                      | The tables, by their name in the graph (see `name` below).                             |
| `~columns` | `{ [table: string]: { [column: string]: unknown } }?` | Type only, never at runtime: the TypeScript type of each column (see the types above). |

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

| Field      | Type                                                                  | Meaning                                                            |
| ---------- | --------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `as`       | `"bigint" \| "number" \| "string" \| "boolean" \| "date" \| "binary"` | The JavaScript value (`date` is `Date`, `binary` `Uint8Array`).    |
| `literals` | `readonly (number \| string)[]?`                                      | The only values the column holds: a value outside them is refused. |

### `GraphRelation`

| Field         | Type                          | Meaning                                                                                                       |
| ------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `cardinality` | `"one" \| "many"`             | A `one` relation leads to a row or none, a `many` relation to rows.                                           |
| `foreignKey`  | `"local" \| "target"`         | Which side holds the foreign key: the row (`local`, the side named after the constraint) or the related rows. |
| `nullable`    | `boolean`                     | A `one` relation may have no row (a nullable foreign key, or the reverse side of a 1–1).                      |
| `on`          | `readonly [string, string][]` | Column pairs `[local, target]`: the related rows are those whose target columns equal the row's local ones.   |
| `table`       | `string`                      | The related table, by its name in the graph.                                                                  |
