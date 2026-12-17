// ADR 0061 Decision 2.1: until PGO-09-2 and PGO-09-6, PostgreSQL refuses rules.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const model: DatabaseSchema = {
  namespaces: [],
  rules: [
    {
      definition: { event: "insert" },
      identity: { name: "audit", schema: "public" },
      name: "audit",
      target: { name: "t", schema: "public" },
    },
  ],
  tables: [],
};

test("fromDatabaseSchema and lowerMigration refuse rules", () => {
  const written = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
  assert.ok(Result.isFailure(written));
  assert.match((written.failure as Error).message, /^Rule audit on t cannot be written/);
  const lowered = Effect.runSync(
    Effect.result(lowerMigration({ procedures: [] }, { namespaces: [], tables: [] }, model)),
  );
  assert.ok(Result.isFailure(lowered));
  const error = lowered.failure as Error & { diagnostics?: { code: string }[] };
  assert.deepEqual(
    error.diagnostics?.map((item) => item.code),
    ["UnsupportedRule"],
  );
});
