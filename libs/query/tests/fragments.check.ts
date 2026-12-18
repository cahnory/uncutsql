// Compile-only: fragments written apart with `satisfies`, checked where they are written, then used
// in definitions that check them again.
import { database } from "../src/index.ts";
import type {
  ParamsOf,
  ParamsOfSelect,
  ParamsOfSet,
  ParamsOfValues,
  ParamsOfWhere,
  ResultOf,
  RowOfSelect,
  RowOfTable,
  SelectOf,
  SetOf,
  SourceValuesOf,
  TableName,
  ValuesOf,
  WhereOf,
} from "../src/index.ts";
import { schema as bigintSchema } from "./generated/schema-bigint.ts";
import type { PostsId, UsersId } from "./generated/schema-bigint.ts";
import { schema } from "./generated/schema.ts";
import type * as Bound from "./generated/schema.ts";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <T extends true>(): T => true as T;

const db = database(schema);
type Select<T extends TableName<typeof db>> = SelectOf<typeof db, T>;

// ---------------------------------------------------------------------------
// select

const userFields = {
  byLikes: {
    from: "posts",
    groupBy: ["content"],
    having: { gt: [{ count: "." }, 1] },
    select: { content: "content", n: { count: "." }, total: { sum: "likes" } },
  },
  commentIds: "posts/comments/id",
  everyone: { count: "/users" },
  id: "id",
  label: { concat: ["first_name", { value: " " }, "nickname"] },
  likes: { sum: "posts/likes" },
  name: "first_name",
  postCount: { count: "posts" },
  posts: {
    from: "posts",
    limit: { param: "n" },
    orderBy: [{ desc: "likes" }, { asc: "id" }],
    select: { id: "id", popular: { gt: ["likes", 10] } },
    where: { eq: ["user_id", "../id"] },
  },
} as const satisfies Select<"users">;

const users = db.query({ users: { from: "users", select: userFields } });
assertType<Equal<ResultOf<typeof users>["users"][number]["postCount"], number>>();

// An unknown column.
// @ts-expect-error
({ id: "idd" }) as const satisfies Select<"users">;
// A relation the table does not have.
// @ts-expect-error
({ x: "author/id" }) as const satisfies Select<"users">;
// A comparison of a number with a text.
// @ts-expect-error
({ x: { eq: ["id", "first_name"] } }) as const satisfies Select<"users">;
// A sum of texts.
// @ts-expect-error
({ x: { sum: "posts/content" } }) as const satisfies Select<"users">;
// An aggregate of a single value, outside a grouped node.
// @ts-expect-error
({ x: { sum: "id" } }) as const satisfies Select<"users">;
// A nested node from a relation of another table.
// @ts-expect-error
({ x: { from: "author", select: { id: "id" } } }) as const satisfies Select<"users">;
// A column of the nested node's table that it does not have.
// @ts-expect-error
({ x: { from: "posts", select: { e: "email" } } }) as const satisfies Select<"users">;
// `..` without the table of the row above.
// @ts-expect-error
({ x: "../id" }) as const satisfies Select<"posts">;

// `..` with it.
({ x: "../email" }) as const satisfies SelectOf<typeof db, "posts", "users">;

// ---------------------------------------------------------------------------
// the row a select gives

// The same row as the definition that reads the fragment.
assertType<
  Equal<RowOfSelect<typeof db, "users", typeof userFields>, ResultOf<typeof users>["users"][number]>
>();
assertType<
  Equal<
    RowOfSelect<typeof db, "users", typeof userFields>["posts"],
    { id: number; popular: boolean }[]
  >
>();
assertType<
  Equal<
    RowOfSelect<typeof db, "users", { readonly id: "id"; readonly nick: "nickname" }>,
    { id: number; nick: string | null }
  >
>();

// `..` reads the row above.
const withAuthor = { email: "../email", id: "id" } as const satisfies SelectOf<
  typeof db,
  "posts",
  "users"
>;
assertType<
  Equal<RowOfSelect<typeof db, "posts", typeof withAuthor, "users">, { email: string; id: number }>
