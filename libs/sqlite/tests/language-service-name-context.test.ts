import assert from "node:assert/strict";
import { test } from "node:test";

import { languageService } from "../src/index.ts";

// Compatibility tests for the optional rename-context slice (MYF-02b): `LanguageService.name` is now
// `name(input, previousNameKey?)`. SQLite's `name` is a one-argument implementation whose normalization
// (uppercaseAscii) needs no target context, so it must ignore the forwarded key and keep its exact output.
// These tests call the real service with the extra context the extension now passes and prove the result
// is byte-identical to the one-argument call.

const { name } = languageService;
assert.ok(name !== undefined);

const inputs = [
  " Users ",
  "order",
  "first name",
  'a"b',
  '"Full Name"',
  "[x y]",
  "1abc",
  "",
  " \n\t",
  "a\u0000b",
];

// Opaque previous-name keys the extension may forward: absent, plain, mixed-case and tag-shaped. The
// service must not parse any of them.
const contexts: (string | undefined)[] = [undefined, "USERS", "Users", "v2:Users"];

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
  assert.deepEqual(name(" Users ", "USERS"), { nameKey: "USERS", text: "Users" });
  assert.deepEqual(name("order", "USERS"), { nameKey: "ORDER", text: '"order"' });
  assert.deepEqual(name("first name", "USERS"), { nameKey: "FIRST NAME", text: '"first name"' });
  assert.deepEqual(name('"Full Name"', "USERS"), { nameKey: "FULL NAME", text: '"Full Name"' });
  assert.equal(name("", "USERS"), undefined);
  assert.equal(name("a\u0000b", "USERS"), undefined);
});
