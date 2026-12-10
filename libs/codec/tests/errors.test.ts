import assert from "node:assert/strict";
import { test } from "node:test";

import { mergeErrors, parseError } from "../src/index.ts";

const at = (offset: number) => ({ offset, source: "create thing" });

test("merged errors at one offset expect every form once, in first-seen order", () => {
  const merged = [
    parseError(at(7), "TABLE"),
    parseError(at(7), ["INDEX", "TABLE"]),
    parseError(at(7), "VIEW"),
  ].reduce(mergeErrors);
  assert.deepEqual(merged.expected, ["TABLE", "INDEX", "VIEW"]);
  assert.equal(merged.message, 'Expected TABLE or INDEX or VIEW at 1:8, found "thing"');
  assert.deepEqual(merged.toJSON().expected, ["TABLE", "INDEX", "VIEW"]);
});

test("the error further on wins a merge unchanged", () => {
  const further = parseError(at(7), "TABLE");
  assert.equal(mergeErrors(parseError(at(0), "CREATE"), further), further);
  assert.equal(mergeErrors(further, parseError(at(0), "CREATE")), further);
});

test("a copy keeps what the original expects", () => {
  const merged = mergeErrors(parseError(at(7), "TABLE"), parseError(at(7), "VIEW"));
  const committed = merged.with({ committed: true });
  assert.equal(committed.committed, true);
  assert.deepEqual(committed.expected, ["TABLE", "VIEW"]);
});
