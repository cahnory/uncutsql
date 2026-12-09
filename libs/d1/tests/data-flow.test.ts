import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";

import { dialect } from "../src/index.ts";

const model = (sql: string) =>
  Effect.runSync(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

test("toDataFlow recognizes the plain INSERT guards that D1 writes", () => {
  const before = "CREATE TABLE t (id INTEGER PRIMARY KEY, a)";
  const pending = Effect.runSync(
    prepareMigrationDecisions(
      model(before),
      model("CREATE TABLE t (id INTEGER PRIMARY KEY)"),
      dialect.typeChange,
    ),
  );
  const decisions = pending.decisions.map((decision) => ({
    ...decision,
    resolution: { action: "drop_if_empty" as const },
  }));
  const { diff } = Effect.runSync(
    resolveMigrationDecisions(
      pending.before,
      pending.after,
      { ...pending, decisions },
      dialect.typeChange,
    ),
  );
  const sql = Effect.runSync(
    Effect.flatMap(
      dialect.lowerMigration(planDatabaseMigration(diff), pending.before, pending.after),
      dialect.encodeMigration,
    ),
  );
  assert.doesNotMatch(sql, /OR ROLLBACK/);
  const flows = Effect.runSync(
    Effect.flatMap(dialect.parse(`${before};\n${sql}`), (ast) => dialect.toDataFlow!(ast)),
  );
  const guards = flows.flatMap((flow) =>
    flow._tag === "DataFlow" && flow.guard ? [flow.guard.kind] : [],
  );
  assert.ok(guards.includes("drop"), sql);
  assert.ok(guards.includes("integrity"), sql);
  // The rebuild copy is the only data statement that is not a guard.
  assert.equal(flows.filter((flow) => flow._tag === "DataFlow" && !flow.guard).length, 1, sql);
});
