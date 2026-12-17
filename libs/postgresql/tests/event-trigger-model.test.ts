// ADR 0061 Decision 2.1: `fromDatabaseSchema` writes event triggers (PGO-08-3); until PGO-08-4,
// lowering refuses their changes by name.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const model: DatabaseSchema = {
  eventTriggers: [{ definition: { event: "ddl_command_end" }, name: "audit" }],
  namespaces: [{ identity: { name: "public" }, name: "public", options: {} }],
  tables: [],
};
const empty: DatabaseSchema = { namespaces: model.namespaces!, tables: [] };
const refusal =
  "Event trigger audit cannot be written: PostgreSQL event triggers are not supported yet";

test("fromDatabaseSchema refuses an event trigger that has no function by name", () => {
  const result = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
  assert.ok(Result.isFailure(result));
  assert.equal(
    (result.failure as Error).message,
    "Event trigger audit has a definition PostgreSQL does not represent",
  );
});

test("lowering refuses event trigger changes by name", () => {
  for (const [procedure, before, after] of [
    [{ _tag: "CreateEventTrigger", eventTrigger: model.eventTriggers![0]! }, empty, model],
    [{ _tag: "DropEventTrigger", eventTrigger: model.eventTriggers![0]! }, model, empty],
  ] as const) {
    const result = Effect.runSync(
      Effect.result(lowerMigration({ procedures: [procedure] }, before, after)),
    );
    assert.ok(Result.isFailure(result));
    const error = result.failure as Error & { diagnostics?: { code: string; message: string }[] };
    assert.deepEqual(
      error.diagnostics?.map((item) => [item.code, item.message]),
      [["UnsupportedEventTrigger", refusal]],
    );
  }
});
