# ADR 0063 — `@uncutsql/query`: derived sources and `INSERT ... SELECT`

**Accepted (2026-12-17).** This ADR extends [ADR 0060](0060-query-graph-grammar.md): a node may read
the rows of another node, and a create may write the rows of a node. Both were refused in v1. Each
is a refusal turned into an acceptance, so no accepted definition changes meaning. The roadmap is
[`docs/roadmaps/query-derived-sources.md`](../roadmaps/query-derived-sources.md). Paths are relative
to the repository root.

## Context

- **What a node reads today.** The rows of a table, reached by a path (`from: "posts"`,
  `from: "author/posts"`, `from: "/posts"`). A node cannot read the rows of another node, so a
  definition cannot aggregate aggregates (the mean, per country, of each customer's total), group
  the rows of a filtered and computed set, or page through them.
- **What a write reads today.** Params, literals, the written row, the parent row of a nested
  create and `~new` in an upsert. The checker and types report
  `values reads other rows through the 'one' relations of the row only` and
  `set reads other rows through the row's relations only` in the corresponding scopes
  (`libs/query/src/check.ts`, `libs/query/src/typing/read.ts`). Copying, archiving and the
  many-to-many case (link an article to every tag of a list) need a create that writes one row per
  row read.
- **What the compiler already does.** A node cut by `limit` or `offset` and a grouped node already
  compile to derived tables (`libs/query/src/compile.ts`).
- **What the types do.** The type-level scope reads its table from the schema
  (`TableOf<S>` in `libs/query/src/typing/read.ts`, `DB["tables"][T]` in
  `libs/query/src/typing/params.ts`). A derived source has no table in the schema: its columns
  come from the result types of its `select`.

## Probes (2026-12-16)

Run on SQLite 3.54.1 and embedded PostgreSQL 18.7.

- **Nested node.** In an outer `SELECT` from `authors a`, a scalar subquery reads
  `FROM (SELECT score FROM posts p WHERE p.author_id = a.id ORDER BY p.id LIMIT 2) d` and
  takes the first score by score. Both engines returned `10, 40, NULL` for authors 1–3 without
  `LATERAL`. Wrapping the correlated source in one more derived table gave the same result.
- **Aggregate operand.** In the same scalar subquery, `count(*)` returned `2, 1, 0` and
  `sum(score)` returned `30, 40, NULL` on both engines.
- **Conflicts.** With `t` holding `(1, 100)` and `src` supplying `(1, 101), (2, 201), (1, 102),
  (2, 202)` in sequence order, `INSERT INTO t (k, v) SELECT k, v FROM src WHERE 1 = 1 ORDER BY
  seq ON CONFLICT (k) DO NOTHING RETURNING k, v` wrote and returned only `(2, 201)` on both engines
  and kept `(1, 100)`. SQLite rejected the variant with neither `WHERE` nor `ORDER BY` near
  `DO`. PostgreSQL parsed it, and `ORDER BY seq` alone parsed on both engines.
  With the original target restored, `DO UPDATE SET v = excluded.v` on SQLite returned all four
  source pairs and left `(1, 102), (2, 202)`. PostgreSQL returned SQLSTATE `21000` and
  `ON CONFLICT DO UPDATE command cannot affect row a second time`, with no rows written or returned.
- **Self-insert.** `INSERT INTO posts (id, author_id, score) SELECT id + 10, author_id, score
  FROM posts RETURNING id` returned IDs 11–14 on both engines. The original four rows remained,
  for eight rows total.

## ADR number verification (2026-12-17)

After fetching `origin`, the operator confirmed that `docs/adr/0063-*` existed only on
`roadmap/query-derived-sources` across the remote and local branches. The highest ADR on
`origin/main` was 0062.

## Decision 1 — `from` accepts a node

```ts
db.query({
  byCountry: {
    from: {
      from: "orders",
      groupBy: ["country", "customer_id"],
      having: { gte: [{ sum: "amount" }, 100] },
      select: { country: "country", total: { sum: "amount" } },
    },
    groupBy: ["country"],
    select: { country: "country", mean: { avg: "total" } },
  },
});
```

- The source is written inline. A source used twice is written twice, or factored in TypeScript
  (`const totals = { ... } as const`). There is no named form and no reserved key: the keys of a
  definition stay exactly the keys of its result.
- A source is accepted wherever `from` is: a root node, a nested node (correlated by `..`), the
  operand of an aggregate (`{ count: { from: { from: ... } } }`), and the `from` of another source.
- Its `where`, grouping, `orderBy`, `limit` and `offset` apply to it, before the node around it
  reads it. A grouped node over a source is accepted.
- It compiles to a derived table whose columns are the source's field aliases. Several identical
  uncorrelated sources may later be written once in a `WITH`: that is a choice of compilation, never
  a syntax ([Later](#later)).

## Decision 2 — A source's columns are values

The columns of a source are the fields of its `select`, with their scalar types. A field that gives
several values (a nested node, a path through a `many` relation) is refused:
`'article_tags/tag/name' gives a set: a field of a source is a value (take the relation as the
source)`. Flattening it into one row per value is excluded: two such fields would give their cross
product and wrong counts without a warning ([ADR 0060 Decision 6](0060-query-graph-grammar.md)).

## Decision 3 — Keys and relations follow the columns a source copies unchanged

One syntactic rule decides what a derived row keeps from its table: a field **copies a column** when
it is a plain path to one of its table's own columns (`id: "id"`, or renamed: `articleId: "id"`).
An expression, an aggregate or a path through a relation copies nothing.

- **Keys.** A non-grouped source keeps a key of its table when it copies every column of that key,
  under the names of the fields that copy them; a key with a column copied by several fields is
  not kept, since it would have several names. A `limit` does not remove it. A grouped source has
  for key the fields that copy all its group keys. Without a key, a source reads like a table
  without one: no `Row | null` by key, the engine's order without `orderBy`, `offset` and `after`
  refused (a grouped node over it pages its groups by its `groupBy`, as over a table).
- **Relations.** A derived row keeps a `one` relation when its foreign key columns are all copied,
  joined on the fields that copy them. It keeps a `many` relation pointing at its table when it
  keeps the key that relation references. Every other relation is unknown on a derived row, and
  the root (`/table` with `..`) remains the way to reach it.

The checker and the types apply the same rule on the definition, without running it.

## Decision 4 — `create` + `from` + `values`

```ts
db.mutation({
  create: "readings",
  from: { from: "articles", where: { eq: ["category_id", { param: "category" }] } },
  values: { article_id: "id", note: { value: "to read" } },
});
```

- `from` takes a path or a node. `values` reads the source's fields as columns. Without `from`,
  `values` keeps its meaning. It compiles to one `INSERT ... SELECT`.
- A value read from a source is checked against its column like any value: a nullable field into a
  `NOT NULL` column is refused, with `coalesce` or `required` offered.
- **Under a relation, one parent row.** A create with `from` may sit under a `many` relation when
  one parent row is fixed, like `connect`: an update whose `where` fixes a key, or a create of one
  row. The relation fills its foreign key. This is the many-to-many case:

  ```ts
  set: {
    article_tags: {
      create: {
        from: { from: "/tags", where: { in: ["id", { param: "tagIds" }] } },
        values: { tag_id: "id" },
      },
      onConflict: { on: ["article_id", "tag_id"], set: "nothing" },
    },
  }
  ```

- **`onConflict`** takes `set: "nothing"` only. `set: { ... }` is refused: a source with duplicates
  makes PostgreSQL fail (`command cannot affect row a second time`) where SQLite keeps the last row
  silently. It needs a source with a key (a table with one or a derived source that keeps one), otherwise which duplicate row is written would depend on the database; refused at the root and under a relation (operator decision 2026-12-17).
- **Nested rows** through the created rows' relations are refused: each would need the key of each
  created row, and no dialect orders a multi-row `RETURNING`. A copy of a graph is several mutations
  in a transaction.
- **A table that reads itself** (`create: "posts", from: "/posts"`) reads the rows as they were
  before the statement, on both databases. Accepted and documented.

## Decision 5 — What such a create gives back

Without `select`, the count of rows written, in the counts shaped like the definition
(`{ create: n }`). A `select` of the written table's own columns compiles to `RETURNING` and needs no
key. A `select` through relations reads the written rows back by their key, so the table needs one.
Either way the rows come in no guaranteed order. The result is a plain array, and the
documentation says so, as it does for a node without `orderBy` on a table without a key.

## Consequences

- The type-level scope is generalised: a scope carries its own columns, keys and relations, from
  the schema for a table and from the source for a derived row. It ships with derived sources, its
  first consumer, and the type-cost budgets measure it.
- Each refusal above has its twin in the types, tested by the parity cases. Each acceptance runs on
  SQLite and PostgreSQL with the same results.
- `libs/query/DEVELOPMENT.md` "Left out of v1" loses `INSERT ... SELECT` and "a grouped node over a
  derived source".

## Later

Recorded so that nothing accepted here has to be undone:

- Writing identical uncorrelated sources once in a `WITH`, after a measurement on both databases
  (a CTE used twice is materialized, which loses each use's own filter): grouped sources first.
- `db.with({ ... }).query(...)` for named sources, when recursive queries (`WITH RECURSIVE`) come:
  a recursive source needs a name.
- A source column holding a list, readable only by `select`.
- A create with `from` under several parent rows (parents × source).
- Nested rows under a create with `from` on PostgreSQL alone, once ADR 0060 Decision 5 refuses a
  construct only when one of the definition's targets cannot run it.
- `union` and "first row per group".
