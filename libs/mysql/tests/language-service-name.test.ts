// Pure tests of the name keys and the name validity rule of the MySQL language service
// (ADR 0009 Decision 3, ADR 0065): the `preserve` and `foldAscii` key strings, and the 64
// code-point limit with the NUL and non-BMP rejections.

import assert from "node:assert/strict";
import { test } from "node:test";

import { foldAsciiNameKey, isValidName, preserveNameKey } from "../src/language-service-name.ts";

test("name keys carry their family and the exact or folded semantic name", () => {
  assert.equal(preserveNameKey("Users"), '["preserve","Users"]');
  assert.equal(foldAsciiNameKey("UserID"), '["foldAscii","userid"]');
  // Folding is ASCII only: non-ASCII letters keep their spelling in the key.
  assert.equal(foldAsciiNameKey("Ä"), '["foldAscii","Ä"]');
});

test("isValidName refuses empty, NUL, non-BMP, lone surrogate and 65 code points", () => {
  assert.equal(isValidName(""), false);
  assert.equal(isValidName("a\u0000b"), false);
  assert.equal(isValidName("😀"), false);
  assert.equal(isValidName("\ud800"), false);
  assert.equal(isValidName("a".repeat(65)), false);
  assert.equal(isValidName("é".repeat(65)), false);
});

test("isValidName accepts 64 code points, counted per code point", () => {
  assert.equal(isValidName("a".repeat(64)), true);
  assert.equal(isValidName("é".repeat(64)), true);
  assert.equal(isValidName("Users"), true);
});
