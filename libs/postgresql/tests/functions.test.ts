// ADR 0023 Decision 1: a model with functions is refused by name until PGA-06-4 and PGA-06-6.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseFunction } from "@uncutsql/core";

import { fromDatabaseSchema } from "../src/index.ts";

const fn: DatabaseFunction = {
  definition: { language: "sql" },
  identity: { name: "f", schema: "public" },
  name: "f",
  signature: ["integer", "text"],
};

test("fromDatabaseSchema refuses a function by name and signature", () => {
  const result = Effect.runSync(
    Effect.result(
      fromDatabaseSchema({
        functions: [fn],
        namespaces: [{ identity: { name: "public" }, name: "public", options: {} }],
        tables: [],
      }),
    ),
  );
  assert.ok(Result.isFailure(result));
  assert.match(
    (result.failure as Error).message,
    /Function public\.f\(integer, text\) cannot be written: the PostgreSQL model has no functions yet/,
  );
});