>();

// A row of the table, with all its columns.
assertType<
  Equal<
    RowOfTable<typeof db, "posts">,
    RowOfSelect<
      typeof db,
      "posts",
      {
        readonly content: "content";
        readonly id: "id";
        readonly likes: "likes";
        readonly slug: "slug";
        readonly user_id: "user_id";
      }
    >
  >
>();
assertType<
  Equal<
    RowOfTable<typeof db, "users">,
    { email: string; first_name: string; id: number; nickname: string | null }
  >
>();

// The TypeScript types the mapper gives the columns, and NULL.
const bigintDb = database(bigintSchema);
assertType<
  Equal<
    RowOfTable<typeof bigintDb, "posts">,
    { content: string; id: PostsId; likes: bigint; slug: string | null; user_id: UsersId }
  >
>();
assertType<
  Equal<
    RowOfSelect<typeof bigintDb, "posts", { readonly author: "user_id"; readonly n: "likes" }>,
    { author: UsersId; n: bigint }
  >
>();

// ---------------------------------------------------------------------------
// where

const popular = { gt: ["likes", { param: "min" }] } as const satisfies WhereOf<typeof db, "posts">;
db.query({ p: { from: "posts", select: { id: "id" }, where: popular } });

// Not a boolean.
// @ts-expect-error
({ add: ["likes", 1] }) as const satisfies WhereOf<typeof db, "posts">;
// A text test on a number.
// @ts-expect-error
({ startsWith: ["likes", { value: "1" }] }) as const satisfies WhereOf<typeof db, "posts">;

// ---------------------------------------------------------------------------
// values

const newPost = {
  comments: { create: [{ message: { param: "first" }, user_id: "../user_id" }] },
  content: { param: "content" },
  user_id: { param: "authorId" },
} as const satisfies ValuesOf<typeof db, "posts">;
db.mutation({ create: "posts", values: newPost });

// The author's key, given by connecting the author.
({
  author: { connect: { where: { eq: ["id", { param: "authorId" }] } } },
  content: { param: "content" },
}) as const satisfies ValuesOf<typeof db, "posts">;

// A required column left out.
// @ts-expect-error
({ user_id: 1 }) as const satisfies ValuesOf<typeof db, "posts">;
// A generated column.
// @ts-expect-error
({ content: { value: "a" }, slug: { value: "a" }, user_id: 1 }) as const satisfies ValuesOf<
  typeof db,
  "posts"
>;
// A text into a number.
// @ts-expect-error
({ content: { value: "a" }, user_id: { value: "1" } }) as const satisfies ValuesOf<
  typeof db,
  "posts"
>;
// NULL into a NOT NULL column.
// @ts-expect-error
({ content: null, user_id: 1 }) as const satisfies ValuesOf<typeof db, "posts">;

// ---------------------------------------------------------------------------
// sources

// A source is checked against its table; the node reading it, against the source's fields, by the
// definition alone.
const latest = {
  latest: {
    from: {
      from: "comments",
      limit: 3,
      orderBy: [{ desc: "id" }],
      select: { author: "author/nickname", id: "id" },
    },
    orderBy: [{ asc: "id" }],
    select: { author: "author" },
  },
  meanPerPost: {
    from: { from: "posts", select: { n: { count: "comments" } } },
    groupBy: ["n"],
    select: { n: "n", posts: { count: "." } },
  },
} as const satisfies Select<"users">;
const withLatest = db.query({ users: { from: "users", select: latest } });
assertType<
  Equal<ResultOf<typeof withLatest>["users"][number]["latest"], { author: string | null }[]>
>();

// A source with a column its table does not have.
({
  // @ts-expect-error
  x: { from: { from: "comments", select: { e: "email" } }, select: { e: "e" } },
}) as const satisfies Select<"users">;

const copies = {
  message: "content",
  post_id: "id",
  user_id: "user_id",
} as const satisfies SourceValuesOf<typeof db, "comments">;
db.mutation({ create: "comments", from: "/posts", values: copies });

