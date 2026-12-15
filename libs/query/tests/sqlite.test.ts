import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect } from "effect";

import { checkMutation, checkQuery } from "../src/define.ts";
import { runQuery } from "../src/execute.ts";
import { connect, sqliteExecutor } from "../src/index.ts";
import type { GraphMutation, GraphQuery } from "../src/index.ts";
import { graphOf, sqliteSql } from "./fixtures.ts";
import { locks } from "./locks.ts";
import { orphans } from "./orphans.ts";
import { portability, portabilitySeed, portabilitySql } from "./portability.ts";
import { promises } from "./promises.ts";
import { reads } from "./reads.ts";
import { relations } from "./relations.ts";
import { scenario, seedSql } from "./scenarios.ts";
import { transactions } from "./transactions.ts";

test("reads and writes the graph on SQLite", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  await scenario(sqliteExecutor(database), graphOf("sqlite", sqliteSql));
});

test("a param slot the run cannot bind is refused, never bound as NULL", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  const checked = checkQuery(graphOf("sqlite", sqliteSql), {
    users: { from: "users", select: { id: "id" }, where: { eq: ["id", { param: "id" }] } },
  });
  // A checker and a compiler out of step: the statement reads a param its definition lacks.
  const drifted = { ...checked, params: new Map() };
  const error = await Effect.runPromise(
    Effect.flip(runQuery(sqliteExecutor(database), drifted, {})),
  );
  assert.equal(error._tag, "GraphExecutionError");
  assert.match(error.message, /param 'id', which its definition does not have/);
});

test("gives the results PostgreSQL gives (SQLite)", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(portabilitySql.sqlite);
  database.exec(portabilitySeed);
  await portability(sqliteExecutor(database), graphOf("sqlite", portabilitySql.sqlite));
});

test("writes through the relations of an update on SQLite", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  await relations(sqliteExecutor(database), graphOf("sqlite", sqliteSql));
});

test("an update's set reads through the row's relations on SQLite", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  await reads(sqliteExecutor(database), graphOf("sqlite", sqliteSql));
});

test("rolls back the rows written first for a row that is not written, on SQLite", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  await orphans(sqliteExecutor(database), graphOf("sqlite", sqliteSql));
});

test("runs transactions on SQLite", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  await transactions(sqliteExecutor(database), graphOf("sqlite", sqliteSql));
});

test("runs and transactions as Promises on SQLite", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  await promises(sqliteExecutor(database), graphOf("sqlite", sqliteSql));
});

test("locks on SQLite: the database's write lock, between two connections", async () => {
  const directory = mkdtempSync(join(tmpdir(), "graph-locks-"));
  const path = join(directory, "locks.db");
  const setup = new DatabaseSync(path);
  setup.exec(sqliteSql);
  setup.exec(seedSql);
  setup.close();
  // `b` would wait two seconds for the lock: onLocked "fail" must not.
  const a = new DatabaseSync(path, { timeout: 2000 });
  const b = new DatabaseSync(path, { timeout: 2000 });
  try {
    await locks(sqliteExecutor(a), sqliteExecutor(b), graphOf("sqlite", sqliteSql));
  } finally {
    a.close();
    b.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("keys beyond 2^53 are written and read exactly, or refused, never rounded", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(sqliteSql);
  database.exec(seedSql);
  // The next post gets 2^53 + 1, which a number rounds to 2^53.
  database.exec(`INSERT INTO posts (id, user_id, content) VALUES (9007199254740992, 1, 'edge')`);
  const schema = graphOf("sqlite", sqliteSql);
  const app = connect({ targets: ["sqlite"] }, sqliteExecutor(database));
  const create: GraphMutation<unknown, Record<string, never>> = {
    checked: checkMutation(schema, {
      create: "posts",
      values: {
        comments: { create: [{ message: { value: "on the wide post" }, user_id: "../user_id" }] },
        content: { value: "wide" },
        user_id: { value: 1 },
      },
    }),
    kind: "mutation",
  };
  await app.run(create);
  const [row] = database
    .prepare(
      `SELECT CAST(post_id AS TEXT) AS post FROM comments WHERE message = 'on the wide post'`,
    )
    .all();
  assert.deepEqual({ ...row }, { post: "9007199254740993" });

  // id + 1 beyond 2^53 does not fit a number: refused, where its JSON number would be rounded.
  const next: GraphQuery<unknown, Record<string, never>> = {
    checked: checkQuery(schema, {
      p: {
        from: "posts",
        select: { next: { add: ["id", 1] } },
        where: { eq: ["content", { value: "edge" }] },
      },
    }),
    kind: "query",
  };
  const result = await app.safeRun(next);
  assert.equal(result.success, false);
  assert.equal(result.success ? undefined : result.error._tag, "GraphDecodeError");
});
