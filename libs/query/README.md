# @uncutsql/query

> Prototype, private. The grammar and the API may change.

Read and write a database as a graph of rows, with definitions that TypeScript checks as you
write them and that compile to one SQL statement per read (SQLite and PostgreSQL).

```ts
import { DatabaseSync } from "node:sqlite";

import { connect, database, sqliteExecutor } from "@uncutsql/query";

import { schema } from "./graph-schema.ts"; // generated from the SQL, see below

const db = database(schema);

const feed = db.query({
  postList: {
    from: "posts",
    select: {
      author: { from: "author", select: { name: "first_name" } },
      body: "content",
      comments: {
        from: "comments",
        select: { body: "message" },
        where: { eq: ["user_id", "../user_id"] },
      },
      nbShown: { count: "$comments" },
    },
    where: { gt: ["likes", { param: "minLikes" }] },
    orderBy: [{ desc: "$nbShown" }, { asc: "id" }], // NULL sorts last, on every database
    limit: 20,
    offset: { param: "skip" },
  },
  nbPosts: { count: "posts" }, // a single value, read from the root
});
// ResultOf<typeof feed>: { postList: { author: { name: string }; body: string; comments: { body: string }[]; nbShown: number }[]; nbPosts: number }
// ParamsOf<typeof feed>: { minLikes: number; skip: number }

const app = connect(db, sqliteExecutor(new DatabaseSync("app.db")));
const result = await app.run(feed, { minLikes: 10, skip: 0 });
```

A mistake is reported where it is written, with what to write instead:

```ts
db.query({
  p: { from: "users", select: { id: "id" }, where: { neq: ["nickname", { value: "bob" }] } },
});
//                                                              ~~~~~~~~~~
// ✗ neq on a nullable operand is unknown for NULL, those rows never match: use { isDistinct: [...] }
```

## Reads

```ts
db.query({
  // A where that fixes a key gives one row or null:
  // { id: number; commentIds: number[]; commenters: number } | null
  post: {
    from: "posts",
    select: {
      id: "id",
      commentIds: "comments/id", // a set of values is an array
      commenters: { countDistinct: "comments/user_id" }, // NULL is not counted
    },
    where: { eq: ["id", { param: "id" }] },
  },
  authors: {
    from: "users",
    select: {
      name: "first_name",
      meanLikes: { avg: "posts/likes" }, // number | null, approximate
    },
    where: {
      and: [
        { in: ["id", { param: "ids" }] }, // ids: readonly number[]
        { exists: "posts" },
        { startsWith: ["first_name", { param: "prefix" }] }, // exact and case-sensitive
      ],
    },
  },
});
```

A page can start after the last row read instead of an `offset`: `after` takes its sort keys, one
per `orderBy` item, and NULL keeps sorting last.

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

Rows come in key order unless an orderBy says otherwise, and the key breaks its ties. A division
by zero gives `null`. There is no `like`: its case folding and escapes differ between SQLite and
PostgreSQL. A result is never rounded: decimals are strings, and an integer that a `number` cannot
hold exactly fails the read instead of coming back wrong.

## Definitions, executors and dialects

A definition is a value, bound to no connection: write it in a module, check it and compile it
without a database. An optional key written `undefined` is absent, so a definition can be composed
with conditions (`limit: pageSize`, `where: byId ? { eq: [...] } : undefined`); the types follow:
a `where` that may be absent fixes no key, and its params become optional. `connect(db, executor)` binds a database to an executor:
`await app.run(definition, params)` resolves with the result, and a failure rejects with the
library's error (`GraphCheckError`, `GraphParamError`, `GraphExecutionError`, `GraphDecodeError`).
`app.safeRun(definition, params)` resolves with either instead, like Zod's `safeParse`, with the
error typed:

```ts
const result = await app.safeRun(feed, { minLikes: 10, skip: 0 });
if (result.success) {
  result.data; // the result of the query
} else {
  result.error._tag; // "GraphCheckError" | "GraphParamError" | "GraphExecutionError" | "GraphDecodeError"
}
```

A statement the database refuses by a constraint gives a `GraphExecutionError` whose `violation`
says which, as far as the database tells it: `{ kind: "unique", table: "users", columns: ["email"] }`
(`kind` is `"unique"`, `"foreignKey"`, `"notNull"` or `"check"`; PostgreSQL adds the constraint's
name, SQLite names no table or column for a foreign key). An email already taken is answered
without parsing the database's message:

