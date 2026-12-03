// ADR 0026 Decision 2: a model with extensions is refused by name, never written without them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const model: DatabaseSchema = {
  extensions: [{ name: "hstore" }],
  externals: { extensions: [{ name: "citext", schema: "ext" }] },
  tables: [],
};
const refusals = [
  "Extension hstore cannot be written: the SQLite subset has no extensions yet",
  "Extension citext cannot be written: the SQLite subset has no extensions yet",
];

test("fromDatabaseSchema refuses extensions by name", () => {
  const result = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
  assert.ok(Result.isFailure(result));
  assert.equal((result.failure as Error).message, refusals.join("; "));
  assert.deepEqual(
    Effect.runSync(fromDatabaseSchema({ extensions: [], externals: {}, tables: [] })),
    [],
  );
});

test("lowerMigration refuses extensions of either model, once each", () => {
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
      refusals.map((message) => ["UnsupportedExtension", `${message}; remove the extension`]),
    );
  }
});
