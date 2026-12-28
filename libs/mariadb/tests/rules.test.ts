// ADR 0061 Decision 2.1: MariaDB refuses rules by name.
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
      identity: { name: "audit" },
      name: "audit",
      target: { name: "t" },
    },
  ],
  tables: [],
};
const refusal = "Rule audit on t cannot be written: the MariaDB subset has no rules";

test("fromDatabaseSchema and lowerMigration refuse rules by name", () => {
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
      [["UnsupportedRule", `${refusal} yet; remove the rule`]],
    );
  }
});
