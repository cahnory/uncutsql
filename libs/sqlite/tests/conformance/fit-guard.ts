// The fit guard hook's answers against the engine (ADR 0049 Decision 2), described in
// `libs/sqlite/DEVELOPMENT.md`. Registered by the `fit-guard.test.ts` of each driver that runs them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { fitGuardCases } from "../fit-guard-cases.ts";
import type { Connection, Engine } from "./engine.ts";

// The engines spell a large REAL differently under `quote`.
const read =
  "SELECT CASE typeof(w) WHEN 'real' THEN printf('%.1f', w) ELSE quote(w) END AS w FROM t";

export const fitGuardConformance = <C extends Connection>(engine: Engine<C>): void => {
  for (const item of fitGuardCases) {
    test(`${engine.name} fit guard: ${item.name}`, { skip: engine.skip }, () => {
      const connection = engine.connector(":memory:", "write");
      try {
        connection.exec(item.schema);
        connection.exec(item.seed);
        if (item.engine instanceof RegExp) {
          assert.throws(() => connection.exec(item.statement), item.engine);
          return;
        }
        connection.exec(item.statement);
        assert.deepEqual(
          connection.all(read).map(({ w }) => w),
          item.engine,
        );
      } finally {
        connection.close();
      }
    });
  }
};
