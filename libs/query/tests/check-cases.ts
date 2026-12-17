// The negative cases: each definition and the messages the checker gives, location by location.
// The types give the same messages at the same places (see types.test.ts).

/** A node `r` reading the rows of a source (ADR 0063 Decision 3: what a derived row keeps). */
const derived = (source: object, node: object = {}) => ({
  r: { from: source, ...node },
});
const offsetNeedsKey = "✗ the source has no key: offset needs one to page in a stable order";

export const queryCases: readonly (readonly [unknown, readonly (readonly [string, string])[]])[] = [
  [
    { u: { from: "users", onMissing: "skip", select: { id: "id" } } },
    [["u.onMissing", '✗ onMissing is "fail"']],
  ],
  [
    {
      p: {
        from: "posts",
        select: {
          author: { from: "author", onMissing: "fail", select: { id: "id" } },
        },
      },
    },
    [
      [
        "p.select.author.onMissing",
        "✗ onMissing takes a node selected at the query's root, not one inside a row, counted or tested",
      ],
    ],
  ],
  [
    { n: { count: { from: "users", onMissing: "fail" } } },
    [
      [
        "n.count.onMissing",
        "✗ onMissing takes a node selected at the query's root, not one inside a row, counted or tested",
      ],
    ],
  ],
  [
    { p: { from: "posts", select: { x: "../nope" } } },
    [
      [
        "p.select.x",
        "✗ '../nope': unknown segment 'nope' (valid: '../users', '../posts', '../comments', '../$p')",
      ],
    ],
  ],
  [
    {
      a: { from: "posts", lock: "row", select: { id: "id" } },
      b: {
        from: "posts",
        lock: "update",
        onLocked: "later",
        select: { id: "id" },
      },
      c: { from: "posts", onLocked: "skip", select: { id: "id" } },
    },
    [
      ["a.lock", '✗ lock is "update", "noKeyUpdate", "share" or "keyShare"'],
      ["b.onLocked", '✗ onLocked is "wait", "skip" or "fail"'],
      ["c.onLocked", "✗ onLocked needs a lock"],
    ],
  ],
  [
    { d: { count: { from: "comments", lock: "share" } } },
    [
      [
        "d.count.lock",
        "✗ lock takes the rows of a node selected as a field, not of one counted or tested",
      ],
    ],
  ],
  [
    { p: { from: "posts", select: { x: "author" } } },
    [["p.select.x", "✗ 'author': got a row, expected a value, a set of values or a node"]],
  ],
  [
    {
      p: {
        from: "posts",
        select: { x: { eq: ["comments/message", { value: "a" }] } },
      },
    },
    [
      [
        "p.select.x.eq.0",
        "✗ 'comments/message': got a set of string (the path crosses a 'many' relation), expected a single value",
      ],
    ],
  ],
  [
    { p: { from: "posts", select: { x: { count: "author" } } } },
    [["p.select.x.count", "✗ 'author': got a row, expected a set of rows or values"]],
  ],
  [
    { p: { from: "posts", select: { id: "id" }, where: "content" } },
    [["p.where", "✗ 'content': got a single string, expected a boolean"]],
  ],
  [
    {
      p: {
        from: "posts",
        select: { id: "id" },
        where: { eq: ["likes", "content"] },
      },
    },
    [["p.where.eq.1", "✗ cannot compare number with string"]],
  ],
  [
    {
      p: {
        from: "comments",
        select: { id: "id" },
        where: { eq: ["parent_id", null] },
      },
    },
    [
      [
        "p.where.eq.1",
        "✗ comparing with null never matches in SQL, use { isNull: [...] } or { isNotDistinct: [...] }",
      ],
    ],
  ],
  [
    { p: { from: "posts", select: { x: "author/../id" } } },
    [["p.select.x", "✗ 'author/../id': '..' is only allowed at the start of a path"]],
  ],
  [
    { p: { from: "posts", select: { x: "content/length" } } },
    [["p.select.x", "✗ 'content/length': 'content' is a column, the path cannot go further"]],
  ],
  [
    {
      p: {
        from: "posts",
        select: { id: "id" },
        where: { eq: ["content", "hello"] },
      },
    },
    [
      [
        "p.where.eq.1",
        "✗ 'hello': unknown segment 'hello' (a string is a path; a string literal is written { value: \"...\" }) (valid: 'id', 'user_id', 'content', 'likes', 'slug', 'author', 'comments', '$id')",
      ],
    ],
  ],
  [
    {
      p: {
        from: "users",
        select: { id: "id" },
        where: { not: [{ eq: ["nickname", { value: "bob" }] }] },
      },
    },
    [
      [
        "p.where.not.0",
        "✗ got a single boolean | null, expected a boolean that is never unknown (NOT unknown stays unknown, the NULL rows would be dropped): compare with isDistinct/isNotDistinct or test isNull",
      ],
    ],
  ],
  [
    {
      p: {
        from: "users",
        select: { id: "id" },
        where: { neq: ["nickname", { value: "bob" }] },
      },
    },
    [
      [
        "p.where.neq.0",
        "✗ neq on a nullable operand is unknown for NULL, those rows never match: use { isDistinct: [...] }",
      ],
    ],
  ],
  [
    {
      p: {
        from: "comments",
        select: { id: "id" },
        where: { neq: ["parent/user_id", "user_id"] },
      },
    },
    [
      [
        "p.where.neq.0",
        "✗ neq on a nullable operand is unknown for NULL, those rows never match: use { isDistinct: [...] }",
      ],
    ],
  ],
  [
    { p: { from: "posts", select: { a: "$a", id: "id" } } },
    [
      [
        "p.select.a",
        "✗ '$a': cycle /$p/$a → /$p/$a (valid: 'id', 'user_id', 'content', 'likes', 'slug', 'author', 'comments', '$id')",
      ],
    ],
  ],
  [
    { p: { from: "posts", select: { a: "$b", b: "$a", id: "id" } } },
    [
      [
        "p.select.a",
        "✗ '$b' → '$a': cycle /$p/$a → /$p/$b → /$p/$a (valid: 'id', 'user_id', 'content', 'likes', 'slug', 'author', 'comments', '$id')",
      ],
      [
        "p.select.b",
        "✗ '$a' → '$b': cycle /$p/$b → /$p/$a → /$p/$b (valid: 'id', 'user_id', 'content', 'likes', 'slug', 'author', 'comments', '$id')",
      ],
    ],
  ],
  [
    {
      p: {
        from: "posts",
        select: {
          list: {
            from: "comments",
            select: { id: "id" },
            where: { gt: ["../$n", 1] },
          },
          n: { count: "$list" },
        },
      },
    },
    [
      [
        "p.select.list.where.gt.0",
        "✗ '../$n' → '$list': cycle /$p/$list → /$p/$n → /$p/$list (valid: '../id', '../user_id', '../content', '../likes', '../slug', '../author', '../comments')",
      ],
      [
        "p.select.n.count",
        "✗ '$list' → '../$n': cycle /$p/$n → /$p/$list → /$p/$n (valid: 'id', 'user_id', 'content', 'likes', 'slug', 'author', 'comments')",
      ],
    ],
  ],
  [
    {
      p: {
        from: "posts",
        select: {
          list: {
            from: "comments",
            select: { top: { from: "comments", limit: 1 } },
          },
          n: { count: "$list/$top" },
        },
      },
    },
    [
      [
        "p.select.n.count",
        "✗ '$list/$top': '$top' has a limit or an offset, it can only start a path in v1",
      ],
    ],
  ],
  [
    {
      p: {
        from: "posts",
        select: {
          list: {
            from: "comments",
            select: {
              rest: {
                from: "comments",
                offset: 1,
                orderBy: [{ asc: "id" }],
                select: { id: "id" },
              },
            },
          },
          n: { count: "$list/$rest" },
        },
      },
    },
    [
      [
        "p.select.n.count",
        "✗ '$list/$rest': '$rest' has a limit or an offset, it can only start a path in v1",
      ],
    ],
  ],
  [
    { p: { from: "posts", offset: 10, select: { id: "id" } } },
    [
      [
        "p.offset",
        "✗ offset needs an orderBy that covers a key of 'posts' (\"id\"): rows with equal sort keys would move between pages",
      ],
    ],
  ],
  [
    {
      u: {
        from: "users",
        offset: { param: "skip" },
        orderBy: [{ desc: "first_name" }, { asc: { concat: ["email", { value: "" }] } }],
        select: { id: "id" },
      },
    },
    [
      [
        "u.offset",
        '✗ offset needs an orderBy that covers a key of \'users\' ("id" | "email"): rows with equal sort keys would move between pages',
      ],
    ],
  ],
  [
    { p: { from: "posts", limit: "ten", select: { id: "id" } } },
    [["p.limit", '✗ limit is a non-negative integer or { param: "..." }']],
  ],
  [
    { p: { from: "posts", order: [{ asc: "id" }], select: { id: "id" } } },
    [
      [
        "p.order",
        "✗ a node holds from, select, where, groupBy, having, orderBy, after, limit, offset, lock, onLocked and onMissing, not 'order'",
      ],
    ],
  ],
  [
    { p: { from: "posts", orderBy: { asc: "id" }, select: { id: "id" } } },
    [["p.orderBy", "✗ orderBy is a list of { asc: ... } or { desc: ... }"]],
  ],
  [
    {
      p: {
        from: "posts",
        orderBy: [{ asc: "id", desc: "likes" }],
        select: { id: "id" },
      },
    },
    [["p.orderBy.0", "✗ an orderBy item is { asc: ... } or { desc: ... }"]],
  ],
  [
    {
      p: {
        from: "posts",
        orderBy: [{ desc: "comments/id" }],
        select: { id: "id" },
      },
    },
    [
      [
        "p.orderBy.0.desc",
        "✗ 'comments/id': got a set of number (the path crosses a 'many' relation), expected a single value that can be sorted (json cannot)",
      ],
    ],
  ],
  [
    {
      p: {
        from: "posts",
        orderBy: [{ desc: { param: "column" } }],
        select: { id: "id" },
      },
    },
    [
      [
        "p.orderBy.0.desc.param",
        "✗ cannot infer the type of 'column': write it where a column or an operand gives it a type",
      ],
    ],
  ],
  [
    {
      p: {
        from: "posts",
        select: {
          first: {
            from: "comments",
            limit: 1,
            orderBy: [{ asc: "../$nbFirst" }],
            select: { id: "id" },
          },
          nbFirst: { count: "$first" },
        },
      },
    },
    [
      [
        "p.select.first.orderBy.0.asc",
        "✗ '../$nbFirst' → '$first': cycle /$p/$first → /$p/$nbFirst → /$p/$first (valid: '../id', '../user_id', '../content', '../likes', '../slug', '../author', '../comments')",
      ],
      [
        "p.select.nbFirst.count",
        "✗ '$first' → '../$nbFirst': cycle /$p/$nbFirst → /$p/$first → /$p/$nbFirst (valid: 'id', 'user_id', 'content', 'likes', 'slug', 'author', 'comments')",
      ],
    ],
  ],
  [
    { n: { count: "nope" }, v: { param: "version" } },
    [
      [
        "n.count",
        "✗ 'nope': unknown segment 'nope' (a string is a path; a string literal is written { value: \"...\" }) (valid: 'users', 'posts', 'comments', '$v')",
      ],
      [
        "v.param",
        "✗ cannot infer the type of 'version': write it where a column or an operand gives it a type",
      ],
    ],
  ],
  [
    {
      p: {
        from: "posts",
        select: { x: { eq: [{ param: "a" }, { param: "b" }] } },
      },
    },
    [["p.select.x.eq.0", "✗ cannot infer the type of 'a': both operands are params"]],
  ],
  [
    { p: { from: "posts", select: { x: { param: "a" } } } },
    [
      [
        "p.select.x.param",
        "✗ cannot infer the type of 'a': write it where a column or an operand gives it a type",
      ],
    ],
  ],
  [
    {
      p: {
        from: "posts",
        select: {
          a: { eq: ["likes", { param: "x" }] },
          b: { eq: ["content", { param: "x" }] },
        },
      },
    },
    [["p.select.b.eq.1.param", "✗ param 'x' is used as number and as string"]],
  ],
  [
    { p: { from: "posts", select: { a: { add: ["likes", "content"] } } } },
    [["p.select.a.add.1", "✗ 'content': got a single string, expected a number"]],
  ],
  [
    { p: { from: "posts", select: { a: { eq: ["likes"] } } } },
    [["p.select.a.eq", "✗ eq takes exactly two operands"]],
  ],
  [
    {
      p: {
        from: "posts",
        select: { a: { eq: ["likes", 1], gt: ["likes", 1] } },
      },
    },
    [["p.select.a", "✗ an expression holds one operator, got eq, gt"]],
  ],
  [
    { p: { from: "posts", select: { a: { like: ["likes", 1] } } } },
    [["p.select.a", "✗ unknown operator 'like'"]],
  ],
  [
    {
      p: { from: "posts", select: { x: { in: ["likes", [{ value: "a" }]] } } },
    },
    [["p.select.x.in.1.0", "✗ cannot compare number with string"]],
  ],
  [
    { p: { from: "posts", select: { x: { in: ["likes", [1, null]] } } } },
    [
      [
        "p.select.x.in.1.1",
        "✗ comparing with null never matches in SQL, use { isNull: [...] } or { isNotDistinct: [...] }",
      ],
    ],
  ],
  [
    { p: { from: "posts", select: { x: { in: ["likes", "content"] } } } },
    [["p.select.x.in.1", "✗ 'content': got a single string, expected a set of values"]],
  ],
  [
    {
      p: {
        from: "posts",
        select: { x: { in: ["likes", "comments/message"] } },
      },
    },
    [["p.select.x.in.1", "✗ cannot compare number with string"]],
  ],
  [
    {
      p: {
        from: "posts",
        select: { x: { in: [{ param: "a" }, { param: "b" }] } },
      },
    },
    [["p.select.x.in.0", "✗ cannot infer the type of 'a': both operands are params"]],
  ],
  [
    {
      u: {
        from: "users",
        select: { id: "id" },
        where: {
          and: [{ in: ["id", { param: "x" }] }, { eq: ["id", { param: "x" }] }],
        },
      },
    },
    [["u.where.and.1.eq.1.param", "✗ param 'x' is used as a list and as a single value"]],
  ],
  [
    { p: { from: "posts", select: { x: { in: ["likes"] } } } },
    [
      [
        "p.select.x.in",
        "✗ in takes exactly two operands: a value and a list, a param or a set of values",
      ],
    ],
  ],
  [
    {
      p: {
        from: "posts",
        select: { x: { startsWith: ["likes", { value: "1" }] } },
      },
    },
    [["p.select.x.startsWith.0", "✗ 'likes': got a single number, expected a string"]],
  ],
  [
    { p: { from: "posts", select: { x: { endsWith: ["content"] } } } },
    [["p.select.x.endsWith", "✗ endsWith takes exactly two operands"]],
  ],
  [
    { p: { from: "posts", select: { x: { exists: "content" } } } },
    [["p.select.x.exists", "✗ 'content': got a single string, expected rows"]],
  ],
  [
    { p: { from: "posts", groupBy: [], select: { n: { count: "." } } } },
    [
      [
        "p.groupBy",
        '✗ groupBy lists the paths the rows are grouped by, at least one: the aggregates of every row are read from the root ({ count: "posts" })',
      ],
    ],
  ],
  [
    {
      p: {
        from: "posts",
        groupBy: [{ add: ["likes", 1] }],
        select: { n: { count: "." } },
      },
    },
    [["p.groupBy.0", "✗ groupBy lists paths: columns, or columns through 'one' relations"]],
  ],
  [
    { p: { from: "posts", groupBy: ["user_id"], select: { c: "content" } } },
    [
      [
        "p.select.c",
        "✗ 'content': a group holds several values of it: aggregate it ({ max: ... }) or add it to the groupBy",
      ],
    ],
  ],
  [
    {
      p: {
        from: "posts",
        groupBy: ["user_id"],
        select: { n: { count: "comments" } },
      },
    },
    [
      [
        "p.select.n.count",
        "✗ 'comments': a group reads the columns of its rows and of their 'one' relations: count its rows with { count: \".\" }",
      ],
    ],
  ],
  [
    {
      p: {
        from: "posts",
        groupBy: ["user_id"],
        select: {
          n: { count: { from: ".", where: { gt: ["likes", 5] } } },
          rows: { from: ".", select: { id: "id" } },
        },
      },
    },
    [
      [
        "p.select.n.count.from",
        "✗ '.': a node does not read a group's rows: count them ({ count: \".\" }), or read them from the root with '..' for the keys",
      ],
      [
        "p.select.rows.from",
        "✗ '.': a node does not read a group's rows: count them ({ count: \".\" }), or read them from the root with '..' for the keys",
      ],
    ],
  ],
  [
    {
      p: { from: "posts", having: { gt: ["likes", 1] }, select: { id: "id" } },
    },
    [["p.having", "✗ having keeps groups: it needs a groupBy"]],
  ],
  [
    {
      p: {
        from: "posts",
        groupBy: ["user_id"],
        offset: 1,
        orderBy: [{ desc: { count: "." } }],
        select: { n: { count: "." } },
      },
    },
    [
      [
        "p.offset",
        "✗ offset needs an orderBy that covers the groupBy ('user_id'): groups with equal sort keys would move between pages",
      ],
    ],
  ],
  [
    {
      p: {
        from: "posts",
        groupBy: ["user_id"],
        lock: "update",
        select: { n: { count: "." } },
      },
    },
    [["p.lock", "✗ a grouped node locks no row: its rows are groups"]],
  ],
  [
    {
      p: {
        from: "users",
        select: { n: { count: { from: "posts", groupBy: ["user_id"] } } },
      },
    },
    [
      [
        "p.select.n.count.groupBy",
        "✗ a grouped node is selected as a field: its groups are selected, not counted, tested or walked through",
      ],
    ],
  ],
  [
    { p: { from: "posts", select: { x: { sum: "comments/message" } } } },
    [
      [
        "p.select.x.sum",
        "✗ 'comments/message': got a set of string (the path crosses a 'many' relation), expected a set of numbers",
      ],
    ],
  ],
  [
    { p: { from: "posts", select: { x: { avg: "comments/message" } } } },
    [
      [
        "p.select.x.avg",
        "✗ 'comments/message': got a set of string (the path crosses a 'many' relation), expected a set of numbers",
      ],
    ],
  ],
  [
    { p: { from: "posts", select: { x: { countDistinct: "comments" } } } },
    [
      [
        "p.select.x.countDistinct",
        "✗ 'comments': got a set of rows, expected a set of values that compare (json cannot)",
      ],
    ],
  ],
  [
    {
      a: {
        after: [1],
        from: "users",
        offset: 1,
        orderBy: [{ asc: "id" }],
        select: { id: "id" },
      },
      b: {
        after: [{ param: "n" }],
        from: "users",
        orderBy: [{ asc: "nickname" }],
        select: { id: "id" },
      },
      c: {
        after: [1, 2],
        from: "users",
        orderBy: [{ asc: "id" }],
        select: { id: "id" },
      },
      d: {
        after: [{ value: "x" }],
        from: "users",
        orderBy: [{ asc: "id" }],
        select: { id: "id" },
      },
      e: {
        after: [null],
        from: "users",
        orderBy: [{ asc: "id" }],
        select: { id: "id" },
      },
      f: {
        after: ["id"],
        from: "users",
        orderBy: [{ asc: "id" }],
        select: { id: "id" },
      },
    },
    [
      ["a.after", "✗ after and offset both skip rows: write one of them"],
      [
        "b.after",
        '✗ after needs an orderBy that covers a key of \'users\' ("id" | "email"): a row that ties with the cursor would be skipped or read twice',
      ],
      ["c.after", "✗ after takes one value per orderBy item (1), got 2"],
      ["d.after.0", "✗ cannot compare number with string"],
      ["e.after.0", "✗ the sort key is never NULL: its after value cannot be null"],
      ["f.after.0", "✗ an after item is a literal or a param: the sort key of the last row read"],
    ],
  ],
  [
    {
      r: { from: { from: "posts", select: { messages: "comments/message" } } },
    },
    [
      [
        "r.from.select.messages",
        "✗ 'comments/message' gives a set: a field of a source is a value (take the relation as the source)",
      ],
    ],
  ],
  [
    {
      r: {
        from: {
          from: "posts",
          select: { comment: { from: "comments", limit: 1 } },
        },
      },
    },
    [
      [
        "r.from.select.comment",
        "✗ 'comment' gives a set: a field of a source is a value (take the relation as the source)",
      ],
    ],
  ],
  [
    {
      r: {
        from: {
          from: "posts",
          groupBy: ["user_id"],
          select: { likes: "likes" },
        },
      },
    },
    [
      [
        "r.from.select.likes",
        "✗ 'likes' gives a set: a field of a source is a value (take the relation as the source)",
      ],
    ],
  ],
  [
    { n: { count: { from: { from: "posts" } } } },
    [["n.count.from", "✗ a source needs a select: its fields are the columns read from it"]],
  ],
  [
    {
      r: {
        from: { from: "posts", select: { id: "likes" } },
        offset: 1,
        orderBy: [{ asc: "id" }],
      },
    },
    [["r.offset", "✗ the source has no key: offset needs one to page in a stable order"]],
  ],
  [
    { r: { from: { from: "posts", lock: "update", select: { id: "id" } } } },
    [["r.from.lock", "✗ lock takes the rows of a table, not of a source"]],
  ],
  [
    {
      r: {
        from: { from: "posts", select: { id: "id" } },
        groupBy: ["id"],
        lock: "update",
      },
    },
    [["r.lock", "✗ lock takes the rows of a table, not of a source"]],
  ],
  [
    {
      locked: { from: "$r", lock: "update", select: { id: "id" } },
      r: {
        from: { from: "posts", select: { id: "id" } },
        select: { id: "id" },
      },
    },
    [["locked.lock", "✗ lock takes the rows of a table, not of a source"]],
  ],
  [
    { r: { from: { from: "posts", onMissing: "fail", select: { id: "id" } } } },
    [["r.from.onMissing", "✗ onMissing takes a node selected at the query's root, not a source"]],
  ],
  ...["comments", "/comments"].map(
    (from) =>
      [
        {
          posts: {
            from: "posts",
            select: {
              recent: {
                from: { from, select: { id: "id" } },
                select: { id: "id" },
              },
            },
          },
          total: { count: "$posts/$recent" },
        },
        [
          [
            "total.count",
            "✗ '$posts/$recent': '$recent' reads a source, it can only start a path in v1",
          ],
        ],
      ] as const,
  ),
  // Reached through an alias that reads the source: the written `from` is a path, not a source.
  [
    {
      posts: {
        from: "posts",
        select: {
          recent: {
            from: { from: "comments", select: { id: "id" } },
            select: { id: "id" },
          },
          wrap: { from: "$recent", select: { id: "id" } },
        },
      },
      total: { count: "$posts/$wrap" },
    },
    [["total.count", "✗ '$posts/$wrap': '$wrap' reads a source, it can only start a path in v1"]],
  ],
  // Copied, or renamed: the key is kept, in the names of the fields.
  [derived({ from: "posts", select: { id: "id" } }, { offset: 1, orderBy: [{ asc: "id" }] }), []],
  [derived({ from: "posts", select: { n: "id" } }, { after: [1], orderBy: [{ asc: "n" }] }), []],
  [
    derived(
      { from: "posts", limit: 1, select: { id: "id" } },
      { offset: 1, orderBy: [{ asc: "id" }] },
    ),
    [],
  ],
  [
    derived({ from: "posts", select: { n: "id" } }, { offset: 1, orderBy: [{ asc: "id" }] }),
    [
      [
        "r.orderBy.0.asc",
        "✗ 'id': unknown segment 'id' (a string is a path; a string literal is written { value: \"...\" }) (valid: 'n', 'comments')",
      ],
      [
        "r.offset",
        '✗ offset needs an orderBy that covers a key of the source ("n"): rows with equal sort keys would move between pages',
      ],
    ],
  ],
  [
    derived(
      { from: "posts", select: { likes: "likes", n: "id" } },
      { after: [1], orderBy: [{ asc: "likes" }] },
    ),
    [
      [
        "r.after",
        '✗ after needs an orderBy that covers a key of the source ("n"): a row that ties with the cursor would be skipped or read twice',
      ],
    ],
  ],
  // A key with a column copied by several fields is not kept; its 'many' relations go with it.
  [
    derived(
      { from: "posts", select: { id: "id", n: "id" } },
      { offset: 1, orderBy: [{ asc: "id" }] },
    ),
    [["r.offset", offsetNeedsKey]],
  ],
  [
    derived(
      { from: "posts", select: { id: "id", n: "id" } },
      { select: { c: { count: "comments" } } },
    ),
    [
      [
        "r.select.c.count",
        "✗ 'comments': unknown segment 'comments' (a string is a path; a string literal is written { value: \"...\" }) (valid: 'id', 'n')",
      ],
    ],
  ],
  // An expression, a path through a relation, an alias: nothing is copied.
  [
    derived(
      { from: "posts", select: { id: { add: ["id", 0] } } },
      { offset: 1, orderBy: [{ asc: "id" }] },
    ),
    [["r.offset", offsetNeedsKey]],
  ],
  [
    derived(
      { from: "posts", select: { id: "author/id" } },
      { offset: 1, orderBy: [{ asc: "id" }] },
    ),
    [["r.offset", offsetNeedsKey]],
  ],
  [
    derived(
      { from: "posts", select: { a: { add: ["id", 0] }, id: "$a" } },
      { offset: 1, orderBy: [{ asc: "id" }] },
    ),
    [["r.offset", offsetNeedsKey]],
  ],
  // A grouped source has for key the fields that copy its group keys.
  [
    derived(
      {
        from: "posts",
        groupBy: ["user_id"],
        select: { n: { count: "." }, user: "user_id" },
      },
      { offset: 1, orderBy: [{ asc: "user" }] },
    ),
    [],
  ],
  [
    derived(
      { from: "posts", groupBy: ["user_id"], select: { n: { count: "." } } },
      { offset: 1, orderBy: [{ asc: "n" }] },
    ),
    [["r.offset", offsetNeedsKey]],
  ],
  [
    derived(
      { from: "posts", groupBy: ["author/id"], select: { user: "author/id" } },
      { offset: 1, orderBy: [{ asc: "user" }] },
    ),
    [["r.offset", offsetNeedsKey]],
  ],
  // Relations: a 'one' relation whose columns are copied, a 'many' one when its key is kept.
  [
    derived({ from: "posts", select: { u: "user_id" } }, { select: { name: "author/first_name" } }),
    [],
  ],
  [derived({ from: "posts", select: { id: "id" } }, { select: { n: { count: "comments" } } }), []],
  [
    derived({ from: "posts", select: { id: "id" } }, { select: { name: "author/first_name" } }),
    [
      [
        "r.select.name",
        "✗ 'author/first_name': unknown segment 'author': the source does not copy 'user_id' (valid: 'id', 'comments')",
      ],
    ],
  ],
  [
    derived({ from: "posts", select: { u: "user_id" } }, { select: { n: { count: "comments" } } }),
    [
      [
        "r.select.n.count",
        "✗ 'comments': unknown segment 'comments': the source does not copy 'id' (valid: 'u', 'author')",
      ],
    ],
  ],
  // A source of a source keeps what the inner row kept, and misses what it missed.
  [
    derived(
      { from: { from: "posts", select: { u: "user_id" } }, select: { v: "u" } },
      { select: { name: "author/first_name" } },
    ),
    [],
  ],
  [
    derived(
      { from: { from: "posts", select: { id: "id" } }, select: { v: "id" } },
      { select: { name: "author/first_name" } },
    ),
    [
      [
        "r.select.name",
        "✗ 'author/first_name': unknown segment 'author': the source does not copy 'user_id' (valid: 'v', 'comments')",
      ],
    ],
  ],
];

