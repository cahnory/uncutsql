// ADR 0073 Decision 2.1: MariaDB refuses text search objects by name.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const model: DatabaseSchema = {
  namespaces: [],
  tables: [],
  textSearch: [
    {
      definition: {},
      identity: { name: "english", schema: "public" },
      kind: "configuration",
    },
  ],
};
const refusal =
  "Text search configuration public.english cannot be written: the MariaDB subset has no text search objects yet; remove it";

test("fromDatabaseSchema and lowerMigration refuse text search objects by name", () => {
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
      [["UnsupportedTextSearch", refusal]],
    );
  }
});
