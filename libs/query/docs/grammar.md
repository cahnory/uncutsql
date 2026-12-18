# The grammar

Every key a definition takes, object by object. [Reads](reads.md) and [writes](writes.md) show
them at work and explain the rules; this page lists them. The types and the runtime checker accept
the same definitions and refuse the others with the same message.

## Values

Wherever a value is read (a field, an operand, a column written), it is one of:

| Written                       | Meaning                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------ |
| `"author/first_name"`         | A path: a string is always a path, never a text (see [Paths](#paths)).         |
| `42`, `true`, `null`          | A number, a boolean or `null`, as written.                                     |
| `{ value: "draft" }`          | A literal: the way to write a text, or any literal.                            |
| `{ param: "id" }`             | A param, given when the definition runs. Its type comes from where it is used. |
| `{ <operator>: [...] }`       | An operator applied to its operands (see [Operators](#operators)).             |
| `{ <aggregate>: "comments" }` | An aggregate of a set of rows or values (see [Aggregates](#aggregates)).       |
| `{ from: ..., select: ... }`  | A node: rows read through a relation or from a table (see [Nodes](#nodes)).    |

A param's type comes from its position: the column it is compared with or written to, the other
operand of an arithmetic. Two params face to face are refused: nothing says what they are.

## Paths

A path walks from the current row, segment by segment, separated by `/`.

| Segment     | Meaning                                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| `name`      | A column, or a relation of the row's table.                                                                  |
| `.`         | The current row (optional: `"./id"` is `"id"`). In a grouped node, the rows of the group.                    |
| `..`        | The row one level up: the row a node is read under, or the row a nested write belongs to. Only at the start. |
| `/` (start) | The root: a path that starts with `/` reads a table (`"/posts"`), whatever the current row.                  |
| `$alias`    | A field of the node's own `select`, by its name.                                                             |
| `~new`      | The row proposed to an upsert, only in `onConflict.set` and `onConflict.where`.                              |

A column or a `one` relation gives one value, nullable when the relation is. A `many` relation or
`/` gives a set: a field is then a list, in the order of the walk, and an operand is aggregated or
tested with `in`.

## Queries

A query is an object of fields, read from the root:

```ts
db.query({
  user: { from: "users", where: { eq: ["id", { param: "id" }] }, select: { email: "email" } },
  postCount: { count: "posts" },
});
```

Each field is a [node](#nodes), or a single value of the root (an aggregate of a table).

## Nodes

A node reads rows: from a table at the root, through a relation inside a row.

| Key         | Takes                                                       | Meaning                                                                                                                                             |
| ----------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `from`      | a table at the root, a path to rows inside a row, or a node | Where the rows come from: `"users"` at the root, `"posts"` or `"author"` under a row, `"/posts"` for a table under a row, a [source](#sources).     |
| `select`    | `{ [field]: value }`                                        | The fields of each row: paths, nodes, aggregates, expressions.                                                                                      |
| `where`     | a boolean value                                             | The rows kept: only those it is `true` for. A `where` that fixes a key (`eq` on each of its columns) gives one row or `null`.                       |
| `orderBy`   | `[{ asc: value } \| { desc: value }, ...]`                  | The order of the rows: columns, `$alias`, expressions, never json. NULL sorts last. The key breaks ties; without `orderBy`, rows come in key order. |
| `limit`     | a non-negative integer, or a param                          | At most this many rows.                                                                                                                             |
| `offset`    | a non-negative integer, or a param                          | Skips this many rows. Needs an `orderBy` that covers a key.                                                                                         |
| `after`     | `[value, ...]`, one per `orderBy` item                      | The sort keys of the last row read: the rows after it (a page by cursor). Needs an `orderBy` that covers a key; replaces `offset`.                  |
| `groupBy`   | `[path, ...]`, at least one                                 | Groups the rows by these paths: the node's rows are its groups. See [groups](reads.md#groups).                                                      |
| `having`    | a boolean value                                             | The groups kept, over the `groupBy`'s values and the group's aggregates.                                                                            |
| `onMissing` | `"fail"`                                                    | On a node of the query's root: no row fails the run (`GraphMissingError`), and the result is never `null` or empty.                                 |
| `lock`      | `"update"`, `"noKeyUpdate"`, `"share"`, `"keyShare"`        | Locks the node's rows until the transaction ends. Only on a node read as a field, in a transaction. See [locks](locks.md).                          |
| `onLocked`  | `"wait"` (default), `"skip"`, `"fail"`                      | What to do with a row another transaction has locked. Needs a `lock`.                                                                               |

A node through a `one` relation gives one row or `null`; through a `many` relation or from a
table, a list.

### Sources

`from` takes a path or a node, a **source**: the node's rows are the source's rows, with its own
`where`, `groupBy`, `orderBy` and `limit` applied first (see [derived sources](reads.md#derived-sources)).
A source needs a `select`; its fields are the columns of the rows read from it, and they are
values: a column, an expression, an aggregate, never a set (a path through a `many` relation, a
node). Inside a source, `..` reads the row around the node that takes it.

A derived row keeps the keys and relations of its table that it copies. A field **copies a column**
when it is a plain path to a column of the source's table, renamed or not (`id: "id"`,
`postId: "id"`); an expression, an aggregate or a path through a relation copies nothing.

| Of the source     | Kept when                                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------------------------- |
| a key             | all its columns are copied, each by one field. A grouped source's key is the fields copying all its group keys. |
| a `one` relation  | all its foreign-key columns are copied.                                                                         |
| a `many` relation | it points at the table, and the key it references is kept.                                                      |

Any other relation is unknown on a derived row. Without a key, a node reads like a table without
one. A path may start at a source (`"$recent/id"`) but not go through one (`"$posts/$recent"`), and
`lock` and `onMissing` do not apply to a source.

## Operators

An operator is an object of one key, its operands in a list.

| Operator                              | Operands             | Gives                                                                                                        |
| ------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------ |
| `eq`, `neq`, `lt`, `lte`, `gt`, `gte` | two values           | A comparison: `boolean`, or `boolean \| null` when an operand may be NULL. Comparing with `null` is refused. |
| `isDistinct`, `isNotDistinct`         | two values           | A comparison where NULL is a value: never unknown.                                                           |
| `isNull`                              | one value            | Whether the value is NULL.                                                                                   |
| `and`, `or`                           | booleans             | The conjunction, the disjunction.                                                                            |
| `not`                                 | one boolean          | The negation, of a boolean that is never unknown.                                                            |
| `in`                                  | a value, a set       | Membership: the set is a list (`[1, { param: "a" }]`), a list param, or a path giving values.                |
| `startsWith`, `endsWith`, `contains`  | two texts            | Exact, case-sensitive text tests, with no pattern characters. There is no `like`.                            |
| `concat`                              | values               | The texts joined. A boolean reads `true` or `false`.                                                         |
| `add`, `sub`, `mul`, `div`            | at least two numbers | Arithmetic. Integers divide whole; `div` by zero gives `null`.                                               |
| `coalesce`                            | at least two values  | The first value that is not NULL.                                                                            |
| `required`                            | one value            | Asserts the value is there, for a column that cannot be NULL: if it is not, the write fails.                 |

## Aggregates

An aggregate is an object of one key, its operand a path to a set of rows or values.

| Aggregate            | Of           | Gives                                                                |
| -------------------- | ------------ | -------------------------------------------------------------------- |
| `count`              | rows, values | The number of rows, or of values that are not NULL.                  |
| `countDistinct`      | values       | The number of distinct values that are not NULL.                     |
| `exists`             | rows         | Whether there is at least one row: never unknown.                    |
| `sum`, `sumDistinct` | numbers      | The total, `null` over no value. `sumDistinct` adds each value once. |
| `avg`, `avgDistinct` | numbers      | The mean, an approximate `number`, `null` over no value.             |
| `min`, `max`         | values       | The smallest, the largest, `null` over no value.                     |

## Mutations

A mutation is a create, an update or a delete: its first key names the table.

### Create

```ts
db.mutation({
  create: "posts",
  values: { user_id: { param: "userId" }, content: { param: "content" } },
});
```

| Key          | Takes                       | Meaning                                                                                                                                                                       |
| ------------ | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`     | a table                     | The table the rows are created in.                                                                                                                                            |
| `from`       | a path or a node            | Create from rows: one row for each row of this [source](#sources) (`INSERT ... SELECT`).                                                                                      |
| `values`     | a row, or a list of rows    | The row's columns and relations (see [Rows](#rows-values-and-set)). A list creates several rows. With `from`: one row, whose values read the source's fields, no nested rows. |
| `onConflict` | [`onConflict`](#onconflict) | What to do with a row whose key is taken: an upsert. With `from`: `set: "nothing"` only, and a source with a key.                                                             |
| `select`     | `{ [field]: value }`        | The fields read back from the rows written. Without it, the mutation gives counts.                                                                                            |

A create with `from` takes no `onMissing` and no `lock`. It may also sit under a `many` relation
of one parent row (`create: { from, values }`). See [writes](writes.md#create-from-rows).

### Update

```ts
db.mutation({
  update: "posts",
  where: { eq: ["id", { param: "id" }] },
  set: { likes: { add: ["likes", 1] } },
});
```

| Key         | Takes                                      | Meaning                                                                                                |
| ----------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `update`    | a table                                    | The table whose rows are updated.                                                                      |
| `set`       | a row                                      | The columns written and the writes through relations (see [Rows](#rows-values-and-set)). At least one. |
| `where`     | a boolean value                            | Required: the rows updated. `where: true` updates every row, on purpose.                               |
| `orderBy`   | `[{ asc: value } \| { desc: value }, ...]` | With `limit` only: which rows come first. Covers a key.                                                |
| `limit`     | a non-negative integer, or a param         | At most this many rows, the first in `orderBy`.                                                        |
| `onMissing` | `"fail"`                                   | No row matched fails the run (`GraphMissingError`) and rolls back what it wrote.                       |
| `select`    | `{ [field]: value }`                       | The fields read back from the rows updated. Without it, the mutation gives counts.                     |

### Delete

```ts
db.mutation({ delete: "comments", where: { eq: ["post_id", { param: "postId" }] } });
```

| Key         | Takes                                      | Meaning                                                                  |
| ----------- | ------------------------------------------ | ------------------------------------------------------------------------ |
| `delete`    | a table                                    | The table whose rows are deleted.                                        |
| `where`     | a boolean value                            | Required: the rows deleted. `where: true` deletes every row, on purpose. |
| `orderBy`   | `[{ asc: value } \| { desc: value }, ...]` | With `limit` only: which rows come first. Covers a key.                  |
| `limit`     | a non-negative integer, or a param         | At most this many rows, the first in `orderBy`.                          |
| `onMissing` | `"fail"`                                   | No row matched fails the run (`GraphMissingError`).                      |
| `select`    | `{ [field]: value }`                       | The fields of the rows deleted, read from their own columns.             |

What happens to the rows of a deleted row is the `ON DELETE` of the schema's foreign keys.

### `onConflict`

| Key     | Takes                                 | Meaning                                                                                         |
| ------- | ------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `on`    | `[column, ...]`                       | The key whose conflict is handled.                                                              |
| `set`   | `"nothing"`, or `{ [column]: value }` | `"nothing"` keeps the existing row as it is; columns update it. `~new` reads the proposed row.  |
| `where` | a boolean value                       | With columns in `set`: the existing row is updated only when it holds, kept as it is otherwise. |

## Rows: `values` and `set`

A row is an object whose keys are the table's columns and relations. A column takes a value. A
relation takes the writes through it, an object of these keys, depending on where it is written and
which side of the foreign key the row is on:

| Key          | Takes                                    | In `values` (create) | In `set` (update)            | Meaning                                                                                                                      |
| ------------ | ---------------------------------------- | -------------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `create`     | a list of rows (`many`), one row (`one`) | ✓                    | ✓                            | Creates the related rows. A `one` relation whose key the row holds creates its row first, and its key fills the foreign key. |
| `onConflict` | [`onConflict`](#onconflict)              | with `create`        | with `create`                | An upsert of the rows `create` writes. Through a `one` relation, an existing row kept as it is is taken (`connectOrCreate`). |
| `connect`    | `{ where, onMissing? }`                  | ✓                    | ✓                            | Gives the row's key to existing rows (`many`), or takes an existing row's key (`one` whose key the row holds).               |
| `disconnect` | `{ where? }`                             |                      | `many`                       | Sets the foreign key of the related rows to NULL: all of them, or those `where` keeps.                                       |
| `update`     | `{ set, where? }`                        |                      | rows that hold the row's key | Updates the related rows: all of them, or those `where` keeps. `set` is a row, with its own relations.                       |
| `delete`     | `{ where? }`                             |                      | rows that hold the row's key | Deletes the related rows: all of them, or those `where` keeps.                                                               |

`connect.where` fixes a key of the related table when it takes one row. `connect.onMissing`, for
a `one` relation whose key the row holds, says what to do when no row matches: `"fail"` (the
default, `GraphMissingError`) or `{ create: row }`. In the `set` of an update, the writes of one
relation run in this order: `delete`, `update`, `disconnect`, `connect`, `create`.

`..` reads the row the related rows belong to. A row created first for its row (the `one`
relation whose key the row holds) cannot read it: it does not exist yet. See
[writes](writes.md#nested-rows) for what each context reads.

## Results

| Definition                  | Gives                                                                                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| a query                     | An object of its fields: one row or `null`, a list, or a value, each typed from the schema.                                                |
| a mutation with `select`    | The rows written, read back: one row or `null` when it writes one row (a create of one row, a `where` that fixes a key), a list otherwise. |
| a mutation without `select` | The number of rows written, or `{ count, values }` / `{ count, set }` with the counts of what it wrote through relations.                  |

See [results and statements](writes.md#results-and-statements) for the counts, and
[running definitions](running.md) for `ResultOf` and `ParamsOf`.

## Fragments

A `select`, a `where`, the `values` of a create or the `set` of an update can be written apart from
the definition that uses it, and checked where it is written with `satisfies`:

```ts
import { database } from "@uncutsql/query";
import type { SelectOf, SetOf, TableName, ValuesOf, WhereOf } from "@uncutsql/query";

export const db = database(schema);
export type Select<T extends TableName<typeof db>> = SelectOf<typeof db, T>;
export type Values<T extends TableName<typeof db>> = ValuesOf<typeof db, T>;

const userFields = {
  id: "id",
  name: "first_name",
  posts: { from: "posts", select: { id: "id" }, where: { gt: ["likes", 10] } },
} as const satisfies Select<"users">;

db.query({ users: { from: "users", select: userFields } });
```

| Type                      | For                                                                            |
| ------------------------- | ------------------------------------------------------------------------------ |
| `SelectOf<D, T, Parent?>` | The `select` of a node on `T`. `Parent`: the table of the row above, for `..`. |
| `WhereOf<D, T, Parent?>`  | A boolean value on the rows of `T`: a `where`, a `having`, an operand.         |
| `ValuesOf<D, T>`          | One row of the `values` of a create of `T` (a list: `ValuesOf<D, T>[]`).       |
| `SourceValuesOf<D, T>`    | The `values` of a create of `T` with `from`: they read the source's fields.    |
| `SetOf<D, T>`             | The `set` of an update of `T`.                                                 |
| `TableName<D>`            | The tables of the database.                                                    |

What a fragment gives and takes, without a definition that reads it: the same row and the same
params as the definition would have. The fragment must be written `as const`.

```ts
import type { ParamsOfWhere, RowOfSelect, RowOfTable } from "@uncutsql/query";

type UserRow = RowOfSelect<typeof db, "users", typeof userFields>;
// { id: number; name: string; posts: { id: number }[] }
type User = RowOfTable<typeof db, "users">;
// { email: string; first_name: string; id: number; nickname: string | null }

const popular = { gt: ["likes", { param: "min" }] } as const satisfies WhereOf<typeof db, "posts">;
type PopularParams = ParamsOfWhere<typeof db, "posts", typeof popular>; // { min: number }
```

| Type                                 | Gives                                                   |
| ------------------------------------ | ------------------------------------------------------- |
| `RowOfSelect<D, T, Sel, Parent?>`    | The row a `select` of `T` gives.                        |
| `RowOfTable<D, T>`                   | A row of `T` with all its columns, as a query reads it. |
| `ParamsOfSelect<D, T, Sel, Parent?>` | The params a `select` takes.                            |
| `ParamsOfWhere<D, T, W, Parent?>`    | The params a `where` takes.                             |
| `ParamsOfValues<D, T, V>`            | The params a row of `values` takes.                     |
| `ParamsOfSet<D, T, S>`               | The params a `set` takes.                               |

`D` is the type of the database (`typeof db`). The generated schema module also exports each of
these types bound to its schema, without `D`: `SelectOf<"users">`, `RowOfTable<"users">`,
`TableName`. Import them from the module beside `schema`; the database itself stays yours to
create, with its targets:

```ts
import { database } from "@uncutsql/query";

import { schema } from "./graph-schema.ts";
import type { RowOfSelect, SelectOf } from "./graph-schema.ts";

export const db = database(schema);

const userFields = { id: "id", name: "first_name" } as const satisfies SelectOf<"users">;
type UserRow = RowOfSelect<"users", typeof userFields>; // { id: number; name: string }
```

These types are fixed by the table, not computed from
the fragment: they check what the table alone decides, and leave the rest to the definition that
uses the fragment, which checks it again completely.

| Checked where the fragment is written                                       | Checked only by the definition that uses it                                |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Columns and relations, paths up to two relations                            | Longer paths, and the field an `$alias` names                              |
| The kinds of operands: a comparison of a number with a text, a sum of texts | NULL: a nullable value into a NOT NULL column, `neq` on a nullable operand |
| Nodes: their `from` and their keys                                          | Grouping: a field neither grouped by nor aggregated                        |
| The columns a create must, may or cannot write, those an update can write   | Keys: `offset` and `after` without an `orderBy` that covers one            |
| `null` into a NOT NULL column                                               | A param used with two types, a real into an integer column                 |
| A [source](#sources), against its table                                     | The paths of the node that reads a source, against the source's fields     |

A create that gives a foreign key through its relation (`author: { connect: ... }`) may leave that
key out: the fragment does not know which of the two is written. The fields of a source are those
of its `select`, written in the fragment itself: a type fixed by the table cannot know them, so any
path is accepted on a row read from a source, and in `SourceValuesOf`.
