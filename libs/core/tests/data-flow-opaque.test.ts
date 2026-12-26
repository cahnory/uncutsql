import assert from "node:assert/strict";
import { test } from "node:test";

import { opaque } from "../src/index.ts";
import type { ColumnRef } from "../src/index.ts";

/**
 * The shared `opaque` helper moved from the PostgreSQL and SQLite data-flow lowerings (MYF-05, ADR
 * 0065 Decision 2.5): their copies were textually identical, and these pins keep the move
 * behavior-preserving.
 */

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

test("opaque keeps read versions, in order and in the serialized bytes", () => {
  const value = opaque([
    { column: "a", table: { name: "t" }, version: 2 },
    { column: "b", table: { name: "u", schema: "s" } },
    { column: "c", table: { name: "t" }, version: 0 },
  ]);
  assert.deepEqual(value, {
    _tag: "Opaque",
    reads: [
      { column: "a", table: { name: "t" }, version: 2 },
      { column: "b", table: { name: "u", schema: "s" } },
      { column: "c", table: { name: "t" }, version: 0 },
    ],
  });
  assert.equal(
    JSON.stringify(value),
    '{"_tag":"Opaque","reads":[{"column":"a","table":{"name":"t"},"version":2},{"column":"b","table":{"name":"u","schema":"s"}},{"column":"c","table":{"name":"t"},"version":0}]}',
  );
});
