# Writes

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

## Reading through the row's relations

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

## Nested rows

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

A row created first belongs to the row it fills. When that row is not written after all (an
update whose `where` matches none, a `limit` of 0, an insert its own `onConflict` keeps out), the
rows created first for it are rolled back with it, in a savepoint: they are not left behind, nor
counted, and the run gives what it gives when nothing is written.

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

## Through an update's relations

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

## Many-to-many

The links of a link table are its rows: adding one is creating it, removing one is deleting it.
`onConflict` with `set: "nothing"` keeps a link that is already there, and through the `one`
relation of a link, it takes a row that exists rather than create it again:

```ts
db.mutation({
  update: "articles",
  where: { eq: ["id", { param: "id" }] },
  set: {
    article_tags: {
      delete: { where: { in: ["tag_id", { param: "removed" }] } },
      create: [
        { tag_id: { param: "added" } },
        // The tag of this name, created when there is none.
        {
          tag: {
            create: { name: { param: "name" } },
            onConflict: { on: ["name"], set: "nothing" },
          },
        },
      ],
      onConflict: { on: ["article_id", "tag_id"], set: "nothing" },
    },
  },
});
```

To replace the links, write `delete` without `where` beside the `create`: `delete` runs first.
`connect` is refused through a link table: the foreign key it would write is in the key of the
links, so it would take them from the row they belong to instead of adding new ones.

To link an article to a list of tags given as a param, create the links from the tags: a create
with `from` under the relation fills `article_id` from the article, and `onConflict` needs a
source with a key (`/tags` has one):

```ts
db.mutation({
  update: "articles",
  where: { eq: ["id", { param: "id" }] },
  set: {
    article_tags: {
      create: {
        from: { from: "/tags", where: { in: ["id", { param: "tagIds" }] } },
        values: { tag_id: "id" },
      },
      onConflict: { on: ["article_id", "tag_id"], set: "nothing" },
    },
  },
});
// { count: number; set: { article_tags: { create: number } } }, with tagIds: readonly number[]
```

To make the links of an article exactly that list, delete the others and create the missing ones
in one mutation (`delete` runs first):

```ts
db.mutation({
  update: "articles",
  where: { eq: ["id", { param: "id" }] },
  set: {
    article_tags: {
      delete: { where: { not: [{ in: ["tag_id", { param: "tagIds" }] }] } },
      create: {
        from: { from: "/tags", where: { in: ["id", { param: "tagIds" }] } },
        values: { tag_id: "id" },
      },
      onConflict: { on: ["article_id", "tag_id"], set: "nothing" },
    },
  },
});
```

The tags are read back through `article_tags/tag`, from the table or from a derived row
([reads](reads.md#many-to-many)).

## Create from rows

A create with `from` writes one row for each row of its source, in one statement
(`INSERT ... SELECT`). `from` is a path or a node, read as in a query; `values` is one object whose
expressions read the source's fields (its columns, or the fields of its `select`):

```ts
db.mutation({
  create: "readings",
  from: { from: "articles", where: { eq: ["category_id", { param: "category" }] } },
  values: { article_id: "id", note: { value: "to read" } },
});
```

A value is checked against its column like any other: a field that may be NULL into a `NOT NULL`
column is refused, `coalesce` or `required` fix it. `values` is not a list, and writes no nested
rows (create them in another mutation). `from` takes no `onMissing` (a source with no row writes
none) and no `lock`. `onConflict` takes `set: "nothing"` only, and needs a source with a key (a
table with one, or a source that keeps one). A source's rows are read in a total order, so the first row of each key is the one written on every database: a node without `select` in its `orderBy`, then its key's order; a source with a `select` in the order of the key it keeps (its `orderBy` only decides which rows a `limit` keeps). A source without a key is refused.

```ts
db.mutation({
  create: "documents",
  from: "/articles",
  onConflict: { on: ["id"], set: "nothing" },
  values: { body: "title", id: "id", version: { value: 1 } },
});
```

Without `select`, the result is the number of rows written. With one, it is a list of the rows
written, **in no guaranteed order**; a `select` through relations reads the rows back by their key,
so the table needs one. A table that reads itself (`create: "documents", from: "/documents"`)
reads the rows as they were before the statement, so the rows it writes are not read again.

Under a `many` relation, put `{ from, values }` inside the relation's `create`. The parent must
be a single-row create or an update whose `where` fixes a key. The relation fills its foreign-key
columns, and the source can read the parent with `..`. Put `onConflict` beside the nested
`create`. Without a parent `select`, the nested `create` count reports how many rows were inserted.

## Results and statements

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
