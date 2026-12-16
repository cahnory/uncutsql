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

To write the links, see [writes](writes.md#many-to-many).

## Composing definitions

An optional key written `undefined` is absent, so a definition can be composed with conditions
(`limit: pageSize`, `where: byId ? ({ eq: [...] } as const) : undefined`). The types follow: a
`where` that may be absent fixes no key, a `select` that may be absent adds `number` to a mutation's
result, and the params of such a key are optional. TypeScript keeps literal types through a
ternary only with `as const`.
