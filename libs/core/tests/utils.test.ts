import assert from "node:assert/strict";
import { test } from "node:test";

import {
  compareCodePoints,
  escapeRegExp,
  isRecord,
  redactUrlMessage,
  redactUrlTarget,
  stableJson,
  stringList,
} from "@uncutsql/core/utils";

test("redactUrlTarget masks the user-info and query passwords", () => {
  assert.equal(redactUrlTarget("db://app:p@ss/w@host/x"), "db://app:***@host/x");
  assert.equal(
    redactUrlTarget("db://app@host/x?password=s3cret&ssl=true"),
    "db://app@host/x?password=***&ssl=true",
  );
  assert.equal(redactUrlTarget("db://app@host/x?password="), "db://app@host/x?password=");
  assert.equal(redactUrlTarget("db://app@host/x"), "db://app@host/x");
});

test("redactUrlMessage masks raw and decoded passwords, extra secrets and URLs of the schemes", () => {
  const target = "db://app:p%40ss@host/x?password=a+b";
  const message = `connect ${target} failed: p@ss, a b, env-secret; see db://u:other@h, x://u:kept@h.`;
  assert.equal(
    redactUrlMessage(message, { schemes: ["db"], secrets: ["env-secret"], target }),
    "connect db://app:***@host/x?password=*** failed: ***, ***, ***; see db://u:***@h, x://u:kept@h.",
  );
});

test("redactUrlMessage masks a secret that contains another whole", () => {
  assert.equal(
    redactUrlMessage("abc and abcdef", { schemes: [], secrets: ["abc", "abcdef"] }),
    "*** and ***",
  );
});

test("isRecord accepts objects only, never null or arrays", () => {
  assert.equal(isRecord({}), true);
  assert.equal(isRecord(null), false);
  assert.equal(isRecord([]), false);
  assert.equal(isRecord("text"), false);
});

test("stringList keeps the strings of an array and gives none for anything else", () => {
  assert.deepEqual(stringList(["a", 1, "b", null]), ["a", "b"]);
  assert.deepEqual(stringList("a"), []);
  assert.deepEqual(stringList(undefined), []);
});

test("compareCodePoints orders strings by Unicode code points, as UTF-8 bytes sort", () => {
  const words = ["b", "a", "ab", "B", "", "\u{1F600}", "\uFF01", "\uE000", "\u00E9", "\u{10000}"];
  const bytes = (text: string) => [...new TextEncoder().encode(text)];
  const byBytes = (left: string, right: string) => {
    const [a, b] = [bytes(left), bytes(right)];
    const index = a.findIndex((byte, position) => byte !== b[position]);
    return index < 0 ? a.length - b.length : b[index] === undefined ? 1 : a[index]! - b[index]!;
  };
  assert.deepEqual(words.toSorted(compareCodePoints), words.toSorted(byBytes));
  // Past U+FFFF sorts after U+E000–U+FFFF, unlike the default UTF-16 order.
  assert.equal(compareCodePoints("\u{1F600}", "\uFF01") > 0, true);
  assert.equal(compareCodePoints("same", "same"), 0);
});

test("escapeRegExp makes every metacharacter literal", () => {
  const text = "a.b*c+d?e^f$g{h}i(j)k|l[m]n\\o";
  assert.equal(new RegExp(`^${escapeRegExp(text)}$`).test(text), true);
});

test("stableJson sorts object keys at every depth and drops undefined members", () => {
  // Built from entries, so that the keys start out of order.
  const value = Object.fromEntries([
    ["b", 1],
    [
      "a",
      Object.fromEntries([
        [
          "d",
          [
            Object.fromEntries([
              ["z", 1],
              ["y", 2],
            ]),
          ],
        ],
        ["c", undefined],
      ]),
    ],
  ]);
  assert.equal(stableJson(value), '{"a":{"d":[{"y":2,"z":1}]},"b":1}');
});
