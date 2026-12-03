import assert from "node:assert/strict";
import { test } from "node:test";

import { defaultNotNullName } from "../src/inspect.ts";

test("the default NOT NULL constraint name joins the table, the column and the label", () => {
  assert.equal(defaultNotNullName("t", "id"), "t_id_not_null");
});

test("long names are shortened to 63 bytes, the longer one first", () => {
  assert.equal(defaultNotNullName("a".repeat(60), "id"), `${"a".repeat(51)}_id_not_null`);
  assert.equal(defaultNotNullName("t", "b".repeat(60)), `t_${"b".repeat(52)}_not_null`);
  // 53 bytes for both: of two equal lengths, the column loses the first byte.
  assert.equal(
    defaultNotNullName("a".repeat(40), "b".repeat(40)),
    `${"a".repeat(27)}_${"b".repeat(26)}_not_null`,
  );
});

test("a multibyte name is clipped at a character boundary", () => {
  // 51 bytes are left for the table: 25 characters of 2 bytes.
  assert.equal(defaultNotNullName("é".repeat(31), "id"), `${"é".repeat(25)}_id_not_null`);
});
