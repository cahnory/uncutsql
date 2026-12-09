// ADR 0029 Decision 2: MariaDB refuses comments by name.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { canonicalDatabaseSchema, fromDatabaseSchema, lowerMigration } from "../src/index.ts";

test("a commented model is refused by name", () => {
  const empty: DatabaseSchema = { namespaces: [], tables: [] };
  const commented: DatabaseSchema = {
    namespaces: [{ comment: "Application", identity: { name: "app" }, name: "app", options: {} }],
    tables: [],
  };
  const pair = { charset: "utf8mb4", collation: "utf8mb4_uca1400_ai_ci" };
  const refusal = /Comment on schema app: comments are not supported in MariaDB yet/;
  for (const refused of [
    fromDatabaseSchema(commented),
    lowerMigration({ procedures: [] }, empty, commented),
  ]) {
    const result = Effect.runSync(Effect.result<unknown, Error, never>(refused));
    assert.ok(Result.isFailure(result));
    assert.match(result.failure.message, refusal);
  }
  assert.throws(
    () => Effect.runSync(canonicalDatabaseSchema(commented, { connection: pair, server: pair })),
    refusal,
  );
});
