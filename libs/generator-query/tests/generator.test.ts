import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { decodeGeneratorPlugin } from "@uncutsql/core";
import { generator } from "@uncutsql/generator-query";

// Writing the module from a project's mapper is tested end to end in apps/demo
// (tests/codegen-query.test.ts), where a dialect replays the SQL.
test("the generator is a code generation plugin named query", () => {
  assert.equal(generator.descriptor.name, "query");
  assert.equal(typeof Effect.runSync(decodeGeneratorPlugin(generator)).generate, "function");
});
