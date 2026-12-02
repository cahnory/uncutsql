// ADR 0023 Decision 1: a model with functions is refused by name, never written without them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseFunction, DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const fn: DatabaseFunction = {
  definition: {},
  identity: { name: "f", schema: "main" },
  name: "f",
  signature: ["integer"],
};
const model: DatabaseSchema = { functions: [fn], tables: [] };
const refusal = /Function main\.f\(integer\) cannot be written: SQLite has no stored functions/;

test("fromDatabaseSchema refuses a function by name", () => {
  const result = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
  assert.ok(Result.isFailure(result));
  assert.match((result.failure as Error).message, refusal);
  assert.deepEqual(Effect.runSync(fromDatabaseSchema({ functions: [], tables: [] })), []);
});

test("lowerMigration refuses every function procedure by name", () => {
  for (const procedure of [
    { _tag: "CreateFunction", function: fn },
    { _tag: "DropFunction", function: fn },
    { _tag: "ReplaceFunction", after: fn, before: fn },
  ] as const) {
    const result = Effect.runSync(
      Effect.result(lowerMigration({ procedures: [procedure] }, { tables: [] }, { tables: [] })),
    );
    assert.ok(Result.isFailure(result), procedure._tag);
    const error = result.failure as Error & { diagnostics?: { code: string }[] };
    assert.match(error.message, refusal);
    assert.equal(error.diagnostics?.[0]?.code, "UnsupportedFunction");
  }
});
