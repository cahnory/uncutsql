// A guarded copy of a virtual table in a libSQL script (ADR 0077, SQV-07).
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";

import {
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";

import { dialect } from "../src/index.ts";

test("a copy runs in a transaction, aborts by rollback and keeps its guard in temp", () => {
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
  assert.match(sql, /INSERT OR ROLLBACK INTO "?main"?\."?__uncutsql_rebuild"? /);
  assert.match(sql, /INSERT OR ROLLBACK INTO "?temp"?\."?__uncutsql_fit_guard"? SELECT count/);
  assert.match(sql, /BEGIN;/);
});
