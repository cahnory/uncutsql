import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import type { DatabaseNamespace, DatabaseSchema } from "@uncutsql/core";

import { verifySchema } from "../src/apply.ts";

const namespace = (name: string, options = {}): DatabaseNamespace => ({
  identity: { name },
  name,
  options,
});
const drift = (actual: DatabaseSchema, expected: DatabaseSchema) => {
  const result = Effect.runSync(Effect.result(verifySchema(actual, expected, "generation lock")));
  assert.ok(Result.isFailure(result));
  return result.failure.message;
};

test("schema drift describes added, removed and changed namespaces", () => {
  const expected: DatabaseSchema = { namespaces: [namespace("app")], tables: [] };
  assert.equal(
    drift({ namespaces: [namespace("app"), namespace("audit")], tables: [] }, expected),
    'Database schema differs from the generation lock: NamespaceAdded {"name":"audit"}',
  );
  assert.equal(
    drift({ namespaces: [], tables: [] }, expected),
    'Database schema differs from the generation lock: NamespaceRemoved {"name":"app"}',
  );
  assert.equal(
    drift({ namespaces: [namespace("app", { "vendor:owner": "x" })], tables: [] }, expected),
    'Database schema differs from the generation lock: NamespaceChanged {"name":"app"}',
  );
  assert.ok(Result.isSuccess(Effect.runSync(Effect.result(verifySchema(expected, expected, "")))));
});
