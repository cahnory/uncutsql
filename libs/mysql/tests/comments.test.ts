// ADR 0029 Decision 2: a model with comments is refused by name, never written without them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { canonicalDatabaseSchema, fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const empty: DatabaseSchema = { namespaces: [], tables: [] };
const commented: DatabaseSchema = {
  namespaces: [{ comment: "Application", identity: { name: "app" }, name: "app", options: {} }],
  tables: [],
};
const pair = { charset: "utf8mb4", collation: "utf8mb4_0900_ai_ci" };
const refusal = "Comment on schema app: comments are not supported in MySQL yet";

test("fromDatabaseSchema and canonicalDatabaseSchema refuse a commented model by name", () => {
  const result = Effect.runSync(Effect.result(fromDatabaseSchema(commented)));
  assert.ok(Result.isFailure(result));
  assert.equal((result.failure as Error).message, `UnsupportedComment: ${refusal}`);
  assert.throws(
    () => Effect.runSync(canonicalDatabaseSchema(commented, { connection: pair, server: pair })),
    {
      message: `UnsupportedComment: ${refusal}`,
    },
  );
});

test("lowerMigration refuses either model and a SetComment procedure", () => {
  const set = {
    procedures: [
      {
        _tag: "SetComment",
        before: "Application",
        target: { identity: { name: "app" }, kind: "namespace" },
      },
    ],
  } as const;
  for (const [migration, before, after] of [
    [{ procedures: [] }, empty, commented],
    [{ procedures: [] }, commented, empty],
    [set, empty, empty],
  ] as const) {
    const result = Effect.runSync(Effect.result(lowerMigration(migration, before, after)));
    assert.ok(Result.isFailure(result));
    const error = result.failure as Error & { diagnostics?: { code: string; message: string }[] };
    assert.deepEqual(
      error.diagnostics?.map((item) => [item.code, item.message]),
      [["UnsupportedComment", `${refusal}; remove the comment`]],
    );
  }
});
