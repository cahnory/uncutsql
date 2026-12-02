// ADR 0022 Decision 1: a model with sequences is refused by name, never written without them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { fromDatabaseSchema } from "../src/index.ts";

test("fromDatabaseSchema refuses a sequence by name", () => {
  const result = Effect.runSync(
    Effect.result(
      fromDatabaseSchema({
        namespaces: [],
        sequences: [{ definition: {}, identity: { name: "s", schema: "main" }, name: "s" }],
        tables: [],
      }),
    ),
  );
  assert.ok(Result.isFailure(result));
  assert.match(
    (result.failure as Error).message,
    /Sequence main\.s cannot be written: .*no sequences/,
  );
});
