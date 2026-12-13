# @uncutsql/graph

> Prototype, private. The grammar and the API may change.

Read and write a database as a graph of rows, with definitions that TypeScript checks as you
write them and that compile to one SQL statement per read (SQLite and PostgreSQL).

```ts
import { DatabaseSync } from "node:sqlite";

import { Effect } from "effect";

import { graph, run, sqliteExecutor } from "@uncutsql/graph";

import { schema } from "./graph-schema.ts"; // generated from the SQL, see below

const db = graph(schema);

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

const result = await Effect.runPromise(
  run(sqliteExecutor(new DatabaseSync("app.db")), feed, { minLikes: 10, skip: 0 }),
);
```

A mistake is reported where it is written, with what to write instead:

```ts
db.query({
  p: { from: "users", select: { id: "id" }, where: { neq: ["nickname", { value: "bob" }] } },
});
//                                                              ~~~~~~~~~~
// ✗ neq on a nullable operand is unknown for NULL, those rows never match: use { isDistinct: [...] }
```

## The schema comes from the SQL

`graphSchemaFromSql(dialect, sql)` replays a schema (or migrations in order) with a dialect and
returns the graph schema: columns, nullability, defaults, generated columns, keys, and one relation
per side of each foreign key. The side that holds the key is named by its constraint
(`CONSTRAINT author FOREIGN KEY (user_id) ...` gives `author`), or by its column without `_id`; the
other side by the table that holds the key. `renderGraphSchemaModule(schema)` writes it as the
TypeScript module that `graph(schema)` types its definitions from.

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
  values: {/* ... */},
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

A mutation runs in one transaction. See [DEVELOPMENT.md](DEVELOPMENT.md) for the grammar, its
rules and what v1 leaves out.