export const mutationCases: readonly (readonly [
  unknown,
  readonly (readonly [string, string])[],
])[] = [
  [
    {
      create: "users",
      onMissing: "fail",
      values: { email: { value: "e" }, first_name: { value: "f" } },
    },
    [["onMissing", "✗ create takes values, onConflict and select, not 'onMissing'"]],
  ],
  [{ delete: "posts", onMissing: "skip", where: true }, [["onMissing", '✗ onMissing is "fail"']]],
  [
    { limit: 1, set: { likes: 1 }, update: "posts", where: true },
    [
      [
        "limit",
        "✗ limit needs an orderBy that covers a key of 'posts' (\"id\"): rows with equal sort keys would make the rows written depend on the database",
      ],
    ],
  ],
  [
    { offset: 1, set: { likes: 1 }, update: "posts", where: true },
    [["offset", "✗ update takes set, where, orderBy, limit, select and onMissing, not 'offset'"]],
  ],
  [
    {
      orderBy: [{ asc: "id" }],
      set: { likes: 1 },
      update: "posts",
      where: true,
    },
    [["orderBy", "✗ orderBy orders the rows a limit keeps: it needs a limit"]],
  ],
  [
    { delete: "posts", limit: 1, where: true },
    [
      [
        "limit",
        "✗ limit needs an orderBy that covers a key of 'posts' (\"id\"): rows with equal sort keys would make the rows written depend on the database",
      ],
    ],
  ],
  [
    { delete: "posts", offset: 1, where: true },
    [["offset", "✗ delete takes where, orderBy, limit, select and onMissing, not 'offset'"]],
  ],
  [
    { set: { likes: 1 }, update: "posts" },
    [
      [
        "where",
        "✗ update without where changes every row of 'posts': write where: true if that is the intent",
      ],
    ],
  ],
  [
    { delete: "posts" },
    [
      [
        "where",
        "✗ delete without where changes every row of 'posts': write where: true if that is the intent",
      ],
    ],
  ],
  [
    { create: "posts", values: { content: { value: "x" } } },
    [["values.user_id", "✗ 'user_id' is NOT NULL without default"]],
  ],
  [
    {
      create: "posts",
      values: { content: { value: "x" }, slug: { value: "x" }, user_id: 1 },
    },
    [["values.slug", "✗ 'slug' is generated, it cannot be written"]],
  ],
  [
    {
      create: "posts",
      values: { author: 1, content: { value: "x" }, user_id: 1 },
    },
    [
      [
        "values.author",
        "✗ 'author' is a 'one' relation: write its foreign key 'user_id', or its row as { create: {...} }",
      ],
    ],
  ],
  [
    {
      create: "comments",
      values: {
        message: { value: "m" },
        post_id: "parent/post_id",
        user_id: 1,
      },
    },
    [
      [
        "values.post_id",
        "✗ 'parent/post_id' reaches 'parent' through 'parent_id': give it in values",
      ],
    ],
  ],
  [
    {
      create: "posts",
      values: { content: { count: "comments" }, likes: 0, user_id: 1 },
    },
    [
      [
        "values.content.count",
        "✗ 'comments': values reads other rows through the 'one' relations of the row only",
      ],
    ],
  ],
  [
    {
      create: "posts",
      values: {
        author: {
          connect: { where: { eq: ["first_name", { value: "Ada" }] } },
        },
        content: { value: "x" },
      },
    },
    [
      [
        "values.author.connect.where",
        '✗ connect takes one row of \'users\': its where fixes a key ("id" | "email")',
      ],
    ],
  ],
  [
    {
      create: "posts",
      values: {
        author: {
          connect: { where: { eq: ["id", 1] } },
          create: { email: { value: "a@b.c" }, first_name: { value: "A" } },
        },
        content: { value: "x" },
      },
    },
    [
      [
        "values.author.connect",
        "✗ 'author' connects a row or creates one, not both: create it when none matches with connect: { where, onMissing: { create: {...} } }",
      ],
    ],
  ],
  [
    {
      create: "posts",
      values: {
        author: { connect: { onMissing: "skip", where: { eq: ["id", 1] } } },
        content: { value: "x" },
      },
    },
    [["values.author.connect.onMissing", '✗ onMissing is "fail" or { create: {...} }']],
  ],
  [
    {
      set: { comments: { connect: { onMissing: "fail", where: true } } },
      update: "posts",
      where: { eq: ["id", 1] },
    },
    [
      [
        "set.comments.connect.onMissing",
        "✗ onMissing takes the connect of a 'one' relation whose foreign key the row holds",
      ],
    ],
  ],
  [
    {
      create: "posts",
      values: {
        author: { connect: { where: { eq: ["id", 1] } } },
        content: { value: "x" },
        user_id: 1,
      },
    },
    [["values.user_id", "✗ 'user_id' is filled from the row of 'author'"]],
  ],
  [
    { create: "posts", values: { content: "/users/email", user_id: 1 } },
    [
      [
        "values.content",
        "✗ '/users/email': values reads other rows through the 'one' relations of the row only",
      ],
    ],
  ],
  [
    {
      create: "comments",
      values: { message: "user_id", post_id: 1, user_id: 1 },
    },
    [
      [
        "values.message",
        "✗ 'user_id': the row being created cannot be read in its own values, use '..' for the parent row or a param",
      ],
    ],
  ],
  [
    {
      create: "posts",
      values: {
        comments: {
          create: [{ message: { value: "m" }, post_id: 1, user_id: "../user_id" }],
        },
        content: { value: "x" },
        user_id: 1,
      },
    },
    [["values.comments.create.0.post_id", "✗ 'post_id' is filled from the parent row"]],
  ],
  [
    {
      create: "posts",
      values: {
        comments: [{ message: { value: "m" }, user_id: "../user_id" }],
        content: { value: "x" },
        user_id: 1,
      },
    },
    [["values.comments", "✗ 'comments' is a 'many' relation: write its rows as { create: [...] }"]],
  ],
  [
    {
      create: "posts",
      values: {
        comments: { create: [], values: [] },
        content: { value: "x" },
        user_id: 1,
      },
    },
    [["values.comments.values", "✗ 'comments' takes create, onConflict and connect, not 'values'"]],
  ],
  [
    {
      create: "posts",
      values: {
        comments: { onConflict: { on: ["id"], set: "nothing" } },
        content: { value: "x" },
        user_id: 1,
      },
    },
    [["values.comments.onConflict", "✗ onConflict needs a create"]],
  ],
  [
    {
      create: "users",
      onConflict: { on: ["nickname"], set: "nothing" },
      values: { email: { param: "e" }, first_name: { param: "f" } },
    },
    [["onConflict.on", "✗ 'nickname' is not a key of 'users': on needs one (\"id\" | \"email\")"]],
  ],
  [
    { create: "users", values: { email: { param: "e" }, first_name: null } },
    [["values.first_name", "✗ 'first_name' is NOT NULL"]],
  ],
  [
    {
      create: "users",
      values: { email: { param: "e" }, first_name: { value: 1 } },
    },
    [["values.first_name", "✗ cannot write a number into 'first_name' (string)"]],
  ],
  [
    { set: { post_id: "parent_id" }, update: "comments", where: true },
    [
      [
        "set.post_id",
        "✗ 'parent_id': got a single number | null, 'post_id' is NOT NULL: use { coalesce: [...] } or { required: [...] }",
      ],
    ],
  ],
  [
    {
      set: {
        comments: { delete: { where: true } },
        content: { concat: ["author/first_name", "content"] },
        likes: { add: ["likes", 1] },
        user_id: { add: ["likes", { count: "comments" }] },
      },
      update: "posts",
      where: true,
    },
    [
      [
        "set.user_id",
        "✗ 'user_id' reads through a relation, so it is written last, after the writes through relations: it cannot read a column this set writes, it would read it as written",
      ],
    ],
  ],
  [
    {
      set: {
        posts: {
          update: {
            set: {
              likes: {
                count: {
                  from: "comments",
                  where: { eq: ["user_id", "../id"] },
                },
              },
            },
          },
        },
      },
      update: "users",
      where: true,
    },
    [
      [
        "set.posts.update.set.likes",
        "✗ 'likes' reads through a relation, so it is written last, after the writes through relations: it cannot read '..' in v1",
      ],
    ],
  ],
  [
    { set: { message: "parent/message" }, update: "comments", where: true },
    [
      [
        "set.message",
        "✗ 'parent/message': got a single string | null, 'message' is NOT NULL: use { coalesce: [...] } or { required: [...] }",
      ],
    ],
  ],
  [
    { set: { likes: { count: "/comments" } }, update: "posts", where: true },
    [["set.likes.count", "✗ '/comments': set reads other rows through the row's relations only"]],
  ],
  [
    { set: { content: "comments/message" }, update: "posts", where: true },
    [
      [
        "set.content",
        "✗ 'comments/message': got a set of string (the path crosses a 'many' relation), expected a single value",
      ],
    ],
  ],
  [
    { set: { likes: { avg: "comments/id" } }, update: "posts", where: true },
    [
      [
        "set.likes",
        "✗ 'likes' is an integer: a number that may not be whole would be rounded or refused, each database its own way",
      ],
    ],
  ],
  [
    { set: { first_name: "posts/content" }, update: "users", where: true },
    [
      [
        "set.first_name",
        "✗ 'posts/content': got a set of string (the path crosses a 'many' relation), expected a single value",
      ],
    ],
  ],
  [
    { set: { slug: { value: "x" } }, update: "posts", where: true },
    [["set.slug", "✗ 'slug' is generated, it cannot be written"]],
  ],
  [
    {
      set: {
        author: { email: { value: "a@b.c" }, first_name: { value: "A" } },
        likes: 1,
      },
      update: "posts",
      where: true,
    },
    [
      [
        "set.author",
        "✗ 'author' gives its key to the updated row: write its foreign key 'user_id'",
      ],
    ],
  ],
  [
    {
      set: { author: { connect: { where: { eq: ["id", 2] } } }, user_id: 1 },
      update: "posts",
      where: true,
    },
    [["set.user_id", "✗ 'user_id' is filled from the row of 'author'"]],
  ],
  [
    {
      set: {
        posts: {
          update: {
            set: { author: { connect: { where: { eq: ["id", 2] } } } },
          },
        },
      },
      update: "users",
      where: true,
    },
    [
      [
        "set.posts.update.set.author",
        "✗ 'author' gives its key to the updated row: write its foreign key 'user_id'",
      ],
    ],
  ],
  [
    { set: { author: 1, likes: 1 }, update: "posts", where: true },
    [
      [
        "set.author",
        "✗ 'author' gives its key to the updated row: write its foreign key 'user_id'",
      ],
    ],
  ],
  [
    {
      set: {
        comments: { create: { message: { value: "m" }, user_id: 1 } },
        likes: 1,
      },
      update: "posts",
      where: true,
    },
    [["set.comments.create", "✗ 'comments' is a 'many' relation: it takes a list of rows"]],
  ],
  [
    { set: { comments: 1, likes: 1 }, update: "posts", where: true },
    [["set.comments", "✗ 'comments' is a 'many' relation: write its rows as { create: [...] }"]],
  ],
  [
    {
      set: { comments: [{ message: { value: "m" }, user_id: 1 }], likes: 1 },
      update: "posts",
      where: true,
    },
    [["set.comments", "✗ 'comments' is a 'many' relation: write its rows as { create: [...] }"]],
  ],
  [
    {
      set: { comments: { create: [{ message: { value: "m" } }] }, likes: 1 },
      update: "posts",
      where: true,
    },
    [["set.comments.create.0.user_id", "✗ 'user_id' is NOT NULL without default"]],
  ],
  [
    {
      create: "posts",
      values: {
        comments: { update: { set: { message: { value: "m" } } } },
        content: { value: "x" },
        user_id: 1,
      },
    },
    [["values.comments.update", "✗ 'comments' takes create, onConflict and connect, not 'update'"]],
  ],
  [
    {
      set: { comments: { create: [], upsert: {} }, likes: 1 },
      update: "posts",
      where: true,
    },
    [
      [
        "set.comments.upsert",
        "✗ 'comments' takes create, onConflict, update, delete, connect and disconnect, not 'upsert'",
      ],
    ],
  ],
  [
    {
      set: {
        comments: { update: { limit: 1, set: { message: { value: "m" } } } },
        likes: 1,
      },
      update: "posts",
      where: true,
    },
    [["set.comments.update.limit", "✗ update takes set and where, not 'limit'"]],
  ],
  [
    {
      set: { comments: { delete: { limit: 1 } }, likes: 1 },
      update: "posts",
      where: true,
    },
    [["set.comments.delete.limit", "✗ delete takes where, not 'limit'"]],
  ],
  [
    {
      set: { comments: { update: { set: {} } }, likes: 1 },
      update: "posts",
      where: true,
    },
    [["set.comments.update.set", "✗ an update writes at least one column or relation"]],
  ],
  [
    {
      set: {
        comments: { delete: { where: { eq: ["user_id", "../nope"] } } },
        likes: 1,
      },
      update: "posts",
      where: true,
    },
    [
      [
        "set.comments.delete.where.eq.1",
        "✗ '../nope': unknown segment 'nope' (valid: '../id', '../user_id', '../content', '../likes', '../slug')",
      ],
    ],
  ],
  [
    {
      set: {
        nickname: { value: "n" },
        posts: {
          update: {
            set: {
              comments: {
                create: [{ message: "../../../first_name", user_id: 1 }],
              },
              likes: 1,
            },
          },
        },
      },
      update: "users",
      where: true,
    },
    [
      [
        "set.posts.update.set.comments.create.0.message",
        "✗ '../../../first_name': nothing above the query root",
      ],
    ],
  ],
  [
    {
      set: {
        author: { update: { set: { nickname: { value: "x" } } } },
        likes: 1,
        user_id: 1,
      },
      update: "posts",
      where: true,
    },
    [
      [
        "set.author",
        "✗ 'author' gives its key to the updated row: write its foreign key 'user_id'",
      ],
    ],
  ],
  [
    {
      set: { comments: { connect: { where: { eq: ["id", 1] } } }, likes: 1 },
      update: "posts",
      where: true,
    },
    [
      [
        "set.comments.connect",
        "✗ connect takes one row to connect to: an update whose where fixes a key, or a create of one row",
      ],
    ],
  ],
  [
    {
      set: { comments: { connect: {} }, likes: 1 },
      update: "posts",
      where: { eq: ["id", 1] },
    },
    [
      [
        "set.comments.connect",
        "✗ connect needs a where: the rows of 'comments' to connect (where: true for all)",
      ],
    ],
  ],
  [
    {
      set: { comments: { disconnect: {} }, likes: 1 },
      update: "posts",
      where: { eq: ["id", 1] },
    },
    [
      [
        "set.comments.disconnect",
        "✗ 'comments' cannot be disconnected: 'post_id' is NOT NULL, delete its rows instead",
      ],
    ],
  ],
  [
    {
      set: { comments: { disconnect: { limit: 1 } }, message: { value: "m" } },
      update: "comments",
      where: { eq: ["id", 1] },
    },
    [["set.comments.disconnect.limit", "✗ disconnect takes where, not 'limit'"]],
  ],
  [
    {
      set: {
        comments: { connect: { limit: 1, where: true } },
        message: { value: "m" },
      },
      update: "comments",
      where: { eq: ["id", 1] },
    },
    [["set.comments.connect.limit", "✗ connect takes where and onMissing, not 'limit'"]],
  ],
  [
    {
      create: "posts",
      values: [
        {
          comments: { connect: { where: true } },
          content: { value: "x" },
          user_id: 1,
        },
      ],
    },
    [
      [
        "values.0.comments.connect",
        "✗ connect takes one row to connect to: an update whose where fixes a key, or a create of one row",
      ],
    ],
  ],
  [
    {
      set: {
        nickname: { value: "n" },
        posts: {
          update: {
            set: {
              comments: { create: [{ message: { value: "m" }, user_id: 1 }] },
              user_id: 2,
            },
          },
        },
      },
      update: "users",
      where: true,
    },
    [
      [
        "set.posts.update.set.user_id",
        "✗ 'user_id' ties the rows of 'posts' to their row: an update that writes through their relations cannot write it (connect or disconnect them instead)",
      ],
    ],
  ],
  [
    { set: {}, update: "posts", where: true },
    [["set", "✗ an update writes at least one column or relation"]],
  ],
  [
    {
      set: { content: { value: "x" }, likes: [{ message: { value: "m" } }] },
      update: "posts",
      where: true,
    },
    [["set.likes", "✗ 'likes' is a column: it takes one value, not a list"]],
  ],
  [
    { delete: "posts", select: { n: { count: "comments" } }, where: true },
    [
      [
        "select.n.count",
        "✗ 'comments': the select of a delete reads the columns of the deleted row only",
      ],
    ],
  ],
  [
    {
      create: "users",
      onConflict: { on: ["email"], set: { first_name: "~new/first_name" } },
      select: { x: "~new/email" },
      values: { email: { param: "e" }, first_name: { param: "f" } },
    },
    [
      [
        "select.x",
        "✗ '~new/email': '~new' is the row proposed to an upsert, it only starts a path in onConflict (set, where)",
      ],
    ],
  ],
  [
    {
      create: "users",
      onConflict: {
        on: ["email"],
        set: "nothing",
        where: { isNull: ["nickname"] },
      },
      values: { email: { param: "e" }, first_name: { param: "f" } },
    },
    [
      [
        "onConflict.where",
        '✗ onConflict.where decides whether the existing row is updated: it needs a set, not "nothing"',
      ],
    ],
  ],
  [
    {
      create: "posts",
      onConflict: {
        on: ["id"],
        set: { likes: "~new/likes" },
        where: { gt: [{ count: "comments" }, 0] },
      },
      values: { content: { param: "c" }, user_id: 1 },
    },
    [
      [
        "onConflict.where.gt.0.count",
        "✗ 'comments': onConflict reads other rows through the 'one' relations of the row only",
      ],
    ],
  ],
  [
    {
      create: "posts",
      values: {
        author: {
          create: { email: { param: "e" }, first_name: { param: "f" } },
        },
        content: { value: "x" },
        user_id: 1,
      },
    },
    [["values.user_id", "✗ 'user_id' is filled from the row of 'author'"]],
  ],
  [
    {
      create: "posts",
      values: {
        author: {
          create: [{ email: { param: "e" }, first_name: { param: "f" } }],
        },
        content: { value: "x" },
      },
    },
    [["values.author.create", "✗ 'author' is a 'one' relation: it takes one row, not a list"]],
  ],
  [
    {
      create: "users",
      values: {
        email: { param: "e" },
        first_name: { param: "f" },
        posts: { create: { content: { value: "x" } } },
      },
    },
    [["values.posts.create", "✗ 'posts' is a 'many' relation: it takes a list of rows"]],
  ],
  [
    {
      create: "posts",
      values: {
        author: { create: { email: "../content", first_name: { param: "f" } } },
        content: { value: "x" },
      },
    },
    [
      [
        "values.author.create.email",
        "✗ '../content': the row of a 'one' relation is created before the row it belongs to, '..' cannot read that row",
      ],
    ],
  ],
  [
    {
      create: "posts",
      values: {
        author: {
          create: { email: { param: "e" }, first_name: { param: "f" } },
          onConflict: { on: ["id"], set: "nothing" },
        },
        content: { value: "x" },
      },
    },
    [
      [
        "values.author.onConflict.on",
        "✗ the existing row of 'author' is read back by 'id': give it in values",
      ],
    ],
  ],
  [
    {
      create: "users",
      values: {
        email: { param: "e" },
        first_name: { param: "f" },
        posts: {
          create: [{ content: { value: "x" } }],
          onConflict: { on: ["content"], set: "nothing" },
        },
      },
    },
    [["values.posts.onConflict.on", "✗ 'content' is not a key of 'posts': on needs one (\"id\")"]],
  ],
  [
    {
      create: "posts",
      values: { content: { value: "x" }, likes: { addd: [1, 2] }, user_id: 1 },
    },
    [["values.likes", "✗ unknown operator 'addd'"]],
  ],
  [
    { set: { likes: { addd: ["likes", 1] } }, update: "posts", where: true },
    [["set.likes", "✗ unknown operator 'addd'"]],
  ],
  [
    {
      create: "posts",
      values: {
        comments: {
          create: [{ message: { value: "m" }, user_id: { addd: [1, 2] } }],
        },
        content: { value: "x" },
        user_id: 1,
      },
    },
    [["values.comments.create.0.user_id", "✗ unknown operator 'addd'"]],
  ],
  [
    {
      create: "users",
      values: { email: { a: 1, b: 2 }, first_name: { param: "f" } },
    },
    [["values.email", "✗ 'email' is a column: it takes one value, not a row"]],
  ],
  [
    { create: "nope", values: {} },
    [["create", "✗ unknown table 'nope' (valid: 'users', 'posts', 'comments')"]],
  ],
];

