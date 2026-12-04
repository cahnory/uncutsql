import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { dialect } from "../src/index.ts";

test("editStatements reads and writes the libSQL grammar", () => {
  const source = "CREATE TABLE a (id INTEGER PRIMARY KEY) RANDOM ROWID; -- kept\nDROP TABLE b;\n";
  assert.equal(
    Effect.runSync(dialect.editStatements!(source, [{ action: "skip", statement: 1 }])),
    "CREATE TABLE a (id INTEGER PRIMARY KEY) RANDOM ROWID; -- kept\n\n",
  );
});
