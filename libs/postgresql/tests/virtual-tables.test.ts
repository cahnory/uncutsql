// ADR 0077 Decision 6.1: PostgreSQL refuses virtual tables by name.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const model: DatabaseSchema = {
  namespaces: [],
  tables: [],
  virtualTables: [{ definition: {}, identity: { name: "docs" }, module: "fts5", name: "docs" }],
};
const empty: DatabaseSchema = { namespaces: [], tables: [] };
const refusal = "Virtual table docs cannot be written: the PostgreSQL subset has no virtual tables";

test("fromDatabaseSchema and lowerMigration refuse virtual tables by name", () => {
  for (const effect of [
    fromDatabaseSchema(model),
    lowerMigration({ procedures: [] }, empty, model),
    lowerMigration({ procedures: [] }, model, empty),
    lowerMigration({ procedures: [] }, model, model),
  ]) {
    const result = Effect.runSync(Effect.result<unknown, unknown, never>(effect));
    assert.ok(Result.isFailure(result));
    assert.equal((result.failure as Error).message, refusal);
  }
});
