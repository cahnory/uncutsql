// A @uncutsql/typescript profile gives each column its representation: the graph decodes and
// encodes it (bigint integers here), and keeps the brands for the types.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { dialect as sqlite } from "@uncutsql/sqlite";
import { mapper } from "@uncutsql/typescript";

import { checkMutation, checkQuery } from "../src/define.ts";
import { runMutation, runQuery } from "../src/execute.ts";
import { graphSchemaWith } from "../src/from-sql.ts";
import { sqliteExecutor } from "../src/index.ts";
import { renderGraphSchemaModule } from "../src/schema-module.ts";
import { sqliteSql } from "./fixtures.ts";
import { seedSql } from "./scenarios.ts";

// The mapper is loaded on demand (it brings the TypeScript compiler): the build is asynchronous.
const profiled = await Effect.runPromise(
  graphSchemaWith(mapper, sqlite, sqliteSql, { typescript: { runtime: "bigint" } }),
);

test("a profile gives each column its representation", () => {
  assert.deepEqual(profiled.diagnostics, []);
  const { posts } = profiled.schema.tables;
  assert.equal(posts?.columns["likes"]?.read?.as, "bigint");
  assert.equal(posts?.columns["content"]?.read?.as, "string");
  // Keys are branded, and a foreign key shares the brand of the key it references.
  const brand = posts?.columns["id"]?.read?.brand;
  assert.ok(brand !== undefined);
  assert.equal(profiled.schema.tables["comments"]?.columns["post_id"]?.read?.brand, brand);
});

test("the generated module of the profiled schema is up to date", () => {
  assert.equal(
    readFileSync(new URL("generated/schema-bigint.ts", import.meta.url), "utf8"),
    renderGraphSchemaModule(profiled.schema, "../../src/index.ts"),
  );
});

test("values are read and written as the profile says", async () => {
  const connection = new DatabaseSync(":memory:");
  connection.exec(sqliteSql + seedSql);
  const executor = sqliteExecutor(connection);
  const { schema } = profiled;
  const read = (params: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.result(
        runQuery(
          executor,
          checkQuery(schema, {
            post: {
              from: "posts",
              select: { id: "id", likes: "likes", nbComments: { count: "comments" } },
              where: { eq: ["id", { param: "id" }] },
            },
          }),
          params,
        ),
      ),
    );
  const found = await read({ id: 1n });
  assert.ok(Result.isSuccess(found));
  // count is not a column: it stays a number.
  assert.deepEqual(found.success, { post: { id: 1n, likes: 80n, nbComments: 2 } });

  const refused = await read({ id: 1 });
  assert.ok(Result.isFailure(refused));
  assert.equal(refused.failure._tag, "GraphParamError");

  const liked = await Effect.runPromise(
    runMutation(
      executor,
      checkMutation(schema, {
        select: { likes: "likes" },
        set: { likes: { add: ["likes", { param: "by" }] } },
        update: "posts",
        where: { eq: ["id", { param: "id" }] },
      }),
      { by: 1, id: 2n },
    ),
  );
  assert.deepEqual(liked, { likes: 4n });
});
