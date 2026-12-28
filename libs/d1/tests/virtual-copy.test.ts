// A guarded copy of a virtual table in a D1 script (ADR 0077, SQV-07).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";

import { dialect } from "../src/index.ts";

test("a copy has no envelope, plain inserts and its guard in main", () => {
  const tree = (module: string) =>
    Effect.runSync(
      Effect.flatMap(
        dialect.parse(`CREATE VIRTUAL TABLE boxes USING ${module}(id, x0, x1);`),
        dialect.toDatabaseSchema,
      ),
    );
  const [before, after] = [tree("rtree"), tree("rtree_i32")];
  const pending = Effect.runSync(prepareMigrationDecisions(before, after, dialect.typeChange));
  const { diff } = Effect.runSync(
    resolveMigrationDecisions(
      before,
      after,
      {
        ...pending,
        decisions: pending.decisions.map((item) => ({ ...item, resolution: { action: "copy" } })),
      },
      dialect.typeChange,
    ),
  );
  const sql = Effect.runSync(
    Effect.flatMap(
      dialect.lowerMigration(planDatabaseMigration(diff), before, after),
      dialect.encodeMigration,
    ),
  );
  assert.match(sql, /INSERT INTO "?main"?\."?__uncutsql_rebuild"? /);
  assert.match(sql, /INSERT INTO "?main"?\."?__uncutsql_fit_guard"? SELECT count/);
  assert.doesNotMatch(sql, /BEGIN|OR ROLLBACK/);
});
