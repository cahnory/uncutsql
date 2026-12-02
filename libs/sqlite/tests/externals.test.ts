// ADR 0024 Decision 3: a model with externals is refused by name, never written without them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const model: DatabaseSchema = {
  externals: {
    functions: [
      { definition: {}, identity: { name: "uid", schema: "auth" }, name: "uid", signature: [] },
    ],
    tables: [
      {
        columns: [],
        constraints: [],
        identity: { name: "users", schema: "auth" },
        name: "users",
        options: {},
      },
    ],
  },
  tables: [],
};
const refusals = [
  "External table auth.users cannot be written: the SQLite subset has no external objects yet",
  "External function auth.uid() cannot be written: the SQLite subset has no external objects yet",
];

test("fromDatabaseSchema refuses externals by name", () => {
  const result = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
  assert.ok(Result.isFailure(result));
  assert.equal((result.failure as Error).message, refusals.join("; "));
  assert.deepEqual(Effect.runSync(fromDatabaseSchema({ externals: {}, tables: [] })), []);
});

test("lowerMigration refuses externals of either model, once each", () => {
  for (const [before, after] of [
    [{ tables: [] }, model],
    [model, { tables: [] }],
    [model, model],
  ] as const) {
    const result = Effect.runSync(Effect.result(lowerMigration({ procedures: [] }, before, after)));
    assert.ok(Result.isFailure(result));
    const error = result.failure as Error & { diagnostics?: { code: string; message: string }[] };
    assert.deepEqual(
      error.diagnostics?.map((item) => [item.code, item.message]),
      refusals.map((message) => [
        "UnsupportedExternal",
        `${message}; remove the external declaration`,
      ]),
    );
  }
});
