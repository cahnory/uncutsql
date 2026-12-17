// ADR 0061 Decision 2.1: `fromDatabaseSchema` writes event triggers (PGO-08-3).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema } from "../src/index.ts";

const model: DatabaseSchema = {
  eventTriggers: [{ definition: { event: "ddl_command_end" }, name: "audit" }],
  namespaces: [{ identity: { name: "public" }, name: "public", options: {} }],
  tables: [],
};

test("fromDatabaseSchema refuses an event trigger that has no function by name", () => {
  const result = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
  assert.ok(Result.isFailure(result));
  assert.equal(
    (result.failure as Error).message,
    "Event trigger audit has a definition PostgreSQL does not represent",
  );
});
