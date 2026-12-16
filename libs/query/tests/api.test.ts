import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import {
  connect,
  connectEffect,
  contentionOf,
  database,
  GraphCheckError,
  postgresqlExecutor,
  run,
  sqliteExecutor,
} from "../src/index.ts";
import type { GraphExecutor } from "../src/index.ts";
import { sqliteSql } from "./fixtures.ts";
import { schema } from "./generated/schema.ts";
import { seedSql } from "./scenarios.ts";

const open = () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  return sqliteExecutor(database);
};

const db = database(schema);

test("a typed definition runs with its params and gives its result", async () => {
  const executor = open();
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
  assert.deepEqual(await Effect.runPromise(run(executor, like, { by: 2, postId: 2 })), {
    likes: 5,
  });
});

test("a dynamic definition is checked at runtime: issues come back, nothing is thrown", async () => {
  const query = db.dynamicQuery({ p: { from: "posts", select: { x: "nope" } } });
  assert.equal(query.checked.issues.length, 1);
  const result = await Effect.runPromise(Effect.result(run(open(), query)));
  assert.ok(Result.isFailure(result));
  assert.equal(result.failure._tag, "GraphCheckError");
  assert.match(result.failure.message, /^p\.select\.x: ✗ 'nope': unknown segment 'nope'/);
});

test("a database bound to an executor runs its definitions", async () => {
  const app = connectEffect(db, open());
  const users = app.query({
    u: { from: "users", limit: 1, orderBy: [{ asc: "id" }], select: { id: "id" } },
  });
  assert.deepEqual(await Effect.runPromise(app.run(users)), { u: [{ id: 1 }] });
});

test("connect gives Promises: a result, or the library's error itself", async () => {
  const app = connect(db, open());
  const users = app.query({
    u: { from: "users", limit: 1, orderBy: [{ asc: "id" }], select: { id: "id" } },
  });
  assert.deepEqual(await app.run(users), { u: [{ id: 1 }] });
  const query = app.dynamicQuery({ p: { from: "posts", select: { x: "nope" } } });
  await assert.rejects(app.run(query), GraphCheckError);
  // safeRun resolves with the result or the error, like Zod's safeParse.
  assert.deepEqual(await app.safeRun(users), { data: { u: [{ id: 1 }] }, success: true });
  const refused = await app.safeRun(query);
  assert.ok(!refused.success);
  assert.equal(refused.error._tag, "GraphCheckError");
});

test("a definition runs only on an executor of a dialect it targets", async () => {
  const postgresql = postgresqlExecutor({
    query: () => Promise.reject(new Error("nothing reaches the database")),
  });
  const users = { u: { from: "users", select: { id: "id" } } };
  const refused = await Effect.runPromise(
    // The types refuse it too: the cast reaches the runtime check.
    Effect.result(run(postgresql as GraphExecutor<never>, db.dynamicQuery(users))),
  );
  assert.ok(Result.isFailure(refused));
  assert.equal(refused.failure._tag, "GraphCheckError");
  assert.match(refused.failure.message, /the definition targets sqlite, not postgresql/);

  // Several targets: the definition reaches each of them.
  const portable = database(schema, { targets: ["sqlite", "postgresql"] });
  const reached = await Effect.runPromise(
    Effect.result(run(postgresql, portable.dynamicQuery(users))),
  );
  assert.ok(Result.isFailure(reached));
  assert.equal(reached.failure._tag, "GraphExecutionError");
  assert.deepEqual(await Effect.runPromise(run(open(), portable.dynamicQuery(users))), {
    u: [{ id: 1 }, { id: 2 }],
  });
});

test("targets without the dialect of the schema are refused", () => {
  const elsewhere = database(schema, { targets: ["postgresql"] } as never);
  assert.deepEqual(
    elsewhere
      .dynamicQuery({ u: { from: "users", select: { id: "id" } } })
      .checked.issues.map(({ message }) => message),
    ["✗ the targets must include sqlite, the dialect of the schema"],
  );
});

test("a contention is read from the errors of pg and of the SQLite drivers", () => {
  // pg's SQLSTATE.
  assert.deepEqual(contentionOf({ code: "40P01" }), { kind: "deadlock" });
  assert.deepEqual(contentionOf({ code: "40001" }), { kind: "serialization" });
  assert.deepEqual(contentionOf({ code: "55P03" }), { kind: "locked" });
  // node:sqlite's result code, extended ones included.
  assert.deepEqual(contentionOf({ code: "ERR_SQLITE_ERROR", errcode: 5 }), { kind: "locked" });
  assert.deepEqual(contentionOf({ code: "ERR_SQLITE_ERROR", errcode: 6 }), { kind: "locked" });
  assert.deepEqual(contentionOf({ code: "ERR_SQLITE_ERROR", errcode: 261 }), { kind: "locked" });
  assert.deepEqual(contentionOf({ code: "ERR_SQLITE_ERROR", errcode: 517 }), {
    kind: "serialization",
  });
  // The code of other SQLite drivers.
  assert.deepEqual(contentionOf({ code: "SQLITE_BUSY" }), { kind: "locked" });
  assert.deepEqual(contentionOf({ code: "SQLITE_BUSY_SNAPSHOT" }), { kind: "serialization" });
  assert.deepEqual(contentionOf({ code: "SQLITE_LOCKED_SHAREDCACHE" }), { kind: "locked" });
  // Anything else is no contention.
  assert.equal(contentionOf({ code: "23505" }), undefined);
  assert.equal(contentionOf({ code: "ERR_SQLITE_ERROR", errcode: 19 }), undefined);
  assert.equal(contentionOf(new Error("database is locked")), undefined);
  assert.equal(contentionOf(undefined), undefined);
});
