import assert from "node:assert/strict";
import { test } from "node:test";

import { literal, memoizeByPrecedence } from "../src/index.ts";
import type { Codec } from "../src/index.ts";

test("memoizeByPrecedence builds one codec per precedence", () => {
  const built: number[] = [];
  const at = memoizeByPrecedence((precedence): Codec<string> => {
    built.push(precedence);
    return literal(String(precedence));
  });
  const first = at(10);
  assert.equal(at(10), first);
  assert.notEqual(at(20), first);
  assert.equal(at(20), at(20));
  assert.deepEqual(built, [10, 20]);
});

test("separate memos own distinct codecs", () => {
  const build = (precedence: number): Codec<string> => literal(String(precedence));
  const left = memoizeByPrecedence(build);
  const right = memoizeByPrecedence(build);
  assert.notEqual(left(10), right(10));
  assert.equal(left(10), left(10));
});
