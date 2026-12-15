// Writes through the relations of an update on SQLite and PostgreSQL: related rows updated and
// deleted, `..` reading their row, the order of the operations, several levels. Runs on the
// scenario's database (see scenarios.ts), on its own.
import assert from "node:assert/strict";

import { Cause, Effect, Exit } from "effect";

import { checkMutation, checkQuery, runMutation, runQuery } from "../src/index.ts";
import type { GraphExecutor, GraphSchema } from "../src/index.ts";

export const relations = async (executor: GraphExecutor, schema: GraphSchema): Promise<void> => {
  const write = (definition: unknown, params: Readonly<Record<string, unknown>> = {}) => {
    const checked = checkMutation(schema, definition);
    assert.deepEqual(checked.issues, [], JSON.stringify(definition));
    return Effect.runPromise(runMutation(executor, checked, params));
  };
  const comments = async () => {
    const checked = checkQuery(schema, {
      c: {
        from: "comments",
        orderBy: [{ asc: "id" }],
        select: {
          id: "id",
          message: "message",
          parent: "parent_id",
          post: "post_id",
          user: "user_id",
        },
      },
    });
    assert.deepEqual(checked.issues, []);
    const result = (await Effect.runPromise(runQuery(executor, checked, {}))) as {
      readonly c: readonly {
        readonly id: number;
        readonly message: string;
        readonly parent: number | null;
        readonly post: number;
        readonly user: number;
      }[];
    };
    return result.c;
  };
  // The seed: post 1 by Ada has comments 1 (Ada) and 2 (Bob, a reply to 1); post 2 by Bob has 3 (Ada).

  // An update of the related rows a where keeps, with a param; the other rows stay as they were.
  assert.equal(
    await write(
      {
        set: {
          comments: {
            update: {
              set: { message: { param: "message" } },
              where: { eq: ["user_id", { param: "userId" }] },
            },
          },
          likes: 81,
        },
        update: "posts",
        where: { eq: ["id", 1] },
      },
      { message: "edited", userId: 2 },
    ),
    1,
  );
  assert.deepEqual(
    (await comments()).map(({ message }) => message),
    ["first", "edited", "nice"],
  );

  // `..` reads the row they belong to, as updated, in set and in where; without where, all of them.
  await write({
    set: {
      comments: {
        update: { set: { message: { concat: ["../content", { value: ": " }, "message"] } } },
      },
      content: { value: "Hi" },
    },
    update: "posts",
    where: { eq: ["id", 1] },
  });
  assert.deepEqual(
    (await comments()).map(({ message }) => message),
    ["Hi: first", "Hi: edited", "nice"],
  );
  // A where that fixes no key: the related rows of each updated row, in one statement.
  await write({
    set: {
      comments: { delete: { where: { neq: ["user_id", "../user_id"] } } },
      likes: { add: ["likes", 1] },
    },
    update: "posts",
    where: { gt: ["likes", 0] },
  });
  // Bob's comment on Ada's post, Ada's comment on Bob's post.
  assert.deepEqual(
    (await comments()).map(({ id }) => id),
    [1],
  );

  // delete, then update, then create: the row created is not updated, the deleted one is gone.
  await write({
    set: {
      comments: {
        create: [{ message: { value: "new" }, user_id: 2 }],
        delete: { where: { eq: ["id", 1] } },
        update: { set: { message: { value: "updated" } } },
      },
      likes: 0,
    },
    update: "posts",
    where: { eq: ["id", 2] },
  });
  await write({
    set: {
      comments: {
        create: [{ message: { value: "second" }, user_id: 1 }],
        delete: { where: true },
        update: { set: { message: { value: "updated" } } },
      },
      likes: 0,
    },
    update: "posts",
    where: { eq: ["id", 1] },
  });
  assert.deepEqual(
    (await comments()).map(({ message, post }) => [post, message]),
    [
      [2, "new"],
      [1, "second"],
    ],
  );

  // Two levels: a user's posts, and the comments of those posts; a row created under an updated
  // one reads it with `..`.
  await write({
    set: {
      nickname: { value: "ada" },
      posts: {
        update: {
          set: {
            comments: {
              create: [{ message: { concat: [{ value: "on " }, "../content"] }, user_id: 2 }],
              update: { set: { message: { concat: ["message", { value: "!" }] } } },
            },
            likes: 5,
          },
        },
      },
    },
    update: "users",
    where: { eq: ["id", 1] },
  });
  assert.deepEqual(
    (await comments()).map(({ message, post }) => [post, message]),
    [
      [2, "new"],
      [1, "second!"],
      [1, "on Hi"],
    ],
  );

  // An update that writes through its relations only: its rows are read, not updated; the select
  // reads them after the writes, onMissing fails when there is none.
  assert.deepEqual(
    await write(
      {
        select: { id: "id", likes: "likes", n: { count: "comments" } },
        set: { comments: { create: [{ message: { value: "added" }, user_id: 1 }] } },
        update: "posts",
        where: { eq: ["id", { param: "id" }] },
      },
      { id: 2 },
    ),
    { id: 2, likes: 0, n: 2 },
  );
  const missing = checkMutation(schema, {
    onMissing: "fail",
    set: { comments: { delete: {} } },
    update: "posts",
    where: { eq: ["id", 999] },
  });
  assert.deepEqual(missing.issues, []);
  const exit = await Effect.runPromise(Effect.exit(runMutation(executor, missing, {})));
  assert.ok(Exit.isFailure(exit));
  assert.equal((Cause.squash(exit.cause) as { _tag: string })._tag, "GraphMissingError");
  // Through a related row that writes through its own relations only: Bob's posts, then their
  // comments by Bob.
  assert.equal(
    await write({
      set: {
        posts: {
          update: { set: { comments: { delete: { where: { eq: ["user_id", "../user_id"] } } } } },
        },
      },
      update: "users",
      where: { eq: ["id", 2] },
    }),
    1,
  );
  assert.deepEqual(
    (await comments()).map(({ message, post }) => [post, message]),
    [
      [1, "second!"],
      [1, "on Hi"],
      [2, "added"],
    ],
  );

  // connect gives the key of the one row written to rows of the relation's table; disconnect sets
  // the foreign key of related rows back to NULL. Comments 5, 6 and 7 become replies to 5, then 6
  // (by Bob) is taken back.
  const [first, ...others] = (await comments()).map(({ id }) => id);
  await write(
    {
      set: {
        comments: { connect: { where: { in: ["id", { param: "replies" }] } } },
        message: { value: "root" },
      },
      update: "comments",
      where: { eq: ["id", { param: "id" }] },
    },
    { id: first, replies: others },
  );
  assert.deepEqual(
    (await comments()).map(({ parent }) => parent),
    [null, first, first],
  );
  await write(
    {
      set: {
        comments: { disconnect: { where: { eq: ["user_id", 2] } } },
        message: { value: "root" },
      },
      update: "comments",
      where: { eq: ["id", { param: "id" }] },
    },
    { id: first },
  );
  assert.deepEqual(
    (await comments()).map(({ parent }) => parent),
    [null, null, first],
  );
  // A create of one row connects rows to it: `..` reads the row created.
  const created = (await write({
    create: "posts",
    select: { id: "id" },
    values: {
      comments: { connect: { where: { eq: ["message", "../content"] } } },
      content: { value: "added" },
      user_id: 1,
    },
  })) as { readonly id: number };
  assert.deepEqual(
    (await comments()).map(({ message, post }) => [message, post]),
    [
      ["root", 1],
      ["on Hi", 1],
      ["added", created.id],
    ],
  );

  // `../..` reads the row above the one they belong to, as updated: in a value, in a where, and
  // in a row created under an updated one. Ada's posts are 1 and the one just created.
  await write({
    set: {
      posts: {
        update: {
          set: {
            comments: {
              update: {
                set: { message: { concat: ["../../first_name", { value: ": " }, "message"] } },
              },
            },
          },
        },
      },
    },
    update: "users",
    where: { eq: ["id", 1] },
  });
  assert.deepEqual(
    (await comments()).map(({ message }) => message),
    ["Ada: root", "Ada: on Hi", "Ada: added"],
  );
  // The comments each post's author wrote on it, on every user's posts.
  await write({
    set: {
      posts: {
        update: { set: { comments: { delete: { where: { eq: ["user_id", "../../id"] } } } } },
      },
    },
    update: "users",
    where: true,
  });
  await write({
    set: {
      posts: {
        update: {
          set: {
            comments: {
              create: [
                {
                  message: { concat: [{ value: "for " }, "../../first_name"] },
                  user_id: "../../id",
                },
              ],
            },
          },
        },
      },
    },
    update: "users",
    where: { eq: ["id", 2] },
  });
  assert.deepEqual(
    (await comments()).map(({ message, post, user }) => [message, post, user]),
    [
      ["Ada: on Hi", 1, 2],
      ["for Bob", 2, 2],
    ],
  );
};
