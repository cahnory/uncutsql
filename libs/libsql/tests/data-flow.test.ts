import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { dialect } from "../src/index.ts";

test("toDataFlow replays libSQL scripts with the libSQL model", () => {
  const flows = Effect.runSync(
    Effect.flatMap(
      dialect.parse(
        "CREATE TABLE t (a, v F32_BLOB(3)) RANDOM ROWID; UPDATE t SET a = 1 WHERE v IS NULL;",
      ),
      (ast) => dialect.toDataFlow!(ast),
    ),
  );
  assert.deepEqual(
    flows.map((flow) => flow._tag),
    ["StructureFlow", "DataFlow"],
  );
  assert.deepEqual(
    flows.map((flow) => flow.costs),
    [[{ _tag: "Lock", blocks: "writes", mode: "write" }], undefined],
  );
});
