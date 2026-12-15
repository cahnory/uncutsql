# @uncutsql/query

> Early release: the grammar and the API may still change. Feedback is welcome.

Read and write a database as a graph of rows, with definitions that TypeScript checks as you
write them and that compile to one SQL statement per read (SQLite and PostgreSQL). The schema is
the one your SQL declares: no model to keep in sync.

## Start

`database(schema)` takes the graph schema of your database: the tables, columns, keys and relations
your SQL declares, as a generated TypeScript module (`graph-schema.ts` below). In an UncutSQL
project, `uncutsql codegen` writes it beside your other generated code, from the same mapper: add
the generator to your config ([the schema](docs/schema.md) shows how, and how to
derive it without the CLI).

**1. Definitions, typed by that schema.** A definition is a value: write it in a module, next to
the code that uses it.

```ts
import { database } from "@uncutsql/query";

import { schema } from "./graph-schema.ts";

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
```

**2. Run them on a connection.**

```ts
import { DatabaseSync } from "node:sqlite";

import { connect, sqliteExecutor } from "@uncutsql/query";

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

A node reads the rows of a table, or of a relation of the row it is in, and selects columns, values
computed from them, and other nodes. A path walks the relations the foreign keys declare (`author`,
`comments/user_id`); `..` is the row above, `$alias` a field of the same selection.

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

Pages go by `offset` or after the last row read (`after`), and a node can group its rows
(`groupBy`, `having`): see [reads](docs/reads.md).

## Writes

```ts
db.mutation({
  create: "posts",
  values: {
    content: { param: "content" },
    user_id: { param: "authorId" },
    comments: { create: [{ message: { param: "firstComment" }, user_id: "../user_id" }] }, // `..` is the post
  },
  select: { id: "id", slug: "slug" },
});
db.mutation({
  create: "users",
  values: { email: { param: "email" }, first_name: { param: "firstName" } },
  onConflict: { on: ["email"], set: { first_name: "~new/first_name" } },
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

A mutation runs in one transaction, with the rows it creates through its relations. Nested rows,
upserts through a relation and the rows an update creates: see
[writes](docs/writes.md).

## Running

`app.run(definition, params)` resolves with the result and rejects with the library's error.
`app.safeRun` resolves with either, the error typed, and a statement refused by a constraint says
which:

```ts
const result = await app.safeRun(signUp, { email, firstName });
if (result.success) {
  result.data;
} else if (result.error._tag === "GraphExecutionError") {
  result.error.violation?.kind === "unique"; // the email is taken
}
```

Several definitions share a transaction:

```ts
await app.transaction(async (tx) => {
  await tx.run(unlike, { postId: from });
  await tx.run(like, { postId: to });
});
```

The library is written with [Effect](https://effect.website): `connectEffect(db, executor)` gives
the same handle with Effects instead of Promises.

## Further

- [The grammar](docs/grammar.md): every key of a definition, object by object.
- [The documentation](docs/README.md): the schema and its model, reads, writes, running
  definitions, errors, transactions, executors, dialects and locks, in detail.
- [DEVELOPMENT.md](DEVELOPMENT.md): the grammar, its rules, how it compiles, and what v1 leaves
  out.
