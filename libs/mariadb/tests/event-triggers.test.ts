// ADR 0061 Decision 2.1: MariaDB refuses event triggers by name.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const model: DatabaseSchema = {
  eventTriggers: [{ definition: { event: "ddl_command_end" }, name: "audit" }],
  namespaces: [],
  tables: [],
};
const refusal = "Event trigger audit cannot be written: the MariaDB subset has no event triggers";

test("fromDatabaseSchema and lowerMigration refuse event triggers by name", () => {
  const written = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
  assert.ok(Result.isFailure(written));
  assert.equal((written.failure as Error).message, refusal);
  for (const [before, after] of [
    [{ namespaces: [], tables: [] }, model],
    [model, { namespaces: [], tables: [] }],
    [model, model],
  ] as const) {
    const lowered = Effect.runSync(
      Effect.result(lowerMigration({ procedures: [] }, before, after)),
    );
    assert.ok(Result.isFailure(lowered));
    const error = lowered.failure as Error & { diagnostics?: { code: string; message: string }[] };
    assert.deepEqual(
      error.diagnostics?.map((item) => [item.code, item.message]),
      [["UnsupportedEventTrigger", `${refusal} yet; remove the event trigger`]],
    );
  }
});
