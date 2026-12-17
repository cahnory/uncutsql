// Compile-only: the result and param types the types infer from literal definitions.
import { Effect } from "effect";

import { advisoryLock, connect, connectEffect, database, run } from "../src/index.ts";
import type { GraphExecutor, ParamsOf, ResultOf } from "../src/index.ts";
import { schema as catalogSchema } from "./generated/catalog.ts";
import { schema as bigintSchema } from "./generated/schema-bigint.ts";
import type { PostsId as PostId, UsersId as UserId } from "./generated/schema-bigint.ts";
import { schema } from "./generated/schema.ts";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T => true as T;
// A tuple written inline is not identical to the same tuple built by a generic alias for Equal.
type NonEmpty<T> = [T, ...T[]];

const db = database(schema);

const feed = db.query({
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
          label: { concat: ["author/first_name", { value: ": " }, "message"] },
          parent: { from: "parent", select: { id: "id" } },
        },
        where: { or: [{ eq: ["user_id", "../user_id"] }, { gt: ["../likes", 75] }] },
      },
      firstCommentId: { min: "$commentList/id" },
      isPopular: { gt: ["likes", { param: "minLikes" }] },
      nbShownComments: { count: "$commentList" },
      totalLikes: { sum: "/posts/likes" },
    },
  },
  topAuthor: {
    from: "users",
    limit: 1,
    select: { name: "first_name" },
    where: { gt: [{ count: "posts" }, 0] },
  },
});
assertType<
  Equal<
    ResultOf<typeof feed>,
    {
      postList: {
        author: { id: number; name: string; nickname: string | null };
        authorPostCount: number;
        body: string;
        commentList: { authorName: string; label: string; parent: { id: number } | null }[];
        firstCommentId: number | null;
        isPopular: boolean;
        nbShownComments: number;
        totalLikes: number | null;
      }[];
      topAuthor: { name: string }[];
    }
  >
>();
assertType<Equal<ParamsOf<typeof feed>, { minLikes: number }>>();

