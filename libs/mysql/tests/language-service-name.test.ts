// Pure tests of the name keys, the name validity rule and `languageService.name` of the MySQL
// language service (ADR 0009 Decision 3, ADR 0018 Decision 4, ADR 0065).

import assert from "node:assert/strict";
import { test } from "node:test";

import { foldAsciiNameKey, isValidName, preserveNameKey } from "../src/language-service-name.ts";
import { languageService } from "../src/language-service.ts";

const name = languageService.name!;
const table = preserveNameKey("users");
const column = foldAsciiNameKey("userid");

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

test("name takes the family of the previous key and keeps one identifier token as written", () => {
  assert.deepEqual(name("  Users ", table), { nameKey: '["preserve","Users"]', text: "Users" });
  assert.deepEqual(name("UserID", column), { nameKey: column, text: "UserID" });
  assert.deepEqual(name("`Order`", table), { nameKey: '["preserve","Order"]', text: "`Order`" });
  assert.deepEqual(name("`a``B`", column), { nameKey: '["foldAscii","a`b"]', text: "`a``B`" });
});

test("name backticks what is not one identifier token, doubling inner backticks", () => {
  assert.deepEqual(name("order", table), { nameKey: '["preserve","order"]', text: "`order`" });
  assert.equal(name("select", column)?.text, "`select`");
  assert.equal(name("first name", table)?.text, "`first name`");
  assert.equal(name("a.b", table)?.text, "`a.b`");
  assert.equal(name("a`b", table)?.text, "`a``b`");
  assert.equal(name("/* c */ a", table)?.text, "`/* c */ a`");
});

test("name is undefined without a canonical previous key", () => {
  for (const context of [
    undefined,
    "",
    "users",
    "not json",
    '"users"',
    '["preserve"]',
    '["preserve","users","x"]',
    '["preserve",1]',
    '["preserve",""]',
    '["unknown","users"]',
    '["foldAscii","Users"]',
    '["preserve", "users"]',
  ]) {
    assert.equal(name("users", context), undefined, String(context));
  }
});

test("name is undefined for an empty, NUL, non-BMP or 65 code-point name", () => {
  for (const context of [table, column]) {
    for (const input of ["", "  ", "a\u0000b", "😀", "`😀`", "\ud800", "é".repeat(65)]) {
      assert.equal(name(input, context), undefined, JSON.stringify(input));
    }
    assert.ok(name("é".repeat(64), context));
    assert.ok(name(`\`${"a".repeat(64)}\``, context));
    assert.equal(name(`\`${"a".repeat(65)}\``, context), undefined);
  }
});
