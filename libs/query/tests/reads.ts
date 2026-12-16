// An update's set that reads through the row's relations, on SQLite and PostgreSQL: a 'one'
// relation's value, an aggregate of a 'many' one, the foreign key the same set writes, and beside
// writes through relations, as the mutation leaves them. Runs on the scenario's database (see
// scenarios.ts), on its own.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { checkMutation, checkQuery } from "../src/define.ts";
import { runMutation, runQuery } from "../src/execute.ts";
import type { GraphExecutor, GraphSchema } from "../src/index.ts";

export const reads = async (executor: GraphExecutor, schema: GraphSchema): Promise<void> => {
  const write = (definition: unknown, params: Readonly<Record<string, unknown>> = {}) => {
    const checked = checkMutation(schema, definition);
    assert.deepEqual(checked.issues, [], JSON.stringify(definition));
    return Effect.runPromise(runMutation(executor, checked, params));
  };
  // The seed: post 1 by Ada has comments 1 (Ada) and 2 (Bob); post 2 by Bob has 3 (Ada).

  // An aggregate of a 'many' relation, row by row, in one statement; a node with a param counts.
  assert.deepEqual(
    await write(
      {
        select: { id: "id", likes: "likes", mine: { count: "comments" } },
        set: {
          likes: { count: { from: "comments", where: { eq: ["user_id", { param: "userId" }] } } },
        },
        update: "posts",
        where: true,
      },
      { userId: 1 },
    ),
    [
      { id: 1, likes: 1, mine: 2 },
      { id: 2, likes: 1, mine: 1 },
    ],
  );

  // A 'one' relation's value; a relation without rows gives the aggregate's NULL.
  assert.deepEqual(
    await write({
      select: { content: "content" },
      set: { content: { concat: ["author/first_name", { value: ": " }, "content"] } },
      update: "posts",
      where: { eq: ["id", 2] },
    }),
    { content: "Bob: World" },
  );
  await write({
    set: { user_id: 1 },
    update: "posts",
    where: { eq: ["id", 2] },
  });
  assert.deepEqual(
    await write({
      select: { id: "id", nickname: "nickname" },
      set: { nickname: { max: "posts/content" } },
      update: "users",
      where: true,
    }),
    [
      { id: 1, nickname: "Hello" },
      { id: 2, nickname: null },
    ],
  );

  // The foreign key it writes: the relation is read as the row is after the update, while the
  // row's own columns read as they were.
  assert.deepEqual(
    await write({
      select: { author: "author/first_name", content: "content", likes: "likes" },
      set: {
        content: { concat: ["author/first_name", { value: " after " }, "content"] },
        likes: { add: ["likes", "user_id"] },
        user_id: 2,
      },
      update: "posts",
      where: { eq: ["id", 2] },
    }),
    { author: "Bob", content: "Bob after Bob: World", likes: 2 },
  );

  // Beside writes through relations: written last, after them, by the rows' keys. Post 1 now has
  // comments 1 (Ada) and 2 (Bob), post 2 has 3 (Ada).
  assert.deepEqual(
    await write(
      {
        select: { id: "id", likes: "likes" },
        set: {
          comments: {
            create: [{ message: { value: "new" }, user_id: 1 }],
            delete: { where: { eq: ["user_id", { param: "banned" }] } },
          },
          content: { value: "Recounted" },
          likes: { count: "comments" },
        },
        update: "posts",
        where: true,
      },
      { banned: 2 },
    ),
    [
      { id: 1, likes: 2 },
      { id: 2, likes: 2 },
    ],
  );

  // Through a relation's update, a level down: its rows' own columns, after the writes below them
  // (Ada's post 1 has comments 1 and "new").
  assert.deepEqual(
    await write({
      select: { posts: { from: "posts", select: { id: "id", likes: "likes" } } },
      set: {
        posts: {
          update: {
            set: {
              comments: { delete: { where: { eq: ["message", { value: "new" }] } } },
              likes: { count: "comments" },
            },
          },
        },
      },
      update: "users",
      where: { eq: ["id", 1] },
    }),
    { posts: [{ id: 1, likes: 1 }] },
  );

  // A create's values read through the row's 'one' relations, reached by the foreign key it is
  // given: in its values, from its parent row, or from the row of a relation created first.
  assert.deepEqual(
    await write(
      {
        create: "posts",
        select: { content: "content", replies: { from: "comments", select: { m: "message" } } },
        values: {
          comments: {
            create: [
              {
                message: { concat: ["author/first_name", { value: " on " }, "post/content"] },
                user_id: 2,
              },
            ],
          },
          content: { concat: ["author/first_name", { value: "'s post" }] },
          user_id: { param: "userId" },
        },
      },
      { userId: 1 },
    ),
    { content: "Ada's post", replies: [{ m: "Bob on Ada's post" }] },
  );
  assert.deepEqual(
    await write({
      create: "posts",
      select: { content: "content" },
      values: {
        author: { create: { email: { value: "zed@example.com" }, first_name: { value: "Zed" } } },
        content: "author/first_name",
      },
    }),
    { content: "Zed" },
  );
  // Several rows at a time: each reads its own.
  assert.equal(
    await write({
      create: "posts",
      values: [
        { content: "author/email", user_id: 1 },
        { content: "author/email", user_id: 2 },
      ],
    }),
    2,
  );

  // An onConflict reads through the 'one' relations of the existing row, and of the proposed one
  // (`~new`, by the foreign key it proposes). Post 2 is Bob's.
  assert.deepEqual(
    await write({
      create: "posts",
      onConflict: {
        on: ["id"],
        set: {
          content: { concat: ["author/first_name", { value: " -> " }, "~new/author/first_name"] },
        },
        where: { eq: ["author/first_name", { value: "Bob" }] },
      },
      select: { content: "content", user: "user_id" },
      values: { content: { value: "x" }, id: 2, user_id: 1 },
    }),
    { content: "Bob -> Ada", user: 2 },
  );

  // Distinct sums and averages: each value once.
  const checked = checkQuery(schema, {
    avg: { avgDistinct: "/comments/user_id" },
    ids: "/comments/user_id",
    sum: { sumDistinct: "/comments/user_id" },
  });
  assert.deepEqual(checked.issues, []);
  const { avg, ids, sum } = (await Effect.runPromise(runQuery(executor, checked, {}))) as {
    readonly avg: number;
    readonly ids: readonly number[];
    readonly sum: number;
  };
  const distinct = [...new Set(ids)];
  const total = distinct.reduce((a, b) => a + b, 0);
  assert.ok(ids.length > distinct.length);
  assert.equal(sum, total);
  assert.equal(avg, total / distinct.length);
};