// A required column left out.
// @ts-expect-error
({ post_id: "id", user_id: "user_id" }) as const satisfies SourceValuesOf<typeof db, "comments">;
// No nested rows.
({
  message: "content",
  post_id: "id",
  // @ts-expect-error
  replies: { create: [] },
  user_id: "user_id",
}) as const satisfies SourceValuesOf<typeof db, "comments">;

// ---------------------------------------------------------------------------
// set

const like = { likes: { add: ["likes", 1] } } as const satisfies SetOf<typeof db, "posts">;
db.mutation({ set: like, update: "posts", where: { eq: ["id", { param: "id" }] } });

({
  comments: {
    delete: { where: { isNull: ["parent_id"] } },
    update: { set: { message: { value: "-" } } },
  },
}) as const satisfies SetOf<typeof db, "posts">;

// A column an update cannot write.
// @ts-expect-error
({ slug: { value: "a" } }) as const satisfies SetOf<typeof db, "posts">;

// ---------------------------------------------------------------------------
// the params a fragment takes

// The same params as the definition that reads the fragment.
assertType<Equal<ParamsOfSelect<typeof db, "users", typeof userFields>, ParamsOf<typeof users>>>();
assertType<Equal<ParamsOfSelect<typeof db, "users", typeof userFields>, { n: number }>>();
assertType<Equal<ParamsOfWhere<typeof db, "posts", typeof popular>, { min: number }>>();
assertType<
  Equal<
    ParamsOfValues<typeof db, "posts", typeof newPost>,
    { authorId: number; content: string; first: string }
  >
>();
const likeBy = { likes: { add: ["likes", { param: "by" }] } } as const satisfies SetOf<
  typeof db,
  "posts"
>;
assertType<Equal<ParamsOfSet<typeof db, "posts", typeof likeBy>, { by: number }>>();

// `..` reads the row above, and the params it is compared with take its type.
const byAuthor = { eq: ["user_id", { param: "author" }] } as const satisfies WhereOf<
  typeof db,
  "posts",
  "users"
>;
assertType<
  Equal<ParamsOfWhere<typeof db, "posts", typeof byAuthor, "users">, { author: number }>
>();
assertType<Equal<ParamsOfSelect<typeof db, "posts", typeof withAuthor, "users">, {}>>();

// ---------------------------------------------------------------------------
// the fragment types the generated module binds to its schema

assertType<Equal<Bound.TableName, TableName<typeof db>>>();
assertType<Equal<Bound.SelectOf<"posts", "users">, SelectOf<typeof db, "posts", "users">>>();
assertType<Equal<Bound.WhereOf<"posts">, WhereOf<typeof db, "posts">>>();
assertType<Equal<Bound.ValuesOf<"posts">, ValuesOf<typeof db, "posts">>>();
assertType<Equal<Bound.SourceValuesOf<"posts">, SourceValuesOf<typeof db, "posts">>>();
assertType<Equal<Bound.SetOf<"posts">, SetOf<typeof db, "posts">>>();
assertType<Equal<Bound.RowOfTable<"users">, RowOfTable<typeof db, "users">>>();
const boundFields = { id: "id", name: "first_name" } as const satisfies Bound.SelectOf<"users">;
assertType<
  Equal<
    Bound.RowOfSelect<"users", typeof boundFields>,
    RowOfSelect<typeof db, "users", typeof boundFields>
  >
>();
assertType<
  Equal<
    Bound.ParamsOfWhere<"posts", typeof byAuthor, "users">,
    ParamsOfWhere<typeof db, "posts", typeof byAuthor, "users">
  >
>();
assertType<
  Equal<
    Bound.ParamsOfSelect<"users", typeof userFields>,
    ParamsOfSelect<typeof db, "users", typeof userFields>
  >
>();
assertType<
  Equal<
    Bound.ParamsOfValues<"posts", typeof newPost>,
    { authorId: number; content: string; first: string }
  >
>();
assertType<Equal<Bound.ParamsOfSet<"posts", typeof likeBy>, { by: number }>>();
// @ts-expect-error
({ id: "nope" }) satisfies Bound.SelectOf<"users">;
