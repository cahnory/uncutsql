import assert from "node:assert/strict";
import { test } from "node:test";

import { languageService } from "../src/index.ts";

// Compatibility tests for the optional rename-context slice (MYF-02b): `LanguageService.name` is now
// `name(input, previousNameKey?)`. PostgreSQL's `name` is a one-argument implementation whose
// normalization needs no target context, so it must ignore the forwarded key and keep its exact output.
// These tests call the real service with the extra context the extension now passes and prove the result
// is byte-identical to the one-argument call.

const { name } = languageService;
assert.ok(name !== undefined);

const inputs = [
  "users",
  "  Users ",
  '"Users"',
  "order",
  "first name",
  'a"b',
  "1a",
  "",
  "a\u0000b",
  "a".repeat(64),
];

// Opaque previous-name keys the extension may forward: absent, plain, mixed-case and tag-shaped. The
// service must not parse any of them.
const contexts: (string | undefined)[] = [undefined, "users", "Users", "v2:Users"];

test("name() ignores the forwarded previousNameKey and keeps its one-argument output", () => {
  for (const input of inputs) {
    const expected = name(input);
    for (const context of contexts) {
      assert.deepEqual(
        name(input, context),
        expected,
        `input=${JSON.stringify(input)} context=${context}`,
      );
    }
  }
});

test("name() output is unchanged when the context is forwarded", () => {
  // The exact outputs the one-argument tests assert, now read through the two-argument call.
  assert.deepEqual(name("users", "users"), { nameKey: "users", text: "users" });
  assert.deepEqual(name("  Users ", "users"), { nameKey: "users", text: "Users" });
  assert.deepEqual(name('"Users"', "users"), { nameKey: "Users", text: '"Users"' });
  assert.deepEqual(name("order", "users"), { nameKey: "order", text: '"order"' });
  assert.deepEqual(name("first name", "users"), { nameKey: "first name", text: '"first name"' });
  assert.equal(name("", "users"), undefined);
  assert.equal(name("a\u0000b", "users"), undefined);
  assert.equal(name("a".repeat(64), "users"), undefined);
});
