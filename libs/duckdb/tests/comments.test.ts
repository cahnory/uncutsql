// ADR 0029 Decision 2: a model with comments is refused by name, never written without them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";

import { canonicalDatabaseSchema, fromDatabaseSchema, lowerMigration } from "../src/index.ts";

const empty: DatabaseSchema = { namespaces: [], tables: [] };
const commented: DatabaseSchema = {
  namespaces: [{ comment: "Application", identity: { name: "app" }, name: "app", options: {} }],
  tables: [],
};

test("a commented model is refused by name", () => {
  for (const refused of [
    fromDatabaseSchema(commented),
    canonicalDatabaseSchema(commented),
    lowerMigration({ procedures: [] }, empty, commented),
  ]) {
    const result = Effect.runSync(Effect.result<unknown, Error, never>(refused));
    assert.ok(Result.isFailure(result));
    assert.match(
      result.failure.message,
      /Comment on schema app: comments are not supported in DuckDB yet/,
    );
  }
});
