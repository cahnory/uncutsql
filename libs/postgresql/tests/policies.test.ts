// ADR 0061 Decision 2.1: PostgreSQL refuses policies by name until PGO-10-2 and PGO-10-4.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const namespaces = [{ identity: { name: "s" }, name: "s", options: {} }];
const model: DatabaseSchema = {
  namespaces,
  policies: [
    {
      definition: { command: "all" },
      identity: { name: "tenant", schema: "s" },
      name: "tenant",
      target: { name: "t", schema: "s" },
    },
  ],
  tables: [],
};
const refusal =
  "Policy tenant on t cannot be written: policies are not supported in PostgreSQL yet";

test("fromDatabaseSchema and lowerMigration refuse policies by name", () => {
  const written = Effect.runSync(Effect.result(fromDatabaseSchema(model)));
  assert.ok(Result.isFailure(written));
  assert.equal((written.failure as Error).message, refusal);
  const empty: DatabaseSchema = { namespaces, tables: [] };
  for (const [before, after] of [
    [empty, model],
    [model, empty],
    [model, model],
  ] as const) {
    const lowered = Effect.runSync(
      Effect.result(lowerMigration({ procedures: [] }, before, after)),
    );
    assert.ok(Result.isFailure(lowered));
    const error = lowered.failure as Error & { diagnostics?: { code: string; message: string }[] };
    assert.deepEqual(
      error.diagnostics?.map((item) => [item.code, item.message]),
      [["UnsupportedPolicy", `${refusal}; remove the policy`]],
    );
  }
});
