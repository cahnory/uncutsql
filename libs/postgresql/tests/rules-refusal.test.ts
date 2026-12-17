// ADR 0061 Decision 2.1: until PGO-09-6, PostgreSQL refuses to lower rules (`fromDatabaseSchema`
// writes them since PGO-09-2).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { lowerMigration } from "../src/index.ts";

const model: DatabaseSchema = {
  namespaces: [],
  rules: [
    {
      definition: { actions: [], event: "insert" },
      identity: { name: "audit", schema: "public" },
      name: "audit",
      target: { name: "t", schema: "public" },
    },
  ],
  tables: [],
};

test("lowerMigration refuses rules", () => {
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
