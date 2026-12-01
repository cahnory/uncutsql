// ADR 0022 Decision 1: until PGA-03-5-a, a model with sequences is refused by name.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { fromDatabaseSchema } from "../src/index.ts";

test("fromDatabaseSchema refuses a sequence by name", () => {
  const result = Effect.runSync(
    Effect.result(
      fromDatabaseSchema({
        namespaces: [],
        sequences: [{ definition: {}, identity: { name: "s", schema: "public" }, name: "s" }],
        tables: [],
      }),
    ),
  );
  assert.ok(Result.isFailure(result));
  assert.match(
    (result.failure as Error).message,
    /Sequence public\.s cannot be written: .*does not write sequences/,
  );
});
