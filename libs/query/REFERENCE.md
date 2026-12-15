# @uncutsql/query reference

What [the README](README.md) shows, in detail. [DEVELOPMENT.md](DEVELOPMENT.md) holds the grammar's
rules, how it compiles, and what v1 leaves out.

- [The schema](#the-schema)
- [Reads](#reads)
- [Writes](#writes)
- [Running and errors](#running-and-errors)
- [Transactions](#transactions)
- [Executors and dialects](#executors-and-dialects)
- [Locks](#locks)

## The schema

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
through ([ADR 0059](../../docs/adr/0059-database-facts-in-the-application-contract.md)): keys,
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
[@uncutsql/typescript](../typescript/README.md) mapper, as codegen takes the project's; without
them, values come as JSON gives them, without brands. Results and params follow the profile.

## Reads

Rows come in key order unless an orderBy says otherwise, and the key breaks its ties. A `where` that
fixes a key (`eq` on each of its columns) gives one row or `null`. A division by zero gives `null`.
There is no `like`: its case folding and escapes differ between SQLite and PostgreSQL. A result is
never rounded: decimals are strings, and an integer that a `number` cannot hold exactly fails the
read instead of coming back wrong.

Aggregates: `count`, `countDistinct`, `sum`, `sumDistinct`, `avg` and `avgDistinct` (an
approximate `number`), `min`, `max`, `exists`. The `...Distinct` ones take each value once.

`onMissing: "fail"` on a node of the query's root fails the run with a `GraphMissingError` when the
node has no row: the row is then never `null`, the list never empty (`[Row, ...Row[]]`). Inside a row's fields, a missing
row would fail all the others: the node is refused there.

```ts
db.query({
  user: {
    from: "users",
    where: { eq: ["id", { param: "id" }] },
    select: { id: "id", email: "email" },
    onMissing: "fail",
  },
}); // { user: { id: number; email: string } }
```

### Pages

A page can start after the last row read instead of an `offset`: `after` takes its sort keys, one
per `orderBy` item, and NULL keeps sorting last. Both need an orderBy that covers a key.

```ts
db.query({
  users: {
    from: "users",
    orderBy: [{ asc: "nickname" }, { asc: "id" }],
    after: [{ param: "nickname" }, { param: "id" }], // nickname: string | null, id: number
    limit: 20,
    select: { id: "id", nickname: "nickname" },
  },
});
```

### Groups

A node can group its rows: its rows are then its groups. A path the `groupBy` lists is a value, `.`
is the group's rows, any other column is aggregated:

```ts
db.query({
  byAuthor: {
    from: "posts",
    groupBy: ["user_id", "author/first_name"], // by value: group by the key to group by author
    having: { gt: [{ count: "." }, 1] },
    orderBy: [{ desc: { sum: "likes" } }], // then by the groupBy's values
    select: {
      author: "author/first_name",
      posts: { count: "." },
      likes: { sum: "likes" },
      // A group has no relation: a node from the root reads its keys with `..`.
      best: {
        from: "/posts",
        where: { eq: ["user_id", "../user_id"] },
        orderBy: [{ desc: "likes" }, { asc: "id" }],
        limit: 3,
        select: { id: "id" },
      },
    },
  },
});
// { byAuthor: { author: string; posts: number; likes: number | null; best: { id: number }[] }[] }
```

`where` keeps rows before they are grouped, `having` keeps groups. The groups come in the order of
their keys, which also break the orderBy's ties; `offset` and `after` need an orderBy that covers
every key of the `groupBy`.

### Composing definitions

An optional key written `undefined` is absent, so a definition can be composed with conditions
(`limit: pageSize`, `where: byId ? ({ eq: [...] } as const) : undefined`). The types follow: a
`where` that may be absent fixes no key, a `select` that may be absent adds `number` to a mutation's
result, and the params of such a key are optional. TypeScript keeps literal types through a
ternary only with `as const`.

## Writes

```ts
db.mutation({
  create: "documents",
  values: { id: { param: "id" }, body: { param: "body" }, version: { param: "version" } },
  // Updates the existing row only when the proposed one is newer, else keeps it and returns null.
  onConflict: {
    on: ["id"],
    set: { body: "~new/body" },
    where: { gt: ["~new/version", "version"] },
  },
});
```

### Reading through the row's relations

An update's `set` reads through the row's relations, in its own statement: the value of a `one`
relation, an aggregate of a `many` one.

```ts
db.mutation({
  update: "posts",
  where: true,
  set: {
    likes: { count: "comments" },
    content: { concat: ["author/first_name", { value: ": " }, "content"] },
  },
});
```

- A relation is read as the update leaves the row: joined on the foreign key the same `set`
  writes, if it writes it. The row's own columns read as they were, as in SQL.
- A `one` relation that may have no row gives a value that may be `null`: written into a `NOT NULL`
  column, it needs `coalesce` or `required`. An aggregate of no rows is `null` too, except `count`.
- A number that may not be whole (`avg`, a real or a decimal column) is refused in an integer
  column: each database would round it or refuse it its own way.
- Only through the row's relations: not a table from the root (`/posts`).
- Beside writes through relations (its own, or an update of related rows), a column read through a
  relation sees them done: it is written last, by the row's key, once every write through relations
  of the mutation is done, the deepest level first. Such a column reads the row's other columns as
  they were, so it cannot read one that the row's own statement writes, nor `..` (left out of v1);
  the rows written through relations read it, with `..`, as it was. Its table needs a key.

```ts
db.mutation({
  update: "posts",
  where: { eq: ["id", { param: "id" }] },
  set: {
    comments: { delete: { where: { eq: ["user_id", { param: "banned" }] } } },
    likes: { count: "comments" }, // counted after the delete
  },
});
```

- An `onConflict` reads through the `one` relations of the existing row, and of the proposed one
  (`~new/author/name`, by the foreign key it proposes).

A create's `values` read through the row's `one` relations, reached by the foreign key the row is
given: in its values, from its parent row, or from the row of a relation created first. A value is
fixed as the row is created, an order line's price for instance:

```ts
db.mutation({
  create: "posts",
  values: {
    user_id: { param: "userId" },
    content: { concat: ["author/first_name", { value: "'s post" }] },
    comments: {
      create: [
        { user_id: { param: "userId" }, message: { concat: [{ value: "re: " }, "post/content"] } },
      ],
    },
  },
});
```

A `one` relation whose foreign key the row is not given is refused: it would lead to no row, or to
the default's. A `many` relation is too (a row being created has no related rows yet), and so is a
table from the root.

A value kept up to date on every write belongs in a trigger, in the SQL; a value only shown is
read (`{ count: "comments" }` in a query). Reading through relations in `set` is for recounts and
values fixed on purpose.

### Nested rows

A row is created with the rows of its relations: a list through a `many` relation, one row through
a `one` relation. The row a `one` relation refers to is created first and its key fills the foreign
key, so `..` cannot read the row it belongs to; a row that refers to the new one (a `many`
relation, a profile in a 1–1) is created after it, with the foreign key filled. A relation takes
the mutations of its table without naming it: `{ create }`, a list through a `many` relation, one
row through a `one` relation, and `onConflict` beside it, as at the root beside `values`:

```ts
db.mutation({
  create: "articles",
  values: {
    title: { param: "title" },
    author: { create: { email: { param: "email" }, name: { param: "name" } } }, // created first
    category: {
      // An existing category of that name is taken as it is, or a new one is created.
      create: { name: { param: "category" } },
      onConflict: { on: ["name"], set: "nothing" },
    },
  },
});
```

The row of a `one` relation whose key the row holds must come back, or the foreign key would have
nothing to take. When its `onConflict` leaves the existing row as it is (`set: "nothing"`, or a
`where` that keeps it), that row is read back by the conflict's key, which its values must give:
`connectOrCreate`, without writing the existing row. A `set` takes it in the same statement, but it
is a real `UPDATE`, even when it writes the same values: the row's update triggers run, and
PostgreSQL writes a new version of the row.

Such a relation also takes an existing row by any key: `connect: { where }`, whose `where` fixes a
key of its table. When no row matches, the run fails with a `GraphMissingError`, or `onMissing`
creates it:

```ts
db.mutation({
  create: "articles",
  values: {
    title: { param: "title" },
    author: {
      connect: {
        where: { eq: ["email", { param: "email" }] },
        onMissing: { create: { email: { param: "email" }, name: { param: "name" } } },
      },
    },
  },
});
```

An update takes them too, at its root: `connect` (with `onMissing`) or `create` of a `one` relation
whose foreign key the row holds writes that row first, then fills the key; a path through it in the
same `set` reads the new row.

```ts
db.mutation({
  update: "articles",
  where: { eq: ["id", { param: "id" }] },
  set: {
    author: {
      connect: {
        where: { eq: ["email", { param: "email" }] },
        onMissing: { create: { email: { param: "email" }, name: { param: "name" } } },
      },
    },
  },
});
```

### Through an update's relations

An update writes through the relations that take its key: `create`, as in a create, for each row
it updates; `update` and `delete`, of the related rows that `where` keeps (all of them when it is
left out). `..` reads the row they belong to, as updated:

```ts
db.mutation({
  update: "posts",
  where: { eq: ["id", { param: "postId" }] },
  set: {
    likes: 0,
    comments: {
      delete: { where: { eq: ["user_id", { param: "banned" }] } },
      update: { set: { message: { concat: ["../content", { value: ": " }, "message"] } } },
      create: [{ message: { param: "note" }, user_id: "../user_id" }],
    },
  },
});
```

In a relation, `delete` runs first, then `update`, `disconnect`, `connect`, then `create`: an
update does not touch the rows just created, a delete does not see them. The columns read through
relations come last (see Reading through the row's relations). To run them in another order, write separate mutations
in a transaction. An `update` of related rows writes through their own relations the same way
(posts of a user, then the comments of those posts); `..` reads the row one level up, `../..` the
one above it.
A `delete` or an `update` is one statement for all the updated rows, not one per row.

```ts
db.mutation({
  update: "accounts",
  set: {
    name: { param: "name" },
    profiles: {
      // The profile is created, or its bio updated when the account has one.
      create: { bio: { param: "bio" } },
      onConflict: { on: ["account_id"], set: { bio: "~new/bio" } },
    },
  },
  where: { eq: ["id", { param: "id" }] },
});
```

A relation whose key the updated row holds takes nothing: write its foreign key. A `delete` has
no relations of its own: what happens to the rows of a deleted row is the `ON DELETE` of the
schema.

Through a `many` relation, `connect` gives the key of the row to rows of the relation's table
that its `where` keeps, among all of them (`..` reads the row); `disconnect` sets the foreign key
of the related rows its `where` keeps (all when left out) to NULL, which the foreign key must
take. `connect` needs one row to give its key: an update whose `where` fixes a key, or a create
of one row (a create takes `connect` too).

```ts
db.mutation({
  update: "comments",
  where: { eq: ["id", { param: "id" }] },
  set: {
    message: { param: "message" },
    comments: {
      disconnect: { where: { eq: ["user_id", { param: "userId" }] } },
      connect: { where: { in: ["id", { param: "replies" }] } },
    },
  },
});
```

To replace the related rows, write `disconnect` without `where`, then `connect`: the order says
which runs first. Through a `one` relation whose key the row holds, connecting is writing the
foreign key.

An update may write through its relations only: its rows are then read, not updated (no
`UPDATE`, no update trigger), and its result counts the rows found, or gives their `select`.
`onMissing: "fail"` fails when there is none:

```ts
db.mutation({
  update: "posts",
  where: { eq: ["id", { param: "postId" }] },
  set: { comments: { create: [{ message: { param: "message" }, user_id: { param: "userId" } }] } },
  onMissing: "fail",
});
```

### Results and statements

With a `select`, an update or a delete whose `where` fixes a key (`eq` on each of its columns) gives
that row, or `null` when none matched; any other gives a list. Without `select`, a mutation gives
the number of rows written. One that writes through relations gives, beside that number, what each
operation wrote, where its definition writes it: under `set` for an update, under `values` for a
create.

```ts
db.mutation({
  update: "posts",
  where: { gt: ["likes", 100] },
  set: {
    likes: 0,
    comments: {
      delete: { where: { eq: ["user_id", { param: "banned" }] } },
      create: [{ message: { value: "cleaned up" }, user_id: "../user_id" }],
    },
  },
});
// { count: 3, set: { comments: { delete: 7, create: 3 } } }
```

A number is the total over all the rows written above it. An operation that writes through
relations itself gives `{ count, set }` (an `update` of related rows) or `{ count, values }` (a
`create` whose rows have nested rows) at its place, so a relation named `count` is never mistaken
for the count. `create` counts the rows created or taken through `onConflict` (an upsert; `DO
NOTHING` takes none), `connect` the rows not yet connected to the row, `update` of related rows that
write through relations only the rows found. The rows a foreign key's `ON DELETE CASCADE` removes
with a deleted row are the database's, not counted. With `select`, the result is the select's rows,
without counts.

An update or a delete with `limit` writes the first rows its `where` keeps in its `orderBy`, which
covers a key, so the rows written are the same on every database and at every run:

```ts
db.mutation({
  delete: "comments",
  where: { eq: ["post_id", { param: "postId" }] },
  orderBy: [{ asc: "id" }],
  limit: { param: "n" },
});
```

`onMissing: "fail"` on an update or a delete fails the run with a `GraphMissingError` when no row
matched, and rolls back the transaction it runs in: the row is then never `null`, a list never
empty (`[Row, ...Row[]]`).

```ts
db.mutation({
  update: "posts",
  where: { eq: ["id", { param: "id" }] },
  set: { likes: { add: ["likes", 1] } },
  select: { likes: "likes" },
  onMissing: "fail",
}); // { likes: number }
```

A `select` that reads only the written row's columns comes back with the write (`RETURNING`); any
other reads the rows back after it, in one statement. A list created without `select` or nested
rows is written several rows per `INSERT`. With a `select`, so is a list whose rows give their key
(ids or UUIDs made by the application): it is read back by those keys, in the order of `values`.
Otherwise, one row per `INSERT`, so that the result follows `values`.

## Running and errors

A definition is a value, bound to no connection: check it and compile it without a database.
`connect(db, executor)` binds a database to an executor. `await app.run(definition, params)`
resolves with the result, and a failure rejects with the library's error: `GraphCheckError`,
`GraphParamError`, `GraphExecutionError`, `GraphDecodeError`, `GraphMissingError`. `app.safeRun(definition, params)`
resolves with either instead, like Zod's `safeParse`, with the error typed:

```ts
const result = await app.safeRun(feed, { minLikes: 10, skip: 0 });
if (result.success) {
  result.data; // the result of the query
} else {
  result.error._tag; // "GraphCheckError" | "GraphParamError" | "GraphExecutionError" | "GraphDecodeError" | "GraphMissingError"
}
```

An unexpected failure, a defect of the driver or of the library, still rejects.

A `GraphMissingError` (`onMissing: "fail"`) names the `table` no row was found in and, for a query,
the `path` of the node. It does not hold the values searched for: they would end up in the logs.

A statement the database refuses by a constraint gives a `GraphExecutionError` whose `violation`
says which, as far as the database tells it: `{ kind: "unique", table: "users", columns: ["email"] }`.
`kind` is `"unique"`, `"foreignKey"`, `"notNull"` or `"check"`; PostgreSQL adds the constraint's
name, SQLite names no table or column for a foreign key. `violationOf(error)` reads the same from
the error of another driver.

A statement that failed because another transaction was in the way gives a `GraphExecutionError`
whose `contention` says how: `{ kind: "deadlock" }`, `{ kind: "serialization" }` (a serializable
transaction, or a SQLite WAL snapshot, read what another changed since) or `{ kind: "locked" }` (a
lock not available in time: `onLocked: "fail"`, a lock or busy timeout). Nothing is wrong with the
data: the transaction may be run again as it is. `contentionOf(error)` reads the same from the
error of another driver.

The library is written with [Effect](https://effect.website). `connectEffect(db, executor)` gives
the same handle with Effects instead of Promises, to compose in an Effect program, and
`run(executor, definition, params)` runs a definition on any executor as an Effect. The two names
differ on purpose: awaiting an Effect gives the Effect back, without running anything.

## Transactions

A mutation runs in one transaction. Several definitions share one with `transaction`:

```ts
await app.transaction(async (tx) => {
  await tx.run(unlike, { postId: from });
  await tx.run(like, { postId: to });
});
```

- It commits when the body resolves and rolls back when it rejects, with its rejection.
- What runs through `tx` takes part in it; what runs through `app` does not, and on one connection
  it waits for the transaction to end, so inside the body, run through `tx`.
- The transaction ends once the body and what it started through `tx` have settled; a `tx` kept
  after that runs nothing.
- `tx.safeRun` gives the error back without rejecting.

`tx.transaction(body)` is a savepoint: its rejection undoes only its own writes, and a mutation
inside a transaction is one too. Inside a savepoint's body, run through the savepoint's handle: the
handle it was opened from is refused until it ends, as the savepoint holds the connection.

On PostgreSQL, a query that fails still aborts the transaction, and what follows is refused until
it rolls back. A mutation that fails does not abort it: its savepoint undoes it alone. To go on
after a query that may fail, give it a savepoint of its own, and let it reject:

```ts
await app.transaction(async (tx) => {
  const found = await tx
    .transaction((savepoint) => savepoint.run(lookup, { id }))
    .catch(() => null);
  await tx.run(insert, { id }); // runs, even when lookup failed
});
```

A query gets no savepoint on its own: it would cost two round trips per query. The savepoint's body
rejects so that it is rolled back to; one that resolves after a failed query releases the
savepoint, which PostgreSQL refuses.

With Effect, the body is an Effect and the transaction follows its fiber, without a handle:

```ts
const app = connectEffect(db, executor);
const move = app.transaction(
  Effect.gen(function* () {
    yield* app.run(unlike, { postId: from });
    yield* app.run(like, { postId: to });
  }),
);
```

It commits when the body succeeds and rolls back when it fails or is interrupted.
`executor.transaction(body)` does the same without `connectEffect`. What runs on the executor from
the body's fibers takes part in it, and a transaction inside another is a savepoint.

The options are those of the executor's dialect. On a portable database, only those every target
has are offered:

| Executor        | Options                                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL      | `isolation`: `"read committed"`, `"repeatable read"`, `"serializable"`; `readOnly`                                               |
| SQLite          | `mode`: `"deferred"`, `"immediate"`, `"exclusive"` (it says when the lock is taken; SQLite transactions are always serializable) |
| several targets | `isolation: "serializable"`                                                                                                      |

`app.transaction(body, { isolation: "serializable" })` opens a serializable transaction.
PostgreSQL may then refuse the commit (`40001`): the application retries. Only the outermost
transaction takes options; inside another, a transaction is a savepoint, and options there are
refused.

## Executors and dialects

An executor is one connection: `sqliteExecutor` with a `node:sqlite` database, `postgresqlExecutor`
with a `pg` client. What runs outside its transaction waits for it to end, so it never reads its
writes before the commit. `postgresqlPoolExecutor(pool)` takes a `pg` pool instead: each
transaction holds a client of its own until it ends, and what runs outside it runs beside it on
other clients. `graphExecutor(dialect, statement)` adapts any other driver as one connection: the
statement gives `{ rows, changes }`: its rows, and, when its options say `changes: true`, the
number of rows it inserted, updated or deleted (only that number is used then). It must return integers
exactly (a bigint, or a string, beyond 2^53), as `sqliteExecutor` and `pg` do.

A definition is compiled the first time it runs on an executor of a dialect, not for each of its
targets ahead of time, and its statement is prepared once per connection:
`sqliteExecutor` keeps its prepared statements, and `pg` prepares a definition's statement under a
name the first time a client runs it.

The schema records the dialect it is replayed from, and its definitions run only on an executor of
that dialect: running a SQLite schema on PostgreSQL is refused by the types, and by `run`.
`database(schema, { targets: ["sqlite", "postgresql"] })` names more dialects, to change dialect
over time or by environment:

- the definitions then run on each of them, and every part of the grammar compiles for every
  dialect, the same way;
- text sorts and compares by its bytes on every one (a PostgreSQL index of the column's collation
  no longer serves those sorts);
- the targets cover the definitions, not the schema: it stays the one replayed from its dialect's
  SQL, and a column can differ between dialects (an SQLite `INTEGER` is 64-bit).

## Locks

A node locks the rows it reads until the transaction ends:

```ts
const nextJob = db.query({
  job: {
    from: "jobs",
    limit: 1,
    lock: "update", // or "noKeyUpdate", "share", "keyShare"
    onLocked: "skip", // or "wait" (default), "fail"
    orderBy: [{ asc: "id" }],
    select: { id: "id", payload: "payload" },
    where: { isNull: ["done_at"] },
  },
});
```

PostgreSQL locks the node's rows (`FOR UPDATE OF ... SKIP LOCKED`). SQLite has no row locks, so it
takes the database's write lock, which covers every row. A query that locks runs in a transaction.
On PostgreSQL, `tx.advisoryLock(key, { onLocked, shared })` locks a key of the application's until
the transaction ends (`advisoryLock(executor, key, options)` with Effect).
