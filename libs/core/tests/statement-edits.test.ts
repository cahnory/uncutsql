// The shared fill point and temporary names of ADR 0065 Decision 2.3, moved from the PostgreSQL
// and SQLite phases (MYF-04): the dialects import them from here, byte-identical.
import assert from "node:assert/strict";
import { test } from "node:test";

import { fillPoint, temporaryName } from "../src/index.ts";

test("fillPoint is the placeholder line of a phased script", () => {
  assert.equal(fillPoint, "-- Fill: write the data step here.");
});

test("temporaryName renames a name out of the way", () => {
  assert.equal(temporaryName("orders"), "__uncutsql_old_orders");
});
