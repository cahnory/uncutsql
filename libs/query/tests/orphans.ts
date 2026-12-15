// A row written first for a row that is then not written belongs to nothing: it is rolled back
// with it. The rows of `one` relations whose key the row holds are written before the row (their
// key fills it); when the row is not written after all (an update that matches none, an insert its
// conflict keeps out), they would be left behind, and counted. Runs on the scenario's database
// (see scenarios.ts), on its own.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { checkMutation, checkQuery } from "../src/define.ts";
import { runMutation, runQuery } from "../src/execute.ts";
import type { GraphExecutor, GraphSchema } from "../src/index.ts";

export const orphans = async (executor: GraphExecutor, schema: GraphSchema): Promise<void> => {
  const counted = checkQuery(schema, {
    comments: { count: "comments" },
    posts: { count: "posts" },
    users: { count: "users" },
  });
  assert.deepEqual(counted.issues, []);
  type Counted = { readonly comments: number; readonly posts: number; readonly users: number };
  const count = () => Effect.runPromise(runQuery(executor, counted, {})) as Promise<Counted>;
  const run = (definition: unknown, params: Record<string, unknown> = {}) => {
    const checked = checkMutation(schema, definition as never);
    assert.deepEqual(checked.issues, []);
    return runMutation(executor, checked, params);
  };
  const author = (email: string) => ({
    email: { value: email },
    first_name: { value: "Orphan" },
  });
  const before = await count();

  // An update that matches no row: the author it creates first is rolled back, and not counted.
  assert.deepEqual(
    await Effect.runPromise(
      run({
        set: { author: { create: author("create@example.com") } },
        update: "posts",
        where: { eq: ["id", { value: 999 }] },
      }),
    ),
    { count: 0, set: { author: { create: 0 } } },
  );
  assert.deepEqual(await count(), before);

  // connect, and the row its onMissing creates when no row matches.
  assert.deepEqual(
    await Effect.runPromise(
      run({
        set: {
          author: {
            connect: {
              onMissing: { create: author("connect@example.com") },
              where: { eq: ["email", { value: "connect@example.com" }] },
            },
          },
        },
        update: "posts",
        where: { eq: ["id", { value: 999 }] },
      }),
    ),
    { count: 0, set: { author: { connect: 0 } } },
  );
  assert.deepEqual(await count(), before);

  // A limit of 0 writes no row either.
  assert.deepEqual(
    await Effect.runPromise(
      run(
        {
          limit: { param: "n" },
          orderBy: [{ asc: "id" }],
          set: { author: { create: author("limit@example.com") } },
          update: "posts",
          where: true,
        },
        { n: 0 },
      ),
    ),
    { count: 0, set: { author: { create: 0 } } },
  );
  assert.deepEqual(await count(), before);

  // A root upsert whose conflict does nothing: the post is not created, nor its author.
  const upsert = (id: number, email: string) => ({
    author: { create: author(email) },
    content: { value: "upserted" },
    id: { value: id },
  });
  assert.deepEqual(
    await Effect.runPromise(
      run({
        create: "posts",
        onConflict: { on: ["id"], set: "nothing" },
        values: upsert(1, "upsert@example.com"),
      }),
    ),
    { count: 0, values: { author: { create: 0 } } },
  );
  assert.deepEqual(await count(), before);

  // Several rows: only the author of the row the conflict keeps out is rolled back.
  assert.deepEqual(
    await Effect.runPromise(
      run({
        create: "posts",
        onConflict: { on: ["id"], set: "nothing" },
        values: [upsert(1, "kept-out@example.com"), upsert(100, "kept@example.com")],
      }),
    ),
    { count: 1, values: { author: { create: 1 } } },
  );
  assert.deepEqual(await count(), { ...before, posts: before.posts + 1, users: before.users + 1 });

  // A nested row its conflict keeps out takes back the row it created first.
  assert.deepEqual(
    await Effect.runPromise(
      run({
        set: {
          comments: {
            create: [
              {
                id: { value: 1 },
                message: { value: "kept out" },
                parent: {
                  create: {
                    message: { value: "orphan parent" },
                    post_id: { value: 1 },
                    user_id: { value: 1 },
                  },
                },
                user_id: { value: 1 },
              },
            ],
            onConflict: { on: ["id"], set: "nothing" },
          },
        },
        update: "posts",
        where: { eq: ["id", { value: 1 }] },
      }),
    ),
    { count: 1, set: { comments: { create: { count: 0, values: { parent: { create: 0 } } } } } },
  );
  assert.deepEqual(await count(), { ...before, posts: before.posts + 1, users: before.users + 1 });

  // Inside a transaction, only the orphan is rolled back: the other writes stay.
  const after = await count();
  await Effect.runPromise(
    executor.transaction(
      Effect.andThen(
        run({
          create: "users",
          values: author("kept-in-transaction@example.com"),
        }),
        run({
          set: { author: { create: author("transaction@example.com") } },
          update: "posts",
          where: { eq: ["id", { value: 999 }] },
        }),
      ),
    ),
  );
  assert.deepEqual(await count(), { ...after, users: after.users + 1 });
};
