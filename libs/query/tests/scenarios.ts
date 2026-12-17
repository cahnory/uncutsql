// One scenario, run on SQLite and on PostgreSQL: the same definitions give the same results.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";

import { checkMutation, checkQuery } from "../src/define.ts";
import { runMutation, runQuery } from "../src/execute.ts";
import { database, GraphMissingError, run } from "../src/index.ts";
import type { GraphExecutor, GraphSchema } from "../src/index.ts";

export const seedSql = `
INSERT INTO users (email, first_name, nickname) VALUES ('ada@example.com', 'Ada', NULL), ('bob@example.com', 'Bob', 'bob');
INSERT INTO posts (user_id, content, likes) VALUES (1, 'Hello', 80), (2, 'World', 3);
INSERT INTO comments (post_id, user_id, parent_id, message) VALUES (1, 1, NULL, 'first'), (1, 2, 1, 'reply'), (2, 1, NULL, 'nice');
`;

const feed = {
  postList: {
    from: "posts",
    select: {
      author: { from: "author", select: { id: "id", name: "first_name", nickname: "nickname" } },
      authorPostCount: { count: "author/posts" },
      body: "content",
      commentList: {
        from: "comments",
        select: {
          authorName: "author/first_name",
          body: "message",
          label: { concat: ["author/first_name", { value: ": " }, "message"] },
          parent: { from: "parent", select: { id: "id" } },
        },
        // `.` is the comment, `..` the post around it
        where: { or: [{ eq: ["user_id", "../user_id"] }, { gt: ["../likes", 75] }] },
      },
      id: "id",
      isPopular: { gt: ["likes", { param: "minLikes" }] },
      nbComments: { count: "comments" },
      nbShownComments: { count: "$commentList" },
      totalLikes: { sum: "/posts/likes" },
    },
  },
  topAuthor: {
    from: "users",
    limit: 1,
    select: { id: "id", name: "first_name" },
    where: { gt: [{ count: "posts" }, 0] },
  },
};

const read = (executor: GraphExecutor, schema: GraphSchema, definition: unknown, params = {}) => {
  const checked = checkQuery(schema, definition);
  assert.deepEqual(checked.issues, []);
  return Effect.runPromise(runQuery(executor, checked, params));
};

const write = (executor: GraphExecutor, schema: GraphSchema, definition: unknown, params = {}) => {
  const checked = checkMutation(schema, definition);
  assert.deepEqual(checked.issues, []);
  return Effect.runPromise(Effect.result(runMutation(executor, checked, params)));
};

const success = <A, E>(result: Result.Result<A, E>): A => {
  assert.ok(Result.isSuccess(result), JSON.stringify(result));
  return result.success;
};

