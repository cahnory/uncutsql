import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import type { Dialect } from "@uncutsql/core";

import { checkPairFlows } from "../src/finalize.ts";

// ADR 0049 Decision 4: `checkPairFlows` turns a `Guard` answer into an `UnwrittenFitGuard` refusal.
const sync = <T>(effect: unknown): T => Effect.runSync(effect as Effect.Effect<T>);

test("checkPairFlows refuses a Guard answer at the statement that writes the value", async () => {
  const { dialect } = (await import(
    new URL("../../sqlite/src/index.ts", import.meta.url).href
  )) as {
    dialect: Dialect<unknown, unknown>;
  };
  const parent = "CREATE TABLE a (id integer NOT NULL PRIMARY KEY, v text, n numeric);";
  const before = sync<readonly unknown[]>(dialect.parse(parent));
  const all = sync<readonly unknown[]>(dialect.parse(`${parent}\nUPDATE a SET n = v;`));
  const flows = {
    chain: [],
    down: [],
    up: sync<readonly never[]>(dialect.toDataFlow!(all)).slice(before.length),
  };
  const [up] = checkPairFlows(flows, {
    after: sync(dialect.toDatabaseSchema(all as never)),
    before: sync(dialect.toDatabaseSchema(before as never)),
    dialect: {
      ...dialect,
      fitGuard: () => ({ _tag: "Guard" as const, statements: ["SELECT 1;"] }),
    },
    down: false,
    downAnswers: [],
    upAnswers: [],
  });
  assert.ok(up);
  assert.deepEqual(
    up.found.refusals.map(({ code, statement }) => [code, statement]),
    [["UnwrittenFitGuard", 1]],
  );
  assert.equal(
    up.found.refusals[0]?.message,
    "sqlite answers a fit guard for this write, but fit guards are not written yet (ADR 0049 Decision 4). Write the conversion explicitly, for example with CAST.",
  );
});
