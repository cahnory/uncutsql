# Reads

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

## Pages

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

## Groups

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

## Derived sources

A node's `from` takes a node as well as a path: its rows are the rows of that source, with its
`where`, `groupBy`, `orderBy` and `limit` applied first. The source needs a `select`, and its
fields are the columns the reader sees. A field is a value: a column, an expression, an aggregate.
One that gives several values (a path through a `many` relation, a nested node) is refused: take
the relation as the source instead.

An aggregate of aggregates (the mean of the comments each user wrote per post):

```ts
db.query({
  byUser: {
    from: {
      from: "comments",
      groupBy: ["user_id", "post_id"],
      select: { comments: { count: "." }, user: "user_id" },
    },
    groupBy: ["user"],
    orderBy: [{ asc: "user" }],
    select: { mean: { avg: "comments" }, user: "user" },
  },
});
// { byUser: { mean: number | null; user: number }[] }
```

A correlated source reads the row around the node with `..`, like any node: here the latest
comments of each post, from the table, then their authors. A source of a source reads the fields
of the inner one. A source is read as a whole: only the head of a path may be a source
(`"$recent/id"`, never `"$posts/$recent"`), and `lock` and `onMissing` on a source are refused.

```ts
db.query({
  posts: {
    from: "posts",
    orderBy: [{ asc: "id" }],
    select: {
      latest: {
        from: {
          from: "/comments",
          limit: 3,
          orderBy: [{ desc: "id" }],
          select: { author: "author/nickname", id: "id" },
          where: { eq: ["post_id", "../id"] },
        },
        orderBy: [{ asc: "id" }],
        select: { author: "author" },
      },
    },
  },
});
// { posts: { latest: { author: string | null }[] }[] }
```

### Keys and relations of a derived row

A derived row keeps what it copies unchanged. A field **copies a column** when it is a plain path
to a column of the source's table (`id: "id"`, or renamed: `postId: "id"`); an expression, an
aggregate, a literal, a param or a path through a relation copies nothing. Then:

- A key of the table is kept when all its columns are copied, each by one field (a column copied
  twice loses its key). A `limit` does not remove it. A grouped source's key is the fields
  copying all its group keys.
- A `one` relation is kept when its foreign-key columns are all copied; a `many` relation that
  points at the table, when the key it references is kept. Any other relation is unknown on the
  row: reach it from the root (`"/table"`, with `..`).
- A keyed source reads like a keyed table: a `where` that fixes the key gives one row or `null`,
  rows come in key order, `offset` and `after` work. Without a key it reads like a table without
  one: no `Row | null`, the engine's order without `orderBy`, and `offset` and `after` are
  refused (a grouped node over it pages its groups by its `groupBy`, as over a table).

```ts
db.query({
  post: {
    from: { from: "posts", select: { id: "id", likes: "likes", u: "user_id" } },
    where: { eq: ["id", { param: "id" }] }, // `id` is copied: one row or null
    select: { likes: "likes", name: "author/first_name" }, // `user_id` is copied: `author` is kept
  },
});
// { post: { likes: number; name: string } | null }
```

## Many-to-many

A link table (`article_tags`, whose key is its two foreign keys) is a table like the others: the
tags of an article are read through it, the `many` relation that holds its key, then the `one`
relation of each link:

```ts
db.query({
  articles: {
    from: "articles",
    where: { in: [{ param: "tag" }, "article_tags/tag/name"] }, // the articles with this tag
    select: {
      title: "title",
      tags: { from: "article_tags/tag", orderBy: [{ asc: "name" }], select: { name: "name" } },
      tagCount: { count: "article_tags" },
    },
  },
});
// { articles: { title: string; tags: { name: string }[]; tagCount: number }[] }
```

A derived row that copies `tag_id` keeps the `one` relation `tag`, so the tags are read through it
too: here the two newest links of each article (a `limit` in the source), then their tags:

```ts
db.query({
  articles: {
    from: "articles",
    select: {
      title: "title",
      latest: {
        from: {
          from: "article_tags",
          orderBy: [{ desc: "tag_id" }],
          limit: 2,
          select: { t: "tag_id" },
        },
        select: { name: "tag/name" },
      },
    },
  },
});
// { articles: { title: string; latest: { name: string }[] }[] }
```

That source copies `tag_id` only, so it keeps no key of `article_tags`: no `offset` or `after` over
it, no `Row | null` by key (see [Derived sources](#derived-sources)).

To write the links, see [writes](writes.md#many-to-many).

## Composing definitions

An optional key written `undefined` is absent, so a definition can be composed with conditions
(`limit: pageSize`, `where: byId ? ({ eq: [...] } as const) : undefined`). The types follow: a
`where` that may be absent fixes no key, a `select` that may be absent adds `number` to a mutation's
result, and the params of such a key are optional. TypeScript keeps literal types through a
ternary only with `as const`.