const means = db.query({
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
assertType<Equal<ResultOf<typeof means>, { byUser: { mean: number | null; user: number }[] }>>();
assertType<Equal<ParamsOf<typeof means>, { minComments: number }>>();

const correlated = db.query({
  posts: {
    from: "posts",
    orderBy: [{ asc: "id" }],
    select: {
      latest: {
        from: {
          from: "/comments",
          limit: { param: "take" },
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
assertType<
  Equal<ResultOf<typeof correlated>, { posts: { latest: { author: string | null }[] }[] }>
>();
assertType<Equal<ParamsOf<typeof correlated>, { take: number }>>();

const projected = db.query({
  rows: {
    from: {
      from: {
        after: [{ param: "cursor" }],
        from: "comments",
        orderBy: [{ asc: "id" }],
        select: { id: "id", message: { concat: ["message", { param: "suffix" }] } },
      },
      orderBy: [{ asc: { add: ["id", { param: "shift" }] } }],
      select: { body: "message", id: "id" },
    },
    orderBy: [{ asc: "id" }],
    select: { body: "body" },
  },
});
assertType<Equal<ResultOf<typeof projected>, { rows: { body: string }[] }>>();
assertType<Equal<ParamsOf<typeof projected>, { cursor: number; shift: number; suffix: string }>>();

const countSource = db.query({
  n: {
    count: {
      from: {
        from: "posts",
        select: { id: "id" },
        where: { gt: ["likes", { param: "minLikes" }] },
      },
    },
  },
});
assertType<Equal<ResultOf<typeof countSource>, { n: number }>>();
assertType<Equal<ParamsOf<typeof countSource>, { minLikes: number }>>();

// What a derived row keeps (ADR 0063 Decision 3). A copied key: a where that fixes it reads one row.
const copiedKey = db.query({
  post: {
    from: { from: "posts", select: { id: "id", likes: "likes", u: "user_id" } },
    select: { likes: "likes", name: "author/first_name" },
    where: { eq: ["id", { param: "id" }] },
  },
});
assertType<Equal<ResultOf<typeof copiedKey>, { post: { likes: number; name: string } | null }>>();
assertType<Equal<ParamsOf<typeof copiedKey>, { id: number }>>();
// A renamed key pages, and keeps the 'many' relations that reference it.
const renamedKey = db.query({
  posts: {
    from: { from: "posts", select: { postId: "id" } },
    offset: { param: "skip" },
    orderBy: [{ asc: "postId" }],
    select: { comments: { count: "comments" }, postId: "postId" },
  },
});
assertType<Equal<ResultOf<typeof renamedKey>, { posts: { comments: number; postId: number }[] }>>();
assertType<Equal<ParamsOf<typeof renamedKey>, { skip: number }>>();
// An expression or a path through a relation copies nothing: no key, so a where reads rows.
const expressionKey = db.query({
  posts: {
    from: { from: "posts", select: { id: { add: ["id", 0] } } },
    select: { id: "id" },
    where: { eq: ["id", 1] },
  },
});
assertType<Equal<ResultOf<typeof expressionKey>, { posts: { id: number }[] }>>();
const throughRelation = db.query({
  posts: {
    from: { from: "posts", select: { id: "author/id" } },
    select: { id: "id" },
    where: { eq: ["id", 1] },
  },
});
assertType<Equal<ResultOf<typeof throughRelation>, { posts: { id: number }[] }>>();
// A column copied by several fields keeps no key (no row by key), but its 'one' relation stays.
const copiedTwice = db.query({
  posts: {
    from: { from: "posts", select: { a: "user_id", b: "user_id", id: "id", n: "id" } },
    select: { name: "author/first_name" },
    where: { eq: ["id", 1] },
  },
});
assertType<Equal<ResultOf<typeof copiedTwice>, { posts: { name: string }[] }>>();
// A grouped node pages its groups by its groupBy, over a source without a key as over a table.
const groupedSource = db.query({
  byUser: {
    after: [{ param: "lastUser" }],
    from: { from: "posts", select: { likes: { add: ["likes", 0] }, user: "user_id" } },
    groupBy: ["user"],
    orderBy: [{ asc: "user" }],
    select: { likes: { sum: "likes" }, user: "user" },
  },
});
assertType<
  Equal<ResultOf<typeof groupedSource>, { byUser: { likes: number | null; user: number }[] }>
>();
assertType<Equal<ParamsOf<typeof groupedSource>, { lastUser: number }>>();
// @ts-expect-error a source without a key does not page
db.query({ p: { from: { from: "posts", select: { id: { add: ["id", 0] } } }, offset: 1 } });
// @ts-expect-error 'author' needs 'user_id', which the source does not copy
db.query({ p: { from: { from: "posts", select: { id: "id" } }, select: { n: "author/id" } } });

// Order, pages, and values read from the root.
const page = db.query({
  hasPosts: { gt: [{ count: "posts" }, 0] },
  maxLikes: { max: "posts/likes" },
  nbPosts: { count: "posts" },
  postList: {
    from: "posts",
    limit: { param: "pageSize" },
    offset: { param: "skip" },
    orderBy: [{ desc: "$nbComments" }, { asc: "id" }],
    select: { id: "id", nbComments: { count: "comments" } },
  },
});
assertType<
  Equal<
    ResultOf<typeof page>,
    {
      hasPosts: boolean;
      maxLikes: number | null;
      nbPosts: number;
      postList: { id: number; nbComments: number }[];
    }
  >
>();
assertType<Equal<ParamsOf<typeof page>, { pageSize: number; skip: number }>>();
// @ts-expect-error an offset whose order does not cover a key
db.query({ p: { from: "posts", offset: 1, orderBy: [{ desc: "likes" }], select: { id: "id" } } });
// The params of an orderBy, on a node that reads a table.
const shifted = db.query({
  posts: {
    from: "posts",
    orderBy: [{ asc: { add: ["likes", { param: "shift" }] } }],
    select: { id: "id" },
  },
});
assertType<Equal<ParamsOf<typeof shifted>, { shift: number }>>();

// A profile's representations: bigint integers, branded keys shared by their foreign keys.
const profiled = database(bigintSchema);
const post = profiled.query({
  post: {
    from: "posts",
    select: {
      authorId: "author/id",
      id: "id",
      likes: "likes",
      maxLikes: { max: "author/posts/likes" },
      nbComments: { count: "comments" },
      userId: "user_id",
    },
    where: { eq: ["id", { param: "id" }] },
  },
});
assertType<
  Equal<
    ResultOf<typeof post>,
    {
      post: {
        authorId: UserId;
        id: PostId;
        likes: bigint;
        maxLikes: bigint | null;
        nbComments: number;
        userId: UserId;
      } | null;
    }
  >
>();
assertType<Equal<ParamsOf<typeof post>, { id: PostId }>>();
const projectedPost = profiled.query({
  posts: {
    from: {
      from: "posts",
      offset: { param: "skip" },
      orderBy: [{ asc: "id" }],
      select: { author: "user_id", post: "id" },
    },
    select: { author: "author" },
    where: { eq: ["post", { param: "post" }] },
  },
});
// The source keeps the key of posts as `post`: a where that fixes it reads one row.
assertType<Equal<ResultOf<typeof projectedPost>, { posts: { author: UserId } | null }>>();
assertType<Equal<ParamsOf<typeof projectedPost>, { post: PostId; skip: number }>>();

const bump = profiled.mutation({
  set: { likes: { param: "likes" } },
  update: "posts",
  where: { eq: ["user_id", { param: "author" }] },
});
assertType<Equal<ParamsOf<typeof bump>, { author: UserId; likes: bigint }>>();

// A set of values as a field: an array, its items nullable when the values are.
const sets = db.query({
  posts: { from: "posts", select: { ids: "comments/id", parents: "comments/parent_id" } },
});
assertType<
  Equal<ResultOf<typeof sets>, { posts: { ids: number[]; parents: (number | null)[] }[] }>
>();

// A where that fixes a whole key gives one row or null.
const byKey = db.query({
  byEmail: {
    from: "users",
    select: { id: "id" },
    where: { and: [{ eq: [{ param: "email" }, "email"] }, { gt: ["id", 0] }] },
  },
  byId: { from: "users", select: { id: "id" }, where: { eq: ["./id", { param: "id" }] } },
  either: {
    from: "users",
    select: { id: "id" },
    where: { or: [{ eq: ["id", 1] }, { eq: ["id", 2] }] },
  },
  nullSafe: { from: "users", select: { id: "id" }, where: { isNotDistinct: ["id", 1] } },
});
assertType<
  Equal<
    ResultOf<typeof byKey>,
    {
      byEmail: { id: number } | null;
      byId: { id: number } | null;
      either: { id: number }[];
      nullSafe: { id: number }[];
    }
  >
>();

// in, exists and text tests.
const tests = db.query({
  users: {
    from: "users",
    select: {
      hasPosts: { exists: "posts" },
      inList: { in: ["first_name", [{ value: "Ada" }, { param: "other" }]] },
      inParam: { in: ["id", { param: "ids" }] },
      inSet: { in: ["id", "/comments/parent/user_id"] },
      nickStarts: { startsWith: ["nickname", { param: "prefix" }] },
    },
  },
});
assertType<
  Equal<
    ResultOf<typeof tests>,
    {
      users: {
        hasPosts: boolean;
        inList: boolean;
        inParam: boolean;
        inSet: boolean | null;
        nickStarts: boolean | null;
      }[];
    }
  >
>();
assertType<
  Equal<ParamsOf<typeof tests>, { ids: readonly number[]; other: string; prefix: string }>
>();

const nulls = db.query({
  commentList: {
    from: "comments",
    select: {
      isReply: { not: [{ isNull: ["parent_id"] }] },
      notBob: { isDistinct: ["author/nickname", { param: "nickname" }] },
      repliesToAda: { eq: ["parent/author/first_name", { value: "Ada" }] },
    },
  },
});
assertType<
  Equal<
    ResultOf<typeof nulls>,
    { commentList: { isReply: boolean; notBob: boolean; repliesToAda: boolean | null }[] }
  >
>();
// A NULL-safe comparison with a nullable operand takes NULL.
assertType<Equal<ParamsOf<typeof nulls>, { nickname: string | null }>>();

const publish = db.mutation({
  create: "posts",
  select: { comments: { from: "comments", select: { id: "id" } }, id: "id", slug: "slug" },
  values: {
    comments: { create: [{ message: { param: "firstComment" }, user_id: "../user_id" }] },
    content: { param: "content" },
    user_id: { param: "authorId" },
  },
});
assertType<
  Equal<ResultOf<typeof publish>, { comments: { id: number }[]; id: number; slug: string | null }>
>();
assertType<
  Equal<ParamsOf<typeof publish>, { authorId: number; content: string; firstComment: string }>
>();

// Rows of one list need not share their keys: each gives the params of its own.
const replies = db.mutation({
  create: "posts",
  values: {
    comments: {
      create: [
        { message: { param: "first" }, user_id: "../user_id" },
        { message: { value: "reply" }, parent_id: { param: "replyTo" }, user_id: "../user_id" },
      ],
    },
    content: { value: "thread" },
    user_id: { param: "authorId" },
  },
});
assertType<
  Equal<ParamsOf<typeof replies>, { authorId: number; first: string; replyTo: number | null }>
>();

const ensureUser = db.mutation({
  create: "users",
  onConflict: { on: ["email"], set: "nothing" },
  select: { id: "id" },
  values: {
    email: { param: "email" },
    first_name: { param: "firstName" },
    nickname: { param: "nickname" },
  },
});
assertType<Equal<ResultOf<typeof ensureUser>, { id: number } | null>>();
assertType<
  Equal<ParamsOf<typeof ensureUser>, { email: string; firstName: string; nickname: string | null }>
>();

// onConflict.where: the existing row may be left as it was, and is then not returned.
const rename = db.mutation({
  create: "users",
  onConflict: {
    on: ["email"],
    set: { first_name: "~new/first_name" },
    where: { isNull: ["nickname"] },
  },
  select: { name: "first_name" },
  values: { email: { param: "email" }, first_name: { param: "firstName" } },
});
assertType<Equal<ResultOf<typeof rename>, { name: string } | null>>();

const like = db.mutation({
  select: { likes: "likes" },
  set: { likes: { add: ["likes", 1] } },
  update: "posts",
  where: { eq: ["id", { param: "postId" }] },
});
const commenters = db.query({
  p: { from: "posts", select: { n: { countDistinct: "comments/user_id" } } },
});
assertType<Equal<ResultOf<typeof commenters>, { p: { n: number }[] }>>();
const meanLikes = db.query({ mean: { avg: "posts/likes" } });
assertType<Equal<ResultOf<typeof meanLikes>, { mean: number | null }>>();

// after: a param takes the type of its orderBy item, NULL when that one may be NULL.
const nextUsers = db.query({
  users: {
    after: [{ param: "nickname" }, { param: "id" }],
    from: "users",
    limit: 10,
    orderBy: [{ asc: "nickname" }, { asc: "id" }],
    select: { id: "id" },
  },
});
assertType<Equal<ParamsOf<typeof nextUsers>, { id: number; nickname: string | null }>>();

// The where fixes the key: one row or null.
assertType<Equal<ResultOf<typeof like>, { likes: number } | null>>();
const likeAll = db.mutation({
  select: { likes: "likes" },
  set: { likes: { add: ["likes", 1] } },
  update: "posts",
  where: { gt: ["likes", { param: "min" }] },
});
assertType<Equal<ResultOf<typeof likeAll>, { likes: number }[]>>();
const removeOne = db.mutation({
  delete: "comments",
  select: { id: "id" },
  where: { and: [{ eq: ["id", { param: "id" }] }, { eq: ["user_id", { param: "userId" }] }] },
});
assertType<Equal<ResultOf<typeof removeOne>, { id: number } | null>>();

// An update writes through its relations: the related rows it updates and deletes, typed params.
const moderate = db.mutation({
  set: {
    comments: {
      delete: { where: { eq: ["user_id", { param: "banned" }] } },
      update: {
        set: { message: { concat: ["../content", { value: ": " }, { param: "prefix" }] } },
        where: { gt: ["id", { param: "after" }] },
      },
    },
    likes: 0,
  },
  update: "posts",
  where: { eq: ["id", { param: "postId" }] },
});
assertType<
  Equal<
    ParamsOf<typeof moderate>,
    { after: number; banned: number; postId: number; prefix: string }
  >
>();
// Without select: the rows each operation wrote, where the definition writes it.
assertType<
  Equal<
    ResultOf<typeof moderate>,
    { count: number; set: { comments: { delete: number; update: number } } }
  >
>();
// It may write through its relations only: its rows are read, not updated.
const comment = db.mutation({
  set: { comments: { create: [{ message: { param: "message" }, user_id: "../user_id" }] } },
  update: "posts",
  where: { eq: ["id", { param: "postId" }] },
});
assertType<Equal<ParamsOf<typeof comment>, { message: string; postId: number }>>();
assertType<
  Equal<ResultOf<typeof comment>, { count: number; set: { comments: { create: number } } }>
>();
// `../..` reads the row above the one they belong to: the user of the post of the comments.
const signComments = db.mutation({
  set: {
    posts: {
      update: {
        set: {
          comments: {
            update: {
              set: { message: { concat: ["../../first_name", { param: "separator" }, "message"] } },
              where: { neq: ["user_id", "../../id"] },
            },
          },
        },
      },
    },
  },
  update: "users",
  where: { eq: ["id", { param: "userId" }] },
});
assertType<Equal<ParamsOf<typeof signComments>, { separator: string; userId: number }>>();
assertType<
  Equal<
    ResultOf<typeof signComments>,
    {
      count: number;
      set: { posts: { update: { count: number; set: { comments: { update: number } } } } };
    }
  >
>();
// A create: under values, with what its rows write through their own relations.
const thread = db.mutation({
  create: "posts",
  values: {
    comments: {
      create: [
        {
          comments: {
            create: [{ message: { value: "reply" }, post_id: "../post_id", user_id: 2 }],
          },
          message: { value: "question" },
          user_id: 1,
        },
        { message: { value: "note" }, user_id: 1 },
      ],
    },
    content: { value: "thread" },
    user_id: 1,
  },
});
assertType<
  Equal<
    ResultOf<typeof thread>,
    {
      count: number;
      values: { comments: { create: { count: number; values: { comments: { create: number } } } } };
    }
  >
>();
// A limit writes the first rows of an orderBy that covers a key; its param is a count.
const trim = db.mutation({
  delete: "comments",
  limit: { param: "n" },
  orderBy: [{ asc: "id" }],
  where: { eq: ["post_id", { param: "postId" }] },
});
assertType<Equal<ParamsOf<typeof trim>, { n: number; postId: number }>>();
assertType<Equal<ResultOf<typeof trim>, number>>();

// No relation written through: the number of rows, as before.
assertType<Equal<ResultOf<typeof likeAll>, { likes: number }[]>>();
db.mutation({
  set: {
    posts: {
      update: {
        // @ts-expect-error nothing above the updated user
        set: { comments: { update: { set: { message: "../../../first_name" } } } },
      },
    },
  },
  update: "users",
  where: true,
});

// connect gives the key of one row to rows of a 'many' relation's table; disconnect takes it back.
const adopt = db.mutation({
  set: {
    comments: {
      connect: { where: { in: ["id", { param: "replies" }] } },
      disconnect: { where: { eq: ["user_id", { param: "userId" }] } },
    },
    message: { param: "message" },
  },
  update: "comments",
  where: { eq: ["id", { param: "id" }] },
});
assertType<
  Equal<
    ParamsOf<typeof adopt>,
    { id: number; message: string; replies: readonly number[]; userId: number }
  >
>();
db.mutation({
  create: "posts",
  values: {
    comments: { connect: { where: { eq: ["user_id", "../user_id"] } } },
    content: { param: "content" },
    user_id: { param: "userId" },
  },
});

// set reads through the row's relations: a 'one' relation's value, an aggregate of a 'many' one,
// with params in their own positions.
const recount = db.mutation({
  select: { content: "content", likes: "likes" },
  set: {
    content: { concat: ["author/first_name", { value: ": " }, "content"] },
    likes: { count: { from: "comments", where: { neq: ["user_id", { param: "except" }] } } },
  },
  update: "posts",
  where: true,
});
assertType<Equal<ParamsOf<typeof recount>, { except: number }>>();
assertType<Equal<ResultOf<typeof recount>, { content: string; likes: number }[]>>();
db.mutation({
  set: { nickname: { max: "posts/content" } },
  update: "users",
  where: { eq: ["id", { param: "id" }] },
});
// Beside writes through relations: written last, reading itself and other late columns as they were.
const recountAfter = db.mutation({
  set: {
    comments: { delete: { where: { eq: ["user_id", { param: "banned" }] } } },
    content: { concat: ["author/first_name", "content"] },
    likes: { count: "comments" },
    user_id: { param: "userId" },
  },
  update: "posts",
  where: { eq: ["id", { param: "id" }] },
});
assertType<Equal<ParamsOf<typeof recountAfter>, { banned: number; id: number; userId: number }>>();
db.mutation({
  set: { posts: { update: { set: { likes: { count: "comments" } } } } },
  update: "users",
  where: true,
});
// A create's values read through the row's 'one' relations, by the foreign key it is given.
db.mutation({
  create: "posts",
  values: {
    comments: { create: [{ message: "post/content", user_id: 2 }] },
    content: "author/first_name",
    user_id: { param: "userId" },
  },
});
db.mutation({
  create: "posts",
  values: {
    // @ts-expect-error 'author' is reached through 'user_id', which is not given
    content: "author/first_name",
    likes: 0,
  },
});
// An onConflict reads through the 'one' relations of the existing and of the proposed row.
db.mutation({
  create: "posts",
  onConflict: {
    on: ["id"],
    set: { content: { concat: ["author/first_name", "~new/author/first_name"] } },
    where: { eq: ["author/first_name", { param: "name" }] },
  },
  values: { content: { value: "x" }, id: { param: "id" }, user_id: 1 },
});
// Distinct sums and averages, of numbers only.
const distinctTotals = db.query({
  avg: { avgDistinct: "/posts/likes" },
  sum: { sumDistinct: "/posts/likes" },
});
assertType<Equal<ResultOf<typeof distinctTotals>, { avg: number | null; sum: number | null }>>();
// @ts-expect-error a sum takes numbers
db.query({ s: { sumDistinct: "/users/email" } });
// Read on the foreign key it writes: the new author's name.
db.mutation({
  set: { content: "author/first_name", user_id: { param: "userId" } },
  update: "posts",
  where: { eq: ["id", { param: "id" }] },
});

// onMissing: "fail" fails the run when no row matches: the row is never null.
const likeOrFail = db.mutation({
  onMissing: "fail",
  select: { likes: "likes" },
  set: { likes: { add: ["likes", 1] } },
  update: "posts",
  where: { eq: ["id", { param: "postId" }] },
});
assertType<Equal<ResultOf<typeof likeOrFail>, { likes: number }>>();
const removeOrFail = db.mutation({
  delete: "comments",
  onMissing: "fail",
  select: { id: "id" },
  where: { eq: ["id", { param: "id" }] },
});
assertType<Equal<ResultOf<typeof removeOrFail>, { id: number }>>();
// A list is never empty, a count stays a count.
const likeSomeOrFail = db.mutation({
  onMissing: "fail",
  select: { likes: "likes" },
  set: { likes: { add: ["likes", 1] } },
  update: "posts",
  where: { gt: ["likes", { param: "min" }] },
});
assertType<Equal<ResultOf<typeof likeSomeOrFail>, NonEmpty<{ likes: number }>>>();
const removeCountOrFail = db.mutation({
  delete: "comments",
  onMissing: "fail",
  where: { eq: ["id", { param: "id" }] },
});
assertType<Equal<ResultOf<typeof removeCountOrFail>, number>>();
// On a node of the query's root: the row is never null.
const userOrFail = db.query({
  user: {
    from: "users",
    onMissing: "fail",
    select: { id: "id" },
    where: { eq: ["id", { param: "id" }] },
  },
});
assertType<Equal<ResultOf<typeof userOrFail>, { user: { id: number } }>>();
const usersOrFail = db.query({
  users: { from: "users", onMissing: "fail", select: { id: "id" } },
});
assertType<Equal<ResultOf<typeof usersOrFail>, { users: NonEmpty<{ id: number }> }>>();

// A table without a key: the select reads the written row's columns, which RETURNING gives.
const catalog = database(catalogSchema);
// A derived row keeps a composite key only whole; its 'one' relations follow their own columns.
const tagged = catalog.query({
  link: {
    from: { from: "article_tags", select: { a: "article_id", t: "tag_id" } },
    select: { tag: "tag/name" },
    where: { and: [{ eq: ["a", { param: "article" }] }, { eq: ["t", { param: "tag" }] }] },
  },
  links: {
    from: { from: "article_tags", select: { t: "tag_id" } },
    orderBy: [{ asc: "tag/name" }],
    select: { tag: "tag/name" },
    where: { eq: ["t", { param: "tag" }] },
  },
  titles: {
    from: { from: "articles", select: { id: "id", title: "title" } },
    orderBy: [{ asc: "id" }],
    select: { firstTag: { min: "article_tags/tag/name" }, title: "title" },
  },
});
assertType<
  Equal<
    ResultOf<typeof tagged>,
    {
      link: { tag: string } | null;
      links: { tag: string }[];
      titles: { firstTag: string | null; title: string }[];
    }
  >
>();
assertType<Equal<ParamsOf<typeof tagged>, { article: number; tag: number }>>();

const linkTags = catalog.mutation({
  set: {
    article_tags: {
      create: {
        from: {
          from: "/tags",
          where: { and: [{ in: ["id", { param: "tagIds" }] }, { gte: ["../id", 1] }] },
        },
        values: { tag_id: "id" },
      },
      onConflict: { on: ["article_id", "tag_id"], set: "nothing" },
    },
  },
  update: "articles",
  where: { eq: ["id", { param: "article" }] },
});
assertType<Equal<ParamsOf<typeof linkTags>, { article: number; tagIds: readonly number[] }>>();
assertType<
  Equal<ResultOf<typeof linkTags>, { count: number; set: { article_tags: { create: number } } }>
>();

const createWithTags = catalog.mutation({
  create: "articles",
  select: { id: "id" },
  values: {
    account_id: 1,
    article_tags: {
      create: {
        from: {
          from: "/tags",
          where: { and: [{ in: ["id", { param: "tagIds" }] }, { gte: ["../id", 1] }] },
        },
        values: { tag_id: "id" },
      },
      onConflict: { on: ["article_id", "tag_id"], set: "nothing" },
    },
    title: { value: "created" },
  },
});
assertType<Equal<ParamsOf<typeof createWithTags>, { tagIds: readonly number[] }>>();
assertType<Equal<ResultOf<typeof createWithTags>, { id: number }>>();

// connect of a 'one' relation whose foreign key the row holds: by a key, created when missing.
const byEmail = catalog.mutation({
  create: "articles",
  select: { author: "author/name" },
  values: {
    author: {
      connect: {
        onMissing: { create: { email: { param: "email" }, name: { param: "name" } } },
        where: { eq: ["email", { param: "email" }] },
      },
    },
    title: { param: "title" },
  },
});
assertType<Equal<ParamsOf<typeof byEmail>, { email: string; name: string; title: string }>>();
assertType<Equal<ResultOf<typeof byEmail>, { author: string }>>();
catalog.mutation({
  set: {
    readings: {
      update: {
        // @ts-expect-error 'readings' has no key to write 'note' last by
        set: { note: "article/title" },
      },
    },
  },
  update: "articles",
  where: true,
});
const logged = catalog.mutation({
  create: "events",
  select: { name: "name", twice: { mul: ["amount", 2] } },
  values: { amount: 1, name: { value: "a" } },
});
assertType<Equal<ResultOf<typeof logged>, { name: string; twice: number }>>();
catalog.mutation({
  create: "events",
  select: {
    // @ts-expect-error no key to read the written row back by: no other row
    n: { count: "/events" },
  },
  values: { amount: 1, name: { value: "a" } },
});

// A create with `from`: one row written for each row of the source. A count without select, a plain
// array of the rows with one; the params of the source and of the values are typed by their column.
const copied = catalog.mutation({
  create: "readings",
  from: { from: "articles", where: { eq: ["category_id", { param: "category" }] } },
  values: { article_id: "id", note: { param: "note" } },
});
assertType<Equal<ResultOf<typeof copied>, number>>();
assertType<Equal<ParamsOf<typeof copied>, { category: number; note: string }>>();
const archived = catalog.mutation({
  create: "documents",
  from: "/articles",
  onConflict: { on: ["id"], set: "nothing" },
  values: { body: "title", id: { coalesce: ["category_id", { value: 0 }] }, version: "id" },
});
assertType<Equal<ResultOf<typeof archived>, number>>();
assertType<Equal<ParamsOf<typeof archived>, Record<never, never>>>();
const archivedKeyed = catalog.mutation({
  create: "documents",
  from: { from: "articles", select: { id: "id", title: "title" } },
  onConflict: { on: ["id"], set: "nothing" },
  values: { body: "title", id: "id", version: { value: 1 } },
});
assertType<Equal<ResultOf<typeof archivedKeyed>, number>>();
assertType<Equal<ParamsOf<typeof archivedKeyed>, Record<never, never>>>();
const copiedBack = catalog.mutation({
  create: "articles",
  from: {
    from: "accounts",
    select: { key: "id", label: "name" },
    where: { in: ["id", { param: "ids" }] },
  },
  select: { author: "author/name", title: "title" },
  values: { account_id: "key", title: { concat: ["label", { param: "suffix" }] } },
});
assertType<Equal<ResultOf<typeof copiedBack>, { author: string; title: string }[]>>();
assertType<Equal<ParamsOf<typeof copiedBack>, { ids: readonly number[]; suffix: string }>>();
const copiedOwn = catalog.mutation({
  create: "readings",
  from: "/articles",
  select: { id: "article_id", note: "note" },
  values: { article_id: "id", note: "title" },
});
assertType<Equal<ResultOf<typeof copiedOwn>, { id: number; note: string }[]>>();

// Rows created through `one` relations: first the rows the row refers to, then those that refer to it.
const publishArticle = catalog.mutation({
  create: "articles",
  select: { author: "author/name", bio: "author/profiles/bio", id: "id" },
  values: {
    author: {
      create: {
        email: { param: "email" },
        name: { param: "name" },
        profiles: { create: { bio: { param: "bio" } } },
      },
    },
    category: {
      create: { name: { param: "category" } },
      onConflict: { on: ["name"], set: { name: "name" } },
    },
    title: { param: "title" },
  },
});
assertType<
  Equal<ResultOf<typeof publishArticle>, { author: string; bio: string | null; id: number }>
>();
assertType<
  Equal<
    ParamsOf<typeof publishArticle>,
    { bio: string; category: string; email: string; name: string; title: string }
  >
>();
catalog.mutation({
  create: "articles",
  values: {
    // @ts-expect-error filled from the row of 'author'
    account_id: 1,
    author: { create: { email: { param: "email" }, name: { param: "name" } } },
    title: { param: "title" },
  },
});

// An update creates the rows that take its key: a profile upserted, comments added.
const renameWithProfile = catalog.mutation({
  select: { bio: "profiles/bio", name: "name" },
  set: {
    name: { param: "name" },
    profiles: {
      create: { bio: { param: "bio" } },
      onConflict: { on: ["account_id"], set: { bio: "~new/bio" } },
    },
  },
  update: "accounts",
  where: { eq: ["id", { param: "id" }] },
});
assertType<
  Equal<ResultOf<typeof renameWithProfile>, { bio: string | null; name: string } | null>
>();
assertType<Equal<ParamsOf<typeof renameWithProfile>, { bio: string; id: number; name: string }>>();
db.mutation({
  set: {
    comments: { create: [{ message: { param: "message" }, user_id: "../user_id" }] },
    likes: { add: ["likes", 1] },
  },
  update: "posts",
  where: { eq: ["id", { param: "postId" }] },
});
// An update creates or connects the row of a 'one' relation whose key it holds: it fills that key.
const moveArticle = catalog.mutation({
  select: { author: "author/name" },
  set: {
    author: {
      connect: {
        onMissing: { create: { email: { param: "email" }, name: { param: "name" } } },
        where: { eq: ["email", { param: "email" }] },
      },
    },
    title: { concat: ["author/name", { value: ": " }, "title"] },
  },
  update: "articles",
  where: { eq: ["id", { param: "id" }] },
});
assertType<Equal<ParamsOf<typeof moveArticle>, { email: string; id: number; name: string }>>();
assertType<Equal<ResultOf<typeof moveArticle>, { author: string } | null>>();
catalog.mutation({
  set: {
    author: { create: { email: { param: "email" }, name: { param: "name" } } },
    title: { param: "title" },
  },
  update: "articles",
  where: { eq: ["id", { param: "id" }] },
});
catalog.mutation({
  set: {
    // @ts-expect-error a relation's update cannot fill the key of the rows it updates
    articles: { update: { set: { author: { connect: { where: { eq: ["id", 1] } } } } } },
  },
  update: "accounts",
  where: true,
});

// groupBy: a key is a value, `.` the group's rows, any other column a set to aggregate.
const byAuthor = db.query({
  byAuthor: {
    from: "comments",
    groupBy: ["user_id", "author/first_name"],
    having: { gt: [{ count: "." }, { param: "min" }] },
    orderBy: [{ desc: { count: "." } }],
    select: {
      author: "author/first_name",
      ids: { from: "/comments", select: { id: "id" }, where: { eq: ["user_id", "../user_id"] } },
      last: { max: "id" },
      mean: { avg: "post_id" },
      n: { count: "." },
    },
    where: { neq: ["message", { param: "skip" }] },
  },
});
assertType<
  Equal<
    ResultOf<typeof byAuthor>,
    {
      byAuthor: {
        author: string;
        ids: { id: number }[];
        last: number | null;
        mean: number | null;
        n: number;
      }[];
    }
  >
>();
assertType<Equal<ParamsOf<typeof byAuthor>, { min: number; skip: string }>>();
db.query({
  // @ts-expect-error a group holds several values of a column it does not group by
  p: { from: "posts", groupBy: ["user_id"], select: { c: "content" } },
});

// A key written undefined is absent, as at runtime: definitions compose with conditions.
declare const pageSize: number | undefined;
declare const byId: boolean;
const composed = db.query({
  p: {
    from: "posts",
    limit: pageSize,
    orderBy: undefined,
    select: { id: "id" },
    where: byId ? ({ eq: ["id", { param: "id" }] } as const) : undefined,
  },
});
// The where may be absent: it fixes no key, and its param may be absent too.
assertType<Equal<ResultOf<typeof composed>, { p: { id: number }[] }>>();
assertType<Equal<ParamsOf<typeof composed>, { id?: number }>>();
const maybeSelected = db.mutation({
  select: byId ? ({ likes: "likes" } as const) : undefined,
  set: { likes: { add: ["likes", 1] } },
  update: "posts",
  where: { eq: ["id", { param: "postId" }] },
});
assertType<Equal<ResultOf<typeof maybeSelected>, number | { likes: number } | null>>();
db.mutation({
  set: { likes: 0 },
  update: "posts",
  // @ts-expect-error a where that may be absent would write every row
  where: byId ? ({ eq: ["id", { param: "postId" }] } as const) : undefined,
});

const purge = db.mutation({ delete: "comments", where: { eq: ["post_id", { param: "postId" }] } });
assertType<Equal<ResultOf<typeof purge>, number>>();

// A division gives NULL by zero: only a divisor written as a number other than zero rules it out.
const ratios = db.query({
  p: {
    from: "posts",
    select: {
      byZero: { div: ["likes", 0] },
      half: { div: ["likes", 2] },
      perPost: { div: ["likes", "id"] },
    },
  },
});
assertType<
  Equal<
    ResultOf<typeof ratios>,
    { p: { byZero: number | null; half: number; perPost: number | null }[] }
  >
>();

// A text takes whole numbers; a real or a decimal reads differently on each dialect.
db.query({
  p: {
    from: "posts",
    select: {
      label: { concat: [{ div: ["likes", 2] }, { count: "comments" }, { sum: "comments/id" }] },
    },
  },
});
// One target writes it its own way, the same each time; several targets refuse it.
db.query({ p: { from: "posts", select: { label: { concat: [{ value: "x" }, 0.5] } } } });
database(schema, { targets: ["sqlite", "postgresql"] }).query({
  // @ts-expect-error a real number in a text, across several targets
  p: { from: "posts", select: { label: { concat: [{ value: "x" }, 0.5] } } },
});

// `run` takes the params of the definition and gives its result.
declare const executor: GraphExecutor<"sqlite">;
const liked = run(executor, like, { postId: 1 });
assertType<Equal<Effect.Success<typeof liked>, { likes: number } | null>>();
// @ts-expect-error a param of the wrong type
run(executor, like, { postId: "1" });
// @ts-expect-error a missing param
run(executor, like, {});
// A definition without params takes none.
run(executor, db.query({ u: { from: "users", select: { id: "id" } } }));

// A definition runs only on an executor of a dialect it targets: the schema's, or those named.
declare const postgresql: GraphExecutor<"postgresql">;
declare const anyDialect: GraphExecutor;
// @ts-expect-error the schema is replayed from SQLite: its definitions target SQLite alone
run(postgresql, like, { postId: 1 });
// @ts-expect-error an executor that may be of any dialect
run(anyDialect, like, { postId: 1 });
const portable = database(schema, { targets: ["sqlite", "postgresql"] });
const portableLike = portable.query({ p: { from: "posts", select: { likes: "likes" } } });
run(postgresql, portableLike);
run(executor, portableLike);
run(anyDialect, portableLike);
// @ts-expect-error targets without the dialect of the schema
database(schema, { targets: ["postgresql"] });

// A database bound to an executor runs its definitions, and those of databases that target its dialect.
const app = connectEffect(db, executor);
const connected = app.run(app.query({ u: { from: "users", select: { id: "id" } } }));
assertType<Equal<Effect.Success<typeof connected>, { u: { id: number }[] }>>();
app.run(like, { postId: 1 });
app.run(portableLike);
// @ts-expect-error a missing param
app.run(like, {});
// A transaction gives the body's result, its failures, and those of the database.
const inTransaction = app.transaction(app.run(like, { postId: 1 }));
assertType<Equal<Effect.Success<typeof inTransaction>, { likes: number } | null>>();
// @ts-expect-error an executor of a dialect the database does not target
connectEffect(db, postgresql);
const both = connectEffect(portable, anyDialect);
both.run(portableLike);
// @ts-expect-error a definition that targets SQLite alone, on an executor that may be PostgreSQL
both.run(like, { postId: 1 });

// Transaction options: those of the executor's dialect, or those every target has.
const unit = Effect.void;
executor.transaction(unit, { mode: "immediate" });
postgresql.transaction(unit, { isolation: "repeatable read", readOnly: true });
app.transaction(unit, { mode: "exclusive" });
both.transaction(unit, { isolation: "serializable" });
// @ts-expect-error an isolation SQLite does not have
executor.transaction(unit, { isolation: "read committed" });
// @ts-expect-error an option of SQLite, on PostgreSQL
postgresql.transaction(unit, { mode: "immediate" });
// @ts-expect-error an option of one target only
both.transaction(unit, { mode: "immediate" });
// @ts-expect-error an isolation of one target only
both.transaction(unit, { isolation: "repeatable read" });

// `connect` gives Promises, with the same checks; a transaction is a callback given a handle.
const promised = connect(db, executor);
const ran = promised.run(promised.query({ u: { from: "users", select: { id: "id" } } }));
assertType<Equal<typeof ran, Promise<{ u: { id: number }[] }>>>();
// safeRun gives the result or the library's errors, typed.
const safe = await promised.safeRun(like, { postId: 1 });
if (safe.success) {
  assertType<Equal<typeof safe.data, { likes: number } | null>>();
} else {
  assertType<
    Equal<
      typeof safe.error._tag,
      | "GraphCheckError"
      | "GraphDecodeError"
      | "GraphExecutionError"
      | "GraphMissingError"
      | "GraphParamError"
    >
  >();
}
// @ts-expect-error a missing param
promised.safeRun(like, {});
// @ts-expect-error a missing param
promised.run(like, {});
const committed = promised.transaction(
  async (tx) => {
    const rows = await tx.run(like, { postId: 1 });
    await tx.transaction(async (savepoint) => savepoint.run(like, { postId: 2 }));
    // @ts-expect-error advisory locks are PostgreSQL's
    tx.advisoryLock(1n);
    return rows;
  },
  { mode: "immediate" },
);
assertType<Equal<typeof committed, Promise<{ likes: number } | null>>>();
// @ts-expect-error an option of PostgreSQL, on SQLite
promised.transaction(async () => 1, { readOnly: true });
// @ts-expect-error an executor of a dialect the database does not target
connect(db, postgresql);
const pgDb = database({ ...schema, dialect: "postgresql" });
connect(pgDb, postgresql).transaction(async (tx) => tx.advisoryLock([1, 2], { onLocked: "skip" }));

// Locks leave the result as it is; advisory locks are PostgreSQL's.
const locked = db.query({
  p: { from: "posts", lock: "update", onLocked: "skip", select: { id: "id" } },
});
assertType<Equal<ResultOf<typeof locked>, { p: { id: number }[] }>>();
advisoryLock(postgresql, 1n, { onLocked: "skip", shared: true });
// @ts-expect-error SQLite has no advisory locks
advisoryLock(executor, 1n);

// Missing keys are reported where they are missing.
// @ts-expect-error update without where
db.mutation({ set: { likes: 0 }, update: "posts" });
// @ts-expect-error a param with two types
db.query({
  p: {
    from: "posts",
    select: { a: { eq: ["likes", { param: "x" }] }, b: { eq: ["content", { param: "x" }] } },
  },
});
