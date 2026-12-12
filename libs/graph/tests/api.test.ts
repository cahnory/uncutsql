import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { graph, run, sqliteExecutor } from "../src/index.ts";
import { sqliteSql } from "./fixtures.ts";
import { schema } from "./generated/schema.ts";
import { seedSql } from "./scenarios.ts";

const connect = () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  return sqliteExecutor(database);
};

const db = graph(schema);

test("a typed definition runs with its params and gives its result", async () => {
  const executor = connect();
  const popular = db.query({
    posts: {
      from: "posts",
      select: { author: "author/first_name", likes: "likes" },
      where: { gte: ["likes", { param: "minLikes" }] },
    },
  });
  const result = await Effect.runPromise(run(executor, popular, { minLikes: 10 }));
  assert.deepEqual(result, { posts: [{ author: "Ada", likes: 80 }] });

  const like = db.mutation({
    select: { likes: "likes" },
    set: { likes: { add: ["likes", { param: "by" }] } },
    update: "posts",
    where: { eq: ["id", { param: "postId" }] },
  });
  assert.deepEqual(await Effect.runPromise(run(executor, like, { by: 2, postId: 2 })), [
    { likes: 5 },
  ]);
});

test("a dynamic definition is checked at runtime: issues come back, nothing is thrown", async () => {
  const query = db.dynamicQuery({ p: { from: "posts", select: { x: "nope" } } });
  assert.equal(query.checked.issues.length, 1);
  const result = await Effect.runPromise(Effect.result(run(connect(), query)));
  assert.ok(Result.isFailure(result));
  assert.equal(result.failure._tag, "GraphCheckError");
  assert.match(result.failure.message, /^p\.select\.x: ✗ 'nope': unknown segment 'nope'/);
});