```ts
const result = await app.safeRun(signUp, { email, firstName });
if (!result.success && result.error._tag === "GraphExecutionError") {
  result.error.violation?.kind === "unique"; // the email is taken
}
```

An unexpected failure, a defect of the driver or of the library, still rejects.

The library is written with [Effect](https://effect.website). `connectEffect(db, executor)` gives
the same handle with Effects instead of Promises, to compose in an Effect program, and
`run(executor, definition, params)` runs a definition on any executor as an Effect. The two names
differ on purpose: awaiting an Effect gives the Effect back, without running anything.

The schema records the dialect it is replayed from, and its definitions run only on an executor of
that dialect: running a SQLite schema on PostgreSQL is refused by the types, and by `run`.
`database(schema, { targets: ["sqlite", "postgresql"] })` names more dialects, to change dialect over
time or by environment: the definitions then run on each of them, and text sorts and compares by
its bytes on every one (a PostgreSQL index of the column's collation no longer serves those sorts). Every part of the grammar
compiles for every dialect, the same way. The targets cover the definitions, not the schema: it stays the one replayed from
its dialect's SQL, and a column can differ between dialects (an SQLite `INTEGER` is 64-bit).

## The schema comes from the SQL

`graphSchemaFromSql(dialect, sql)` replays a schema (or migrations in order) with a dialect and
returns the graph schema: columns, nullability, defaults, generated columns, keys (the primary
key, unique constraints, unique indexes without `WHERE`), and one relation
per side of each foreign key, and the dialect it is replayed by (SQLite or PostgreSQL). The side that holds the key is named by its constraint
(`CONSTRAINT author FOREIGN KEY (user_id) ...` gives `author`), or by its column without `_id`; the
other side by the table that holds the key. A table is named by its SQL name, or by its namespace
and its name when several PostgreSQL namespaces hold that name (`public.users`, `audit.users`).
`renderGraphSchemaModule(schema)` writes it as the TypeScript module that `database(schema)` types
its definitions from.

`graphSchemaFromSql(dialect, sql, { typescript: profile })` applies a
[@uncutsql/typescript](../typescript/README.md) profile, the one the generators use: integers as
`bigint`, timestamps as `Date`, branded keys, literal unions. Results and params follow it.

## Writes

```ts
db.mutation({
  create: "posts",
  values: {
    content: { param: "content" },
    user_id: { param: "authorId" },
    comments: [{ message: { param: "firstComment" }, user_id: "../user_id" }], // nested, `..` is the post
  },
  select: { id: "id", slug: "slug" },
});
db.mutation({
  create: "users",
  values: { email: { param: "email" }, first_name: { param: "firstName" } },
  onConflict: { on: ["email"], set: { first_name: "~new/first_name" } },
});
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
db.mutation({
  update: "posts",
  set: { likes: { add: ["likes", 1] } },
  where: { eq: ["id", { param: "postId" }] },
});
db.mutation({
  delete: "comments",
  where: { eq: ["post_id", { param: "postId" }] },
  select: { id: "id" },
});
```

A row is created with the rows of its relations: a list through a `many` relation, one row
through a `one` relation. The row a `one` relation refers to is created first and its key fills the
foreign key, so `..` cannot read the row it belongs to; a row that refers to the new one (a `many`
relation, a profile in a 1–1) is created after it, with the foreign key filled. `{ values,
onConflict }` gives the rows of a relation what to do when their key is taken:

```ts
db.mutation({
  create: "articles",
  values: {
    title: { param: "title" },
    author: { email: { param: "email" }, name: { param: "name" } }, // created first
    category: {
      // An existing category of that name is taken: a set that writes nothing new gives it back.
      values: { name: { param: "category" } },
      onConflict: { on: ["name"], set: { name: "name" } },
    },
  },
});
```

The row of a `one` relation whose key the row holds must come back, or the foreign key would have
nothing to take: its `onConflict` is a `set`, without `where`. That `set` is a real `UPDATE`, even
when it writes the same values: the row's update triggers run (a trigger that maintains an
`updated_at` moves it), and PostgreSQL writes a new version of the row and locks it until the
transaction ends. `DO NOTHING` would leave the row alone, but gives no row back.

An update creates rows the same way, for each row it updates, through the relations that take its
key; `..` reads the row as updated:

```ts
db.mutation({
  update: "accounts",
  set: {
    name: { param: "name" },
    profiles: {
      // The profile is created, or its bio updated when the account has one.
      values: { bio: { param: "bio" } },
      onConflict: { on: ["account_id"], set: { bio: "~new/bio" } },
    },
  },
  where: { eq: ["id", { param: "id" }] },
});
```

With a `select`, an update or a delete whose `where` fixes a key (`eq` on each of its columns, as
the update above) gives that row, or `null` when none matched; any other gives a list.

A `select` that reads only the written row's columns comes back with the write (`RETURNING`); any
other reads the rows back after it. A list created without `select` or nested rows is written
several rows per `INSERT`. With a `select`, so is a list whose rows give their key (ids or UUIDs
made by the application): it is read back by those keys, in the order of `values`. Otherwise,
one row per `INSERT`, so that the result follows `values`.

A mutation runs in one transaction. Several definitions share one with `transaction`:

```ts
await app.transaction(async (tx) => {
  await tx.run(unlike, { postId: from });
  await tx.run(like, { postId: to });
});
```

It commits when the body resolves and rolls back when it rejects, with its rejection. What runs
through `tx` takes part in it; what runs through `app` does not, and on one connection it waits for
the transaction to end, so inside the body, run through `tx`. The transaction ends once the body
and what it started through `tx` have settled; a `tx` kept after that runs nothing.
`tx.transaction(body)` is a savepoint: its rejection undoes only its own writes, and a mutation
inside a transaction is one too. `tx.safeRun` gives the error back without rejecting. Inside a savepoint's body, run through the savepoint's handle: the handle it was opened from
is refused until it ends, as the savepoint holds the connection. On
PostgreSQL, a query that fails still aborts the transaction, and what follows is refused until it
rolls back. A mutation that fails does not abort it: its savepoint undoes it alone. To go on after a
query that may fail, give it a savepoint of its own, and let it reject:

```ts
await app.transaction(async (tx) => {
  const found = await tx
    .transaction((savepoint) => savepoint.run(lookup, { id }))
    .catch(() => null);
  await tx.run(insert, { id }); // runs, even when lookup failed
});
```

A query gets no savepoint on its own: it would cost two round trips per query. The savepoint's body
rejects so that it is rolled back to; one that resolves after a failed query releases the savepoint,
which PostgreSQL refuses.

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

The options are those of the executor's dialect. On a portable database, only those every target has
are offered:

| Executor        | Options                                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL      | `isolation`: `"read committed"`, `"repeatable read"`, `"serializable"`; `readOnly`                                               |
| SQLite          | `mode`: `"deferred"`, `"immediate"`, `"exclusive"` (it says when the lock is taken; SQLite transactions are always serializable) |
| several targets | `isolation: "serializable"`                                                                                                      |

`app.transaction(body, { isolation: "serializable" })` opens a serializable transaction.
PostgreSQL may then refuse the commit (`40001`): the application retries. Only the outermost
transaction takes options. Inside another, a transaction is a savepoint, and options there are
refused.

An executor is one connection (`sqliteExecutor` with a `node:sqlite` database, `postgresqlExecutor` with
a `pg` client). What runs
outside its transaction waits for it to end, so they never read its writes before the commit.
`postgresqlPoolExecutor(pool)` takes a `pg` pool instead. Each transaction holds a client of its
own until it ends, and what runs outside it runs beside it on other clients. `graphExecutor(dialect,
statement)` adapts any other driver as one connection; it must return integers exactly (a bigint, or
a string, beyond 2^53), as `sqliteExecutor` and `pg` do. A definition is compiled once per dialect, and its
statement is prepared once per connection: `sqliteExecutor` keeps its prepared statements, and
`pg` prepares a definition's statement under a name the first time a client runs it.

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
takes the database's write lock, which covers every row. A query that locks runs in a
transaction. On PostgreSQL, `tx.advisoryLock(key, { onLocked, shared })` locks a key of the
application's until the transaction ends (`advisoryLock(executor, key, options)` with Effect).

See [DEVELOPMENT.md](DEVELOPMENT.md) for the grammar, its rules and what v1 leaves out.
