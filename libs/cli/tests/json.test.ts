import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import { parseExactJson } from "../src/json.ts";

test("decision JSON keeps numbers exactly as written", () => {
  assert.deepEqual(
    Effect.runSync(parseExactJson('{"a":[0.1,1.50,1e2,-2.5E-3,0,9007199254740991,1e21]}')),
    {
      a: [0.1, 1.5, 100, -0.0025, 0, 9007199254740991, 1e21],
    },
  );
  for (const number of ["0.10000000000000001", "9007199254740993", "-0", "1e400", "1e-400"]) {
    assert.match(
      Effect.runSync(Effect.flip(parseExactJson(`{"fallback":{"literal":${number}}}`))).message,
      new RegExp(`The number ${number} cannot be represented exactly`),
    );
  }
});
