// ADR 0023 Decision 1: a model with functions is refused by name, never written without them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { fromDatabaseSchema } from "../src/index.ts";

test("fromDatabaseSchema refuses a function by name", () => {
  const result = Effect.runSync(
    Effect.result(
      fromDatabaseSchema({
        functions: [
          {
            definition: {},
            identity: { name: "f", schema: "main" },
            name: "f",
            signature: ["integer"],
          },
        ],
        namespaces: [],
        tables: [],
      }),
    ),
  );
  assert.ok(Result.isFailure(result));
  assert.match(
    (result.failure as Error).message,
    /Function main\.f\(integer\) cannot be written: the DuckDB subset has no functions yet/,
  );
});