/** Refused only when the definition targets several dialects (one target accepts them). */
export const portableQueryCases: readonly (readonly [
  unknown,
  readonly (readonly [string, string])[],
])[] = [
  [
    {
      p: {
        from: "posts",
        select: {
          a: { concat: [{ value: "x" }, 1.5] },
          b: { concat: [{ div: ["likes", 2.5] }, { value: "" }] },
          c: { concat: [{ max: "comments/id" }, { coalesce: ["likes", 0.5] }] },
          d: { concat: [{ div: ["likes", 2] }, { sum: "comments/id" }] },
        },
      },
    },
    [
      [
        "p.select.a.concat.1",
        "✗ concat takes no real or decimal number across several targets: each dialect writes it its own way",
      ],
      [
        "p.select.b.concat.0",
        "✗ concat takes no real or decimal number across several targets: each dialect writes it its own way",
      ],
      [
        "p.select.c.concat.1",
        "✗ concat takes no real or decimal number across several targets: each dialect writes it its own way",
      ],
    ],
  ],
];

const CONFLICT_KEYLESS =
  "✗ onConflict needs a source with a key: which of its duplicate rows is written would depend on the database";
const tagsFrom = { from: "/tags", where: { in: ["id", { param: "tagIds" }] } };

/** Cases on the catalog schema (catalog.ts), for what the first schema does not hold. */
export const catalogMutationCases: readonly (readonly [
  unknown,
  readonly (readonly [string, string])[],
])[] = [
  // A link table: connecting its rows would take them from the article they belong to.
  [
    {
      set: { article_tags: { connect: { where: { eq: ["tag_id", 1] } } } },
      update: "articles",
      where: { eq: ["id", 1] },
    },
    [
      [
        "set.article_tags.connect",
        `✗ 'article_tags' cannot be connected: 'article_id' is in a key of 'article_tags', connecting would take its rows from their row: create them instead (onConflict with set "nothing" keeps those already there)`,
      ],
    ],
  ],
  [
    {
      create: "articles",
      values: {
        account_id: 1,
        article_tags: { connect: { where: { eq: ["tag_id", 1] } } },
        title: { value: "t" },
      },
    },
    [
      [
        "values.article_tags.connect",
        `✗ 'article_tags' cannot be connected: 'article_id' is in a key of 'article_tags', connecting would take its rows from their row: create them instead (onConflict with set "nothing" keeps those already there)`,
      ],
    ],
  ],
  // A create with from (ADR 0063 Decisions 4 and 5).
  [
    {
      create: "readings",
      from: "/articles",
      values: [{ article_id: "id", note: { value: "n" } }],
    },
    [["values", "✗ a create with from writes one row per row of its source: values is one object"]],
  ],
  [
    {
      create: "documents",
      from: "/articles",
      onConflict: { on: ["id"], set: { body: "~new/body" } },
      values: { body: "title", id: "id", version: "id" },
    },
    [
      [
        "onConflict.set",
        '✗ onConflict of a create with from is set: "nothing": a row of the source may meet the same key twice',
      ],
    ],
  ],
  // onConflict needs a source with a key: its rows have a total order, whatever the database.
  [
    {
      create: "documents",
      from: "/readings",
      onConflict: { on: ["id"], set: "nothing" },
      values: { body: "note", id: "article_id", version: { value: 1 } },
    },
    [["onConflict.on", CONFLICT_KEYLESS]],
  ],
  [
    {
      create: "documents",
      from: {
        from: "/articles",
        select: { n: { coalesce: ["category_id", { value: 0 }] }, t: "title" },
      },
      onConflict: { on: ["id"], set: "nothing" },
      values: { body: "t", id: "n", version: { value: 1 } },
    },
    [["onConflict.on", CONFLICT_KEYLESS]],
  ],
  [
    {
      set: {
        article_tags: {
          create: { from: "/readings", values: { tag_id: "article_id" } },
          onConflict: { on: ["article_id", "tag_id"], set: "nothing" },
        },
      },
      update: "articles",
      where: { eq: ["id", 1] },
    },
    [["set.article_tags.onConflict.on", CONFLICT_KEYLESS]],
  ],
  [
    {
      create: "documents",
      from: "/articles",
      onConflict: { on: ["id"], set: "nothing", where: true },
      values: { body: "title", id: "id", version: "id" },
    },
    [
      [
        "onConflict.where",
        '✗ onConflict.where decides whether the existing row is updated: it needs a set, not "nothing"',
      ],
    ],
  ],
  [
    {
      create: "articles",
      from: "/accounts",
      values: {
        account_id: "id",
        article_tags: { create: { tag_id: 1 } },
        title: "name",
      },
    },
    [
      [
        "values.article_tags",
        "✗ a create with from writes no nested rows: each would need the key of each created row (write them in another mutation)",
      ],
    ],
  ],
  [
    {
      create: "readings",
      from: "/articles",
      values: { article_id: [{ tag_id: 1 }], note: "title" },
    },
    [
      [
        "values.article_id",
        "✗ a create with from writes no nested rows: each would need the key of each created row (write them in another mutation)",
      ],
    ],
  ],
  [
    {
      create: "articles",
      from: "/accounts",
      values: {
        account_id: "id",
        article_tags: [{ tag_id: 1 }],
        title: "name",
      },
    },
    [
      [
        "values.article_tags",
        "✗ a create with from writes no nested rows: each would need the key of each created row (write them in another mutation)",
      ],
    ],
  ],
  [
    {
      create: "readings",
      from: { from: "articles", onMissing: "fail", where: { eq: ["id", 1] } },
      values: { article_id: "id", note: { value: "n" } },
    },
    [
      [
        "from.onMissing",
        "✗ onMissing takes a node selected at the query's root, not the source of a create",
      ],
    ],
  ],
  [
    {
      create: "readings",
      from: { from: "articles", lock: "update", where: { eq: ["id", 1] } },
      values: { article_id: "id", note: { value: "n" } },
    },
    [["from.lock", "✗ a create with from locks no row: lock the rows in a query first"]],
  ],
  [
    {
      set: {
        article_tags: {
          create: {
            from: { from: "/tags", lock: "update" },
            values: { tag_id: "id" },
          },
        },
      },
      update: "articles",
      where: { eq: ["id", 1] },
    },
    [
      [
        "set.article_tags.create.from.lock",
        "✗ a create with from locks no row: lock the rows in a query first",
      ],
    ],
  ],
  [
    {
      set: {
        article_tags: {
          create: {
            from: { from: "/tags", onMissing: "fail" },
            values: { tag_id: "id" },
          },
        },
      },
      update: "articles",
      where: { eq: ["id", 1] },
    },
    [
      [
        "set.article_tags.create.from.onMissing",
        "✗ onMissing takes a node selected at the query's root, not the source of a create",
      ],
    ],
  ],
  [
    {
      create: "documents",
      from: "/readings",
      onConflict: { on: ["body"], set: "nothing" },
      values: { body: "note", id: "article_id", version: { value: 1 } },
    },
    [["onConflict.on", CONFLICT_KEYLESS]],
  ],
  [
    {
      create: "readings",
      from: "/articles",
      values: { article_id: "category_id", note: { value: "n" } },
    },
    [
      [
        "values.article_id",
        "✗ 'category_id': got a single number | null, 'article_id' is NOT NULL: use { coalesce: [...] } or { required: [...] }",
      ],
    ],
  ],
  [
    {
      create: "readings",
      from: "/articles",
      values: { article_id: "title", note: "title" },
    },
    [["values.article_id", "✗ cannot write a string into 'article_id' (number)"]],
  ],
  [
    { create: "readings", from: "/articles", values: { article_id: "id" } },
    [["values.note", "✗ 'note' is NOT NULL without default"]],
  ],
  [
    {
      create: "readings",
      from: "/articles",
      select: { title: "article/title" },
      values: { article_id: "id", note: { value: "n" } },
    },
    [
      [
        "select.title",
        "✗ 'article/title': 'readings' has no key: the select of a create or an update reads the columns of the written row only",
      ],
    ],
  ],
  [
    {
      create: "readings",
      from: { from: "/articles", select: { key: "id" } },
      values: { article_id: "key", note: "title" },
    },
    [
      [
        "values.note",
        "✗ 'title': unknown segment 'title' (a string is a path; a string literal is written { value: \"...\" }) (valid: 'key')",
      ],
    ],
  ],
  [
    {
      create: "readings",
      from: "/articles",
      values: { article_id: "id", note: { count: "article_tags" } },
    },
    [
      [
        "values.note.count",
        "✗ 'article_tags': values reads other rows through the 'one' relations of the row only",
      ],
    ],
  ],
  // Several parent rows: the update's where fixes no key.
  [
    {
      set: {
        article_tags: { create: { from: tagsFrom, values: { tag_id: "id" } } },
      },
      update: "articles",
      where: { in: ["id", [{ value: 1 }, { value: 2 }]] },
    },
    [
      [
        "set.article_tags.create",
        "✗ a create with from takes one row to write under: an update whose where fixes a key, or a create of one row",
      ],
    ],
  ],
  [
    {
      create: "articles",
      values: [
        {
          account_id: 1,
          article_tags: {
            create: { from: tagsFrom, values: { tag_id: "id" } },
          },
          title: { value: "t" },
        },
        { account_id: 1, title: { value: "u" } },
      ],
    },
    [
      [
        "values.0.article_tags.create",
        "✗ a create with from takes one row to write under: an update whose where fixes a key, or a create of one row",
      ],
    ],
  ],
  // The relation fills the foreign key.
  [
    {
      set: {
        article_tags: {
          create: {
            from: tagsFrom,
            values: { article_id: { value: 1 }, tag_id: "id" },
          },
        },
      },
      update: "articles",
      where: { eq: ["id", 1] },
    },
    [["set.article_tags.create.values.article_id", "✗ 'article_id' is filled from the parent row"]],
  ],
  // A conflict keeps the rows that exist; no nested rows.
  [
    {
      set: {
        article_tags: {
          create: { from: tagsFrom, values: { tag_id: "id" } },
          onConflict: {
            on: ["article_id", "tag_id"],
            set: { tag_id: "tag_id" },
          },
        },
      },
      update: "articles",
      where: { eq: ["id", 1] },
    },
    [
      [
        "set.article_tags.onConflict.set",
        '✗ onConflict of a create with from is set: "nothing": a row of the source may meet the same key twice',
      ],
    ],
  ],
  [
    {
      set: {
        article_tags: {
          create: {
            from: tagsFrom,
            values: { tag: { create: { name: { value: "n" } } } },
          },
        },
      },
      update: "articles",
      where: { eq: ["id", 1] },
    },
    [
      [
        "set.article_tags.create.values.tag",
        "✗ a create with from writes no nested rows: each would need the key of each created row (write them in another mutation)",
      ],
    ],
  ],
  // A 'one' relation takes one row, not a source's rows.
  [
    {
      set: {
        author: { create: { from: "/accounts", values: { name: "name" } } },
      },
      update: "articles",
      where: { eq: ["id", 1] },
    },
    [["set.author.create", "✗ 'author' is a 'one' relation: it takes one row, not a list"]],
  ],
  [
    {
      set: {
        article_tags: {
          create: { from: tagsFrom, values: [{ tag_id: "id" }] },
        },
      },
      update: "articles",
      where: { eq: ["id", 1] },
    },
    [
      [
        "set.article_tags.create.values",
        "✗ a create with from writes one row per row of its source: values is one object",
      ],
    ],
  ],
  [
    {
      set: {
        article_tags: {
          create: { from: tagsFrom, limit: 1, values: { tag_id: "id" } },
        },
      },
      update: "articles",
      where: { eq: ["id", 1] },
    },
    [["set.article_tags.create.limit", "✗ create takes from and values, not 'limit'"]],
  ],
];

/** Queries on the catalog: a composite key (article_tags) kept or not by a source. */
export const catalogQueryCases: readonly (readonly [
  unknown,
  readonly (readonly [string, string])[],
])[] = [
  [
    derived(
      { from: "article_tags", select: { a: "article_id", t: "tag_id" } },
      {
        offset: 1,
        orderBy: [{ asc: "a" }, { asc: "t" }],
        select: { name: "tag/name" },
      },
    ),
    [],
  ],
  [
    derived(
      { from: "article_tags", select: { t: "tag_id" } },
      { offset: 1, orderBy: [{ asc: "t" }], select: { name: "tag/name" } },
    ),
    [["r.offset", offsetNeedsKey]],
  ],
  [
    derived(
      { from: "article_tags", select: { t: "tag_id" } },
      { select: { title: "article/title" } },
    ),
    [
      [
        "r.select.title",
        "✗ 'article/title': unknown segment 'article': the source does not copy 'article_id' (valid: 't', 'tag')",
      ],
    ],
  ],
];
