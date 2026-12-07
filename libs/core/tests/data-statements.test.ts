import assert from "node:assert/strict";
import { test } from "node:test";

import { dataStatementKeys } from "../src/index.ts";

const keys = (...prints: string[]) => dataStatementKeys(prints.map((print) => ({ print })));

test("a key is the sha256 of the print and the occurrence", () => {
  assert.deepEqual(keys("abc"), [
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad.1",
  ]);
});

test("moving a statement keeps its key", () => {
  const [a, b] = keys("DELETE FROM t", "UPDATE t SET a = 1");
  const [b2, a2] = keys("UPDATE t SET a = 1", "DELETE FROM t");
  assert.equal(a, a2);
  assert.equal(b, b2);
});

test("an edit changes the key", () => {
  assert.notEqual(keys("UPDATE t SET a = 1")[0], keys("UPDATE t SET a = 2")[0]);
});

test("identical statements get distinct occurrences, in file order", () => {
  const [first, other, second] = keys("DELETE FROM t", "DELETE FROM u", "DELETE FROM t");
  assert.ok(first!.endsWith(".1"));
  assert.ok(second!.endsWith(".2"));
  assert.ok(other!.endsWith(".1"));
  assert.equal(first!.split(".")[0], second!.split(".")[0]);
});