const derivedSources = async (executor: GraphExecutor, schema: GraphSchema): Promise<void> => {
  const db = database(schema, { targets: ["sqlite", "postgresql"] });
  const counts = db.dynamicQuery({
    byUser: {
      from: {
        from: "comments",
        groupBy: ["user_id", "post_id"],
        having: { gte: [{ count: "." }, { param: "minComments" }] },
        select: { comments: { count: "." }, user: "user_id" },
      },
      groupBy: ["user"],
      orderBy: [{ asc: "user" }],
      select: { mean: { avg: "comments" }, user: "user" },
    },
  });
  assert.deepEqual(await Effect.runPromise(run(executor, counts, { minComments: 1 })), {
    byUser: [
      { mean: 1, user: 1 },
      { mean: 1, user: 2 },
    ],
  });
  assert.deepEqual(await Effect.runPromise(run(executor, counts, { minComments: 2 })), {
    byUser: [],
  });

  const correlated = db.dynamicQuery({
    posts: {
      from: "posts",
      select: {
        id: "id",
        latest: {
          from: {
            from: "/comments",
            limit: 1,
            orderBy: [{ desc: "id" }],
            select: { author: "author/nickname", id: "id", message: "message" },
            where: { eq: ["post_id", "../id"] },
          },
          orderBy: [{ asc: "id" }],
          select: { author: "author", message: "message" },
        },
        shown: { count: "$latest/id" },
        total: {
          count: {
            from: {
              from: "/comments",
              select: { id: "id" },
              where: { eq: ["post_id", "../id"] },
            },
          },
        },
      },
    },
  });
  assert.deepEqual(await Effect.runPromise(run(executor, correlated)), {
    posts: [
      { id: 1, latest: [{ author: "bob", message: "reply" }], shown: 1, total: 2 },
      { id: 2, latest: [{ author: null, message: "nice" }], shown: 1, total: 1 },
    ],
  });

  const twoSources = db.dynamicQuery({
    comments: {
      from: {
        from: {
          from: "comments",
          limit: 2,
          offset: 1,
          orderBy: [{ desc: "id" }],
          select: { id: "$original", message: "message", original: "id" },
        },
        select: { body: "message", id: "id" },
      },
      orderBy: [{ asc: "id" }],
      select: { body: "body", id: "id" },
    },
  });
  assert.deepEqual(await Effect.runPromise(run(executor, twoSources)), {
    comments: [
      { body: "first", id: 1 },
      { body: "reply", id: 2 },
    ],
  });

  const missing = db.dynamicQuery({
    empty: {
      from: {
        from: {
          from: "/comments",
          select: { id: "id" },
          where: { eq: ["id", 999] },
        },
        select: { id: "id" },
      },
      orderBy: [{ asc: "id" }],
      select: { id: "id" },
    },
    latest: {
      from: { from: "$empty", select: { id: "id" } },
      onMissing: "fail",
      orderBy: [{ asc: "id" }],
      select: { id: "id" },
    },
  });
  const result = await Effect.runPromise(Effect.result(run(executor, missing)));
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof GraphMissingError);
  assert.equal(result.failure.table, "comments");
  assert.equal(result.failure.path, "latest");
  assert.equal(result.failure.message, `no row of 'comments' for 'latest' (onMissing: "fail")`);
};

/** The keys and relations a derived row keeps from the columns it copies (ADR 0063 Decision 3). */
const derivedKeys = async (executor: GraphExecutor, schema: GraphSchema): Promise<void> => {
  const db = database(schema, { targets: ["sqlite", "postgresql"] });
  // A renamed foreign key still joins the relation; a copied key orders the rows and reads the
  // 'many' relation.
  const relations = db.dynamicQuery({
    posts: {
      from: { from: "posts", select: { id: "id", owner: "user_id" } },
      select: {
        id: "id",
        messages: "comments/message",
        name: "author/first_name",
        shown: { count: "comments" },
      },
    },
  });
  assert.deepEqual(await Effect.runPromise(run(executor, relations)), {
    posts: [
      { id: 1, messages: ["first", "reply"], name: "Ada", shown: 2 },
      { id: 2, messages: ["nice"], name: "Bob", shown: 1 },
    ],
  });
  const comments = {
    from: "comments",
    select: { id: "id", message: "message" },
  };
  const paged = db.dynamicQuery({
    after: {
      after: [{ param: "last" }],
      from: comments,
      orderBy: [{ asc: "id" }],
      select: { id: "id" },
    },
    cut: {
      from: { ...comments, limit: 2, orderBy: [{ asc: "id" }] },
      offset: 1,
      orderBy: [{ asc: "id" }],
      select: { id: "id" },
    },
    offset: {
      from: comments,
      limit: 1,
      offset: 1,
      orderBy: [{ asc: "id" }],
      select: { id: "id" },
    },
    one: {
      from: comments,
      select: { message: "message" },
      where: { eq: ["id", { param: "id" }] },
    },
  });
  assert.deepEqual(await Effect.runPromise(run(executor, paged, { id: 3, last: 1 })), {
    after: [{ id: 2 }, { id: 3 }],
    cut: [{ id: 2 }],
    offset: [{ id: 2 }],
    one: { message: "nice" },
  });
  assert.deepEqual(await Effect.runPromise(run(executor, paged, { id: 99, last: 3 })), {
    after: [],
    cut: [{ id: 2 }],
    offset: [{ id: 2 }],
    one: null,
  });
  // A grouped node pages by its group keys even over a keyless source: `likes` is an expression,
  // so the source copies no key column. A grouped source keyed by its copied group key pages too.
  const grouped = db.dynamicQuery({
    after: {
      after: [{ param: "lastUser" }],
      from: { from: "posts", select: { likes: { add: ["likes", 0] }, user: "user_id" } },
      groupBy: ["user"],
      orderBy: [{ asc: "user" }],
      select: { likes: { sum: "likes" }, user: "user" },
    },
    groupedSource: {
      from: { from: "posts", groupBy: ["user_id"], select: { n: { count: "." }, user: "user_id" } },
      offset: 1,
      orderBy: [{ asc: "user" }],
      select: { n: "n", user: "user" },
    },
    offset: {
      from: { from: "posts", select: { likes: { add: ["likes", 0] }, user: "user_id" } },
      groupBy: ["user"],
      offset: 1,
      orderBy: [{ asc: "user" }],
      select: { likes: { sum: "likes" }, user: "user" },
    },
  });
  assert.deepEqual(await Effect.runPromise(run(executor, grouped, { lastUser: 1 })), {
    after: [{ likes: 3, user: 2 }],
    groupedSource: [{ n: 1, user: 2 }],
    offset: [{ likes: 3, user: 2 }],
  });
  assert.deepEqual(await Effect.runPromise(run(executor, grouped, { lastUser: 0 })), {
    after: [
      { likes: 80, user: 1 },
      { likes: 3, user: 2 },
    ],
    groupedSource: [{ n: 1, user: 2 }],
    offset: [{ likes: 3, user: 2 }],
  });
};

