import assert from "node:assert/strict";
import { test } from "node:test";

import { opaque } from "../src/index.ts";
import type { ColumnRef } from "../src/index.ts";

/** The `opaque` helper the dialects' data-flow lowerings share. */

test("opaque without reads is the empty Opaque value", () => {
  const value = opaque();
  assert.deepEqual(value, { _tag: "Opaque", reads: [] });
  assert.equal(JSON.stringify(value), '{"_tag":"Opaque","reads":[]}');
});

test("opaque keeps the reads it is given, in order", () => {
  const reads: ColumnRef[] = [
    { column: "a", table: { name: "t" } },
    { column: "b", table: { name: "u", schema: "s" } },
  ];
  const value = opaque(reads);
  assert.deepEqual(value, { _tag: "Opaque", reads });
  assert.equal(
    JSON.stringify(value),
    '{"_tag":"Opaque","reads":[{"column":"a","table":{"name":"t"}},{"column":"b","table":{"name":"u","schema":"s"}}]}',
  );
});