/** Runs every step on a database that holds the schema and the seed. */
export const scenario = async (executor: GraphExecutor, schema: GraphSchema): Promise<void> => {
  await derivedSources(executor, schema);
  await derivedKeys(executor, schema);
  assert.deepEqual(await read(executor, schema, feed, { minLikes: 10 }), {
    postList: [
      {
        author: { id: 1, name: "Ada", nickname: null },
        authorPostCount: 1,
        body: "Hello",
        commentList: [
          { authorName: "Ada", body: "first", label: "Ada: first", parent: null },
          { authorName: "Bob", body: "reply", label: "Bob: reply", parent: { id: 1 } },
        ],
        id: 1,
        isPopular: true,
        nbComments: 2,
        nbShownComments: 2,
        totalLikes: 83,
      },
      {
        author: { id: 2, name: "Bob", nickname: "bob" },
        authorPostCount: 1,
        body: "World",
        commentList: [],
        id: 2,
        isPopular: false,
        nbComments: 1,
        nbShownComments: 0,
        totalLikes: 83,
      },
    ],
    topAuthor: [{ id: 1, name: "Ada" }],
  });

  // References between aliases: a value is inlined, a node gives its rows (its where, its limit).
  assert.deepEqual(
    await read(executor, schema, {
      postList: {
        from: "posts",
        select: {
          commentList: {
            from: "comments",
            select: { id: "id", siblings: { count: "../$commentList" } },
          },
          firstCommentId: { min: "$commentList/id" },
          heading: { concat: ["$title", { value: "!" }] },
          latest: { from: "comments", limit: 1, select: { id: "id" } },
          nbLatest: { count: "$latest" },
          title: "content",
        },
        where: { eq: ["id", 1] },
      },
    }),
    {
      // `where` fixes the key `id`: one post or null, not a list.
      postList: {
        commentList: [
          { id: 1, siblings: 2 },
          { id: 2, siblings: 2 },
        ],
        firstCommentId: 1,
        heading: "Hello!",
        latest: [{ id: 1 }],
        nbLatest: 1,
        title: "Hello",
      },
    },
  );

  // Order, pages and values read from the root. NULL sorts last on both databases.
  const ordered = {
    hasPosts: { gt: [{ count: "posts" }, 0] },
    maxLikes: { max: "posts/likes" },
    nbPosts: { count: "posts" },
    page: {
      from: "comments",
      limit: { param: "pageSize" },
      offset: { param: "skip" },
      orderBy: [{ asc: "id" }],
      select: { id: "id" },
    },
    postList: {
      from: "posts",
      orderBy: [{ asc: "$nbComments" }, { asc: 0 }],
      select: {
        id: "id",
        lastComment: {
          from: "comments",
          limit: 1,
          orderBy: [{ desc: "id" }],
          select: { id: "id" },
        },
        nbComments: { count: "comments" },
        nbOlder: { count: "$older" },
        newestFirst: { from: "comments", orderBy: [{ desc: "id" }], select: { id: "id" } },
        older: { from: "comments", offset: 1, orderBy: [{ desc: "id" }], select: { id: "id" } },
      },
    },
    users: { from: "users", orderBy: [{ asc: "nickname" }, { asc: "id" }], select: { id: "id" } },
  };
  assert.deepEqual(await read(executor, schema, ordered, { pageSize: 2, skip: 1 }), {
    hasPosts: true,
    maxLikes: 80,
    nbPosts: 2,
    page: [{ id: 2 }, { id: 3 }],
    postList: [
      {
        id: 2,
        lastComment: [{ id: 3 }],
        nbComments: 1,
        nbOlder: 0,
        newestFirst: [{ id: 3 }],
        older: [],
      },
      {
        id: 1,
        lastComment: [{ id: 2 }],
        nbComments: 2,
        nbOlder: 1,
        newestFirst: [{ id: 2 }, { id: 1 }],
        older: [{ id: 1 }],
      },
    ],
    users: [{ id: 2 }, { id: 1 }],
  });
  // after: the rows after the last one read, in the node's order. The nickname may be NULL, which
  // sorts last: Bob ('bob'), then Ada (NULL).
  const next = {
    users: {
      after: [{ param: "nickname" }, { param: "id" }],
      from: "users",
      limit: 1,
      orderBy: [{ asc: "nickname" }, { asc: "id" }],
      select: { id: "id" },
    },
  };
  assert.deepEqual(await read(executor, schema, next, { id: 2, nickname: "bob" }), {
    users: [{ id: 1 }],
  });
  assert.deepEqual(await read(executor, schema, next, { id: 1, nickname: null }), { users: [] });
  assert.deepEqual(await read(executor, schema, next, { id: 0, nickname: null }), {
    users: [{ id: 1 }],
  });
  assert.deepEqual(
    await read(executor, schema, {
      comments: {
        after: [3],
        from: "comments",
        orderBy: [{ desc: "id" }],
        select: { id: "id" },
      },
    }),
    { comments: [{ id: 2 }, { id: 1 }] },
  );

  // A negative count means no limit to SQLite and an error to PostgreSQL: it is refused first.
  const negative = await Effect.runPromise(
    Effect.result(runQuery(executor, checkQuery(schema, ordered), { pageSize: 2, skip: -1 })),
  );
  assert.ok(Result.isFailure(negative));
  assert.equal(negative.failure._tag, "GraphParamError");

  // in, exists and text tests: the same answers on both databases, case-sensitive.
  assert.deepEqual(
    await read(
      executor,
      schema,
      {
        anyComment: { exists: "comments" },
        users: {
          from: "users",
          orderBy: [{ asc: "id" }],
          select: {
            emptyEnd: { endsWith: ["first_name", { value: "" }] },
            endsOb: { endsWith: ["first_name", { value: "ob" }] },
            hasD: { contains: ["first_name", { value: "d" }] },
            hasPosts: { exists: "posts" },
            id: "id",
            inList: { in: ["first_name", [{ value: "Ada" }, { value: "Zed" }]] },
            inNone: { in: ["id", []] },
            inParam: { in: ["id", { param: "ids" }] },
            inSet: { in: ["id", "/comments/parent/user_id"] },
            startsA: { startsWith: ["first_name", { value: "A" }] },
            startsLowerA: { startsWith: ["first_name", { value: "a" }] },
            wroteReply: {
              exists: { from: "comments", where: { eq: ["message", { value: "reply" }] } },
            },
          },
        },
      },
      { ids: [2] },
    ),
    {
      anyComment: true,
      users: [
        {
          emptyEnd: true,
          endsOb: false,
          hasD: true,
          hasPosts: true,
          id: 1,
          inList: true,
          inNone: false,
          inParam: false,
          inSet: true,
          startsA: true,
          startsLowerA: false,
          wroteReply: false,
        },
        {
          emptyEnd: true,
          endsOb: true,
          hasD: false,
          hasPosts: true,
          id: 2,
          inList: false,
          inNone: false,
          inParam: true,
          inSet: false,
          startsA: false,
          startsLowerA: false,
          wroteReply: true,
        },
      ],
    },
  );

  // A set of values as a field: an array in the order of the walk (each row's key), on both
  // databases; read as rows (one root node) and inside the JSON object (two root fields).
  const values = {
    postList: {
      from: "posts",
      orderBy: [{ asc: "id" }],
      select: {
        authors: "comments/author/first_name",
        commentIds: "comments/id",
        id: "id",
        parentIds: "comments/parent_id",
      },
    },
  };
  assert.deepEqual(await read(executor, schema, { ...values, nbPosts: { count: "posts" } }), {
    nbPosts: 2,
    postList: [
      { authors: ["Ada", "Bob"], commentIds: [1, 2], id: 1, parentIds: [null, 1] },
      { authors: ["Ada"], commentIds: [3], id: 2, parentIds: [null] },
    ],
  });
  assert.deepEqual(
    await read(executor, schema, {
      postList: {
        from: "posts",
        orderBy: [{ asc: "id" }],
        select: {
          authors: "comments/author/first_name",
          commentIds: "comments/id",
          id: "id",
          parentIds: "comments/parent_id",
        },
      },
    }),
    {
      postList: [
        { authors: ["Ada", "Bob"], commentIds: [1, 2], id: 1, parentIds: [null, 1] },
        { authors: ["Ada"], commentIds: [3], id: 2, parentIds: [null] },
      ],
    },
  );

  // countDistinct counts the distinct values that are not NULL.
  assert.deepEqual(
    await read(executor, schema, {
      postList: {
        from: "posts",
        orderBy: [{ asc: "id" }],
        select: {
          commenters: { countDistinct: "comments/user_id" },
          id: "id",
          parents: { countDistinct: "comments/parent_id" },
        },
      },
    }),
    {
      postList: [
        { commenters: 2, id: 1, parents: 1 },
        { commenters: 1, id: 2, parents: 0 },
      ],
    },
  );

  // groupBy: the node's rows are its groups. A key is a value, `.` the group's rows, any other
  // column a set of values to aggregate. A node from the root reads the group's keys with `..`.
  assert.deepEqual(
    await read(executor, schema, {
      byAuthor: {
        from: "comments",
        groupBy: ["user_id", "author/first_name"],
        having: { gt: [{ count: "." }, 0] },
        orderBy: [{ desc: { count: "." } }],
        select: {
          author: "author/first_name",
          ids: {
            from: "/comments",
            orderBy: [{ asc: "id" }],
            select: { id: "id" },
            where: { eq: ["user_id", "../user_id"] },
          },
          last: { max: "id" },
          n: { count: "." },
        },
      },
    }),
    {
      byAuthor: [
        { author: "Ada", ids: [{ id: 1 }, { id: 3 }], last: 3, n: 2 },
        { author: "Bob", ids: [{ id: 2 }], last: 2, n: 1 },
      ],
    },
  );
  // Groups in a node, and pages of groups.
  assert.deepEqual(
    await read(
      executor,
      schema,
      {
        pages: {
          after: [{ param: "user" }],
          from: "comments",
          groupBy: ["user_id"],
          limit: 1,
          orderBy: [{ asc: "user_id" }],
          select: { mean: { avg: "post_id" }, user: "user_id" },
        },
        postList: {
          from: "posts",
          orderBy: [{ asc: "id" }],
          select: {
            byUser: {
              from: "comments",
              groupBy: ["user_id"],
              select: { n: { count: "." }, user: "user_id" },
            },
            id: "id",
          },
        },
      },
      { user: 1 },
    ),
    {
      pages: [{ mean: 1, user: 2 }],
      postList: [
        {
          byUser: [
            { n: 1, user: 1 },
            { n: 1, user: 2 },
          ],
          id: 1,
        },
        { byUser: [{ n: 1, user: 1 }], id: 2 },
      ],
    },
  );

  // avg is an approximate number, NULL over no value.
  assert.deepEqual(
    await read(executor, schema, {
      postList: {
        from: "posts",
        orderBy: [{ asc: "id" }],
        select: {
          id: "id",
          meanCommentId: { avg: "comments/id" },
          none: { avg: "comments/parent_id" },
        },
      },
    }),
    {
      postList: [
        { id: 1, meanCommentId: 1.5, none: 1 },
        { id: 2, meanCommentId: 3, none: null },
      ],
    },
  );

  // An integer beyond 2^53 (SQLite INTEGER is 64-bit) is refused when read, never rounded.
  if (executor.dialect === "sqlite") {
    const big = "9007199254740993";
    await Effect.runPromise(
      executor.all(
        `INSERT INTO users (id, email, first_name) VALUES (${big}, 'big@example.com', 'Big')`,
        [],
      ),
    );
    const refused = await Effect.runPromise(
      Effect.result(
        runQuery(
          executor,
          checkQuery(schema, {
            users: {
              from: "users",
              select: { id: "id" },
              where: { eq: ["email", { value: "big@example.com" }] },
            },
          }),
          {},
        ),
      ),
    );
    assert.ok(Result.isFailure(refused));
    assert.equal(refused.failure._tag, "GraphDecodeError");
    assert.equal((refused.failure as { path: string }).path, "users.id");
    await Effect.runPromise(executor.all(`DELETE FROM users WHERE id = ${big}`, []));
  }

  // NULL: honest result types, explicit intent.
  assert.deepEqual(
    await read(executor, schema, {
      commentList: {
        from: "comments",
        select: {
          id: "id",
          isReply: { not: [{ isNull: ["parent_id"] }] },
          isTopLevel: { isNotDistinct: ["parent_id", null] },
          notBob: { isDistinct: ["author/nickname", { value: "bob" }] },
          repliesToAda: { eq: ["parent/author/first_name", { value: "Ada" }] },
        },
        where: { not: [{ isNotDistinct: ["author/nickname", { value: "bob" }] }] },
      },
    }),
    {
      commentList: [
        { id: 1, isReply: false, isTopLevel: true, notBob: true, repliesToAda: null },
        { id: 3, isReply: false, isTopLevel: true, notBob: true, repliesToAda: null },
      ],
    },
  );

  // Create a post and its first comment: the foreign key comes from the parent, `..` reads it.
  assert.deepEqual(
    success(
      await write(
        executor,
        schema,
        {
          create: "posts",
          select: {
            authorName: "author/first_name",
            comments: { from: "comments", select: { by: "author/first_name", message: "message" } },
            id: "id",
            likes: "likes",
            slug: "slug",
          },
          values: {
            comments: { create: [{ message: { param: "firstComment" }, user_id: "../user_id" }] },
            content: { param: "content" },
            user_id: { param: "authorId" },
          },
        },
        { authorId: 2, content: "New Post", firstComment: "me first" },
      ),
    ),
    {
      authorName: "Bob",
      comments: [{ by: "Bob", message: "me first" }],
      id: 3,
      likes: 0,
      slug: "new post",
    },
  );

  // Upsert: refresh the name of an existing user; DO NOTHING leaves the existing row out.
  const signIn = {
    create: "users",
    onConflict: { on: ["email"], set: { first_name: "~new/first_name" } },
    select: { id: "id", name: "first_name" },
    values: { email: { param: "email" }, first_name: { param: "firstName" } },
  };
  assert.deepEqual(
    success(
      await write(executor, schema, signIn, { email: "ada@example.com", firstName: "Ada L." }),
    ),
    {
      id: 1,
      name: "Ada L.",
    },
  );
  // onConflict.where: the existing row is updated only when it holds, and returned only then.
  const rename = {
    create: "users",
    onConflict: {
      on: ["email"],
      set: { first_name: "~new/first_name" },
      where: { isNull: ["nickname"] },
    },
    select: { name: "first_name" },
    values: { email: { param: "email" }, first_name: { param: "firstName" } },
  };
  assert.deepEqual(
    success(
      await write(executor, schema, rename, { email: "ada@example.com", firstName: "Ada K." }),
    ),
    { name: "Ada K." },
  );
  assert.equal(
    success(await write(executor, schema, rename, { email: "bob@example.com", firstName: "Rob" })),
    null,
  );
  assert.deepEqual(
    await read(executor, schema, {
      bob: {
        from: "users",
        select: { name: "first_name" },
        where: { eq: ["email", { value: "bob@example.com" }] },
      },
    }),
    { bob: { name: "Bob" } },
  );
  assert.deepEqual(
    success(
      await write(executor, schema, {
        create: "users",
        onConflict: { on: ["email"], set: "nothing" },
        select: { email: "email" },
        values: [
          { email: { value: "bob@example.com" }, first_name: { value: "Robert" } },
          { email: { value: "cy@example.com" }, first_name: { value: "Cy" } },
        ],
      }),
    ),
    [{ email: "cy@example.com" }],
  );
  // Without select, the rows share one INSERT: DO NOTHING skips the existing row and the repeated one.
  assert.equal(
    success(
      await write(executor, schema, {
        create: "users",
        onConflict: { on: ["email"], set: "nothing" },
        values: [
          { email: { value: "bob@example.com" }, first_name: { value: "Robert" } },
          { email: { value: "eve@example.com" }, first_name: { value: "Eve" } },
          { email: { value: "eve@example.com" }, first_name: { value: "Eva" } },
        ],
      }),
    ),
    1,
  );

  // Update: `likes` in set is the value before; select reads the row after.
  assert.deepEqual(
    success(
      await write(
        executor,
        schema,
        {
          select: { likes: "likes", nbComments: { count: "comments" } },
          set: { likes: { add: ["likes", 1] } },
          update: "posts",
          where: { eq: ["id", { param: "postId" }] },
        },
        { postId: 1 },
      ),
    ),
    // The where fixes the key: one row, or null when none matches.
    { likes: 81, nbComments: 2 },
  );
  // A select that reads relations is read back after the write, with the run's params.
  const readBack = success(
    await write(
      executor,
      schema,
      {
        select: {
          id: "id",
          posts: {
            from: "posts",
            select: { id: "id" },
            where: { gt: ["likes", { param: "minLikes" }] },
          },
        },
        set: { nickname: "nickname" },
        update: "users",
        where: { in: ["id", { param: "ids" }] },
      },
      { ids: [1, 2], minLikes: 10 },
    ),
  ) as readonly { readonly id: number }[];
  assert.deepEqual(
    [...readBack].sort((a, b) => a.id - b.id),
    [
      { id: 1, posts: [{ id: 1 }] },
      { id: 2, posts: [] },
    ],
  );
  assert.equal(
    success(
      await write(
        executor,
        schema,
        {
          select: { likes: "likes" },
          set: { likes: 1 },
          update: "posts",
          where: { eq: ["id", { param: "postId" }] },
        },
        { postId: 99 },
      ),
    ),
    null,
  );
  assert.equal(
    success(await write(executor, schema, { set: { likes: 0 }, update: "posts", where: true })),
    3,
  );

  // Delete: select reads the deleted rows' columns; without select, the number of rows.
  assert.deepEqual(
    success(
      await write(
        executor,
        schema,
        {
          delete: "comments",
          select: { message: "message" },
          where: { eq: ["post_id", { param: "postId" }] },
        },
        { postId: 3 },
      ),
    ),
    [{ message: "me first" }],
  );
  assert.equal(
    success(
      await write(executor, schema, {
        delete: "comments",
        where: { gt: [{ count: "comments" }, 5] },
      }),
    ),
    0,
  );

  // A failing nested row rolls the whole mutation back: `required` says NULL is a mistake.
  const failed = await write(executor, schema, {
    create: "users",
    values: {
      email: { value: "dan@example.com" },
      first_name: { value: "Dan" },
      posts: { create: [{ content: { required: ["../nickname"] } }] },
    },
  });
  assert.ok(Result.isFailure(failed));
  assert.equal(failed.failure._tag, "GraphExecutionError");
  assert.deepEqual(
    await read(executor, schema, {
      dan: {
        from: "users",
        select: { id: "id" },
        where: { eq: ["email", { value: "dan@example.com" }] },
      },
    }),
    { dan: null },
  );

  // Params are checked against their position before anything is sent.
  const wrongParam = await write(executor, schema, signIn, {
    email: 1,
    firstName: "x",
    other: true,
  });
  assert.ok(Result.isFailure(wrongParam));
  assert.equal(wrongParam.failure._tag, "GraphParamError");
  assert.deepEqual(
    wrongParam.failure._tag === "GraphParamError"
      ? wrongParam.failure.issues.map(({ message }) => message)
      : [],
    ["✗ param 'email' is not a string", "✗ unknown param 'other'"],
  );

  // onMissing: "fail" gives the row, or fails the run when there is none.
  const userOrFail = {
    user: {
      from: "users",
      onMissing: "fail",
      select: { id: "id" },
      where: { eq: ["id", { param: "id" }] },
    },
  };
  assert.deepEqual(await read(executor, schema, userOrFail, { id: 1 }), { user: { id: 1 } });
  const missing = async (
    definition: unknown,
    params: Readonly<Record<string, unknown>>,
    kind: "mutation" | "query",
  ) => {
    const checked =
      kind === "query" ? checkQuery(schema, definition) : checkMutation(schema, definition);
    assert.deepEqual(checked.issues, []);
    const result = await Effect.runPromise(
      Effect.result(
        checked.kind === "query"
          ? runQuery(executor, checked, params)
          : runMutation(executor, checked, params),
      ),
    );
    assert.ok(Result.isFailure(result), JSON.stringify(definition));
    assert.equal(result.failure._tag, "GraphMissingError");
    return result.failure._tag === "GraphMissingError"
      ? { message: result.failure.message, path: result.failure.path, table: result.failure.table }
      : undefined;
  };
  assert.deepEqual(await missing(userOrFail, { id: 999 }, "query"), {
    message: `no row of 'users' for 'user' (onMissing: "fail")`,
    path: "user",
    table: "users",
  });
  // A list fails when it is empty.
  assert.deepEqual(
    await missing(
      {
        users: {
          from: "users",
          onMissing: "fail",
          select: { id: "id" },
          where: { eq: ["email", { value: "nobody@example.com" }] },
        },
      },
      {},
      "query",
    ),
    {
      message: `no row of 'users' for 'users' (onMissing: "fail")`,
      path: "users",
      table: "users",
    },
  );
  const likeOrFail = {
    onMissing: "fail",
    select: { id: "id" },
    set: { likes: { add: ["likes", 1] } },
    update: "posts",
    where: { eq: ["id", { param: "id" }] },
  };
  assert.deepEqual(success(await write(executor, schema, likeOrFail, { id: 1 })), { id: 1 });
  assert.deepEqual(await missing(likeOrFail, { id: 999 }, "mutation"), {
    message: `no row of 'posts' (onMissing: "fail")`,
    path: "",
    table: "posts",
  });
  assert.deepEqual(
    await missing(
      { delete: "comments", onMissing: "fail", where: { eq: ["id", { param: "id" }] } },
      { id: 999 },
      "mutation",
    ),
    { message: `no row of 'comments' (onMissing: "fail")`, path: "", table: "comments" },
  );
};
